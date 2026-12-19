import importlib.util
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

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
                spec = importlib.util.spec_from_file_location("fusion_code_agent_external", AGENT_PATH)
                module = importlib.util.module_from_spec(spec)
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
                    import sys
                    sys.modules["harbor.agents.base"].BaseAgent = object
                    sys.modules["harbor.environments.base"].BaseEnvironment = object
                    sys.modules["harbor.models.agent.context"].AgentContext = FakeContext
                    sys.modules["harbor.models.agent.context"].ModelUsage = FakeModelUsage
                    spec.loader.exec_module(module)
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
        self.assertEqual(environment["FUSION_CODE_TB2_MAX_TURNS"], "12")
        self.assertIn("tb2_max_turns", quality_bar.BUDGETS)


if __name__ == "__main__":
    unittest.main()
