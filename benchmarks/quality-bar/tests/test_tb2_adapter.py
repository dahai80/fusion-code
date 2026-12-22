import importlib.util
import asyncio
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

real_exec = asyncio.create_subprocess_exec

ROOT = Path(__file__).resolve().parents[3]
AGENT_PATH = ROOT / "benchmarks/tb2/fusion_code_agent_external.py"


class FakeContext:
    def __init__(self):
        self.metadata = None
        self.n_input_tokens = None
        self.n_output_tokens = None
        self.n_cache_tokens = None


class FakeModelUsage:
    def __init__(self, **values):
        self.values = values


class Tb2AdapterTest(unittest.TestCase):
    def load_agent_module(self):
        spec = importlib.util.spec_from_file_location("fusion_code_agent_external", AGENT_PATH)
        module = importlib.util.module_from_spec(spec)

        class BaseAgent:
            logs_dir = Path(tempfile.gettempdir())

        with patch.dict("sys.modules", {
            "harbor": type(module)("harbor"),
            "harbor.agents": type(module)("harbor.agents"),
            "harbor.agents.base": type(module)("harbor.agents.base"),
            "harbor.environments": type(module)("harbor.environments"),
            "harbor.environments.base": type(module)("harbor.environments.base"),
            "harbor.models": type(module)("harbor.models"),
            "harbor.models.agent": type(module)("harbor.models.agent"),
            "harbor.models.agent.context": type(module)("harbor.models.agent.context"),
        }):
            sys.modules["harbor.agents.base"].BaseAgent = BaseAgent
            sys.modules["harbor.environments.base"].BaseEnvironment = object
            sys.modules["harbor.models.agent.context"].AgentContext = FakeContext
            sys.modules["harbor.models.agent.context"].ModelUsage = FakeModelUsage
            spec.loader.exec_module(module)
        return module

    def test_external_agent_passes_max_duration_before_outer_timeout(self):
        captured = {}

        async def fake_exec(binary, *args, **kwargs):
            captured["args"] = args
            captured["kwargs"] = kwargs
            script = (
                "import json, sys; sys.stdin.buffer.read(); "
                "print(json.dumps({'type': 'result', 'subtype': 'success', "
                "'is_error': False, 'num_turns': 1, 'duration_ms': 1, "
                "'usage': {'input_tokens': 12, 'output_tokens': 4}}), flush=True)"
            )
            print(json.dumps({
                "type": "result", "subtype": "success", "is_error": False,
                "num_turns": 1, "duration_ms": 1,
                "usage": {"input_tokens": 12, "output_tokens": 4},
            }), file=kwargs["stdout"], flush=True)
            return await real_exec(
                sys.executable, "-I", "-c", script,
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )

        module = self.load_agent_module()
        with tempfile.TemporaryDirectory() as temp:
            temp_path = Path(temp)
            mirror = temp_path / "mirror"
            mirror.mkdir()
            environment = {
                "FUSION_CODE_TB2_ENGINE_URL": "http://127.0.0.1:11445",
                "FUSION_CODE_TB2_MIRROR_DIR": str(mirror),
                "FUSION_CODE_TB2_MAX_DURATION_S": "869",
                "FUSION_CODE_TB2_MAX_TURNS": "12",
                "BENCH_STOPLOSS_POLL_S": "0.1",
            }
            with patch.dict(os.environ, environment, clear=True), \
                    patch("asyncio.create_subprocess_exec", side_effect=fake_exec), \
                    patch.object(module.FusionCodeExternal, "_resolve_container", return_value="container"), \
                    patch.object(module.FusionCodeExternal, "_write_exec_wrapper", return_value="wrapper"), \
                    patch.object(module.FusionCodeExternal, "_engine_env", return_value={}), \
                    patch.object(module.FusionCodeExternal, "_stoploss_config", return_value=None), \
                    patch.object(module.FusionCodeExternal, "_copy_l2_manifest", return_value=None):
                agent = module.FusionCodeExternal()
                agent.model_name = "test-model"
                agent.logs_dir = temp_path / "logs"
                agent.logs_dir.mkdir()
                context = FakeContext()
                with self.assertLogs("fusion_code_agent_external", level="INFO") as captured_logs:
                    asyncio.run(agent.run("instruction", object(), context))
                self.assertFalse(any("usage parsing skipped" in line for line in captured_logs.output), captured_logs.output)
        self.assertEqual(captured["args"][captured["args"].index("--max-duration") + 1], "869")
        self.assertEqual(captured["args"][captured["args"].index("--max-turns") + 1], "12")
        self.assertEqual(context.n_input_tokens, 12)
        self.assertEqual(context.n_output_tokens, 4)

    def test_usage_preserves_execution_identity_and_outcome(self):
        context = FakeContext()
        context.metadata = {
            "model": "test-model",
            "source_revision": "abc123",
            "timed_out": True,
            "process_exit_code": -9,
        }
        with tempfile.TemporaryDirectory() as temp:
            log_path = Path(temp) / "stream.jsonl"
            log_path.write_text(json.dumps({
                "type": "result",
                "num_turns": 2,
                "duration_ms": 4000,
                "usage": {"input_tokens": 10, "output_tokens": 4},
            }) + "\n")
            with patch.dict(os.environ, {"FUSION_CODE_TB2_ENGINE_URL": "http://127.0.0.1:11432/v1"}):
                module = self.load_agent_module()
                agent = module.FusionCodeExternal()
                agent._populate_usage(context, log_path)
        self.assertEqual(context.metadata["model"], "test-model")
        self.assertEqual(context.metadata["source_revision"], "abc123")
        self.assertTrue(context.metadata["timed_out"])
        self.assertEqual(context.metadata["process_exit_code"], -9)
        self.assertEqual(context.metadata["num_turns"], 2)

    def test_quality_runner_routes_tb2_through_gateway(self):
        spec = importlib.util.spec_from_file_location("quality_bar", ROOT / "benchmarks/quality-bar/run-quality-bar.py")
        quality_bar = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(quality_bar)
        subset, _ = quality_bar.load_subset()
        _, environment = quality_bar.command_for(subset, "tb2-a20", Path("/tmp/quality-test"), "test-model")
        self.assertEqual(environment["FUSION_CODE_TB2_ENGINE_URL"], "http://127.0.0.1:11432/v1")
        self.assertEqual(environment["FUSION_CODE_TB2_MAX_DURATION_S"], "869")
        self.assertEqual(environment["FUSION_CODE_TB2_MAX_TURNS"], "12")
        self.assertIn("tb2_max_turns", quality_bar.BUDGETS)

    def test_runner_forwards_optional_verifier_download_mirrors(self):
        spec = importlib.util.spec_from_file_location("quality_bar", ROOT / "benchmarks/quality-bar/run-quality-bar.py")
        quality_bar = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(quality_bar)
        subset, _ = quality_bar.load_subset()
        mirrors = {
            "TB2_VERIFIER_UV_PYTHON_INSTALL_MIRROR": "https://gh-proxy.com/https://github.com/astral-sh/python-build-standalone/releases/download",
            "TB2_VERIFIER_UV_DEFAULT_INDEX": "https://mirrors.aliyun.com/pypi/simple",
        }
        with patch.dict(os.environ, mirrors):
            _, environment = quality_bar.command_for(subset, "tb2-a20", Path("/tmp/quality-test"), "test-model")
        self.assertEqual(environment["TB2_VERIFIER_UV_PYTHON_INSTALL_MIRROR"], mirrors["TB2_VERIFIER_UV_PYTHON_INSTALL_MIRROR"])
        self.assertEqual(environment["TB2_VERIFIER_UV_DEFAULT_INDEX"], mirrors["TB2_VERIFIER_UV_DEFAULT_INDEX"])


if __name__ == "__main__":
    unittest.main()
