import asyncio
import importlib.util
import json
import os
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

real_exec = asyncio.create_subprocess_exec

ROOT = Path(__file__).resolve().parents[3]
AGENT_PATH = Path(os.environ.get("FUSION_CODE_TB2_AGENT_PATH", ROOT / "benchmarks/tb2/fusion_code_agent_external.py"))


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

    def test_engine_env_enables_per_trial_shutdown_diagnostics(self):
        module = self.load_agent_module()
        with tempfile.TemporaryDirectory() as temp, patch.dict(os.environ, {
            "FUSION_CODE_TB2_ENGINE_KEY": "test-key",
        }, clear=True):
            agent = module.FusionCodeExternal()
            agent.logs_dir = Path(temp)
            env = agent._engine_env(Path(temp) / "fc-exec", Path(temp))
        self.assertEqual(env["FUSION_CODE_DIAGNOSTICS_FILE"], str(Path(temp) / "fusion-code-diagnostics.jsonl"))

    def test_adapter_logs_process_wait_completion_and_timeout(self):
        module = self.load_agent_module()

        async def fake_exec(binary, *args, **kwargs):
            script = (
                "import json, sys, time; sys.stdin.buffer.read(); "
                "print(json.dumps({'type': 'result', 'subtype': 'error_max_duration', "
                "'is_error': True, 'num_turns': 1, 'duration_ms': 1, "
                "'usage': {'input_tokens': 12, 'output_tokens': 4}}), flush=True); "
                "time.sleep(35); sys.exit(1)"
            )
            return await real_exec(
                sys.executable, "-I", "-c", script,
                stdin=asyncio.subprocess.PIPE,
                stdout=kwargs["stdout"],
                stderr=kwargs["stderr"],
            )

        with tempfile.TemporaryDirectory() as temp:
            temp_path = Path(temp)
            mirror = temp_path / "mirror"
            mirror.mkdir()
            environment = {
                "FUSION_CODE_TB2_MIRROR_DIR": str(mirror),
                "FUSION_CODE_TB2_MAX_DURATION_S": "1",
                "FUSION_CODE_TB2_AGENT_TIMEOUT_S": "2",
                "BENCH_STOPLOSS_POLL_S": "0.1",
            }
            with patch.dict(os.environ, environment, clear=True), \
                    patch("asyncio.create_subprocess_exec", side_effect=fake_exec), \
                    patch.object(module.FusionCodeExternal, "_resolve_container", return_value="container"), \
                    patch.object(module.FusionCodeExternal, "_write_exec_wrapper", return_value="wrapper"), \
                    patch.object(module.FusionCodeExternal, "_engine_env", return_value={}), \
                    patch.object(module.FusionCodeExternal, "_stoploss_config", return_value=None), \
                    patch.object(module.FusionCodeExternal, "_copy_l2_manifest", return_value=None), \
                    patch.object(module.FusionCodeExternal, "_cleanup_exec_processes", new=unittest.mock.AsyncMock()):
                agent = module.FusionCodeExternal()
                agent.model_name = "test-model"
                agent.logs_dir = temp_path / "logs"
                agent.logs_dir.mkdir()
                with self.assertLogs("fusion_code_agent_external", level="INFO") as captured:
                    asyncio.run(agent.run("instruction", object(), FakeContext()))
        logs = "\n".join(captured.output)
        self.assertIn("waiting for host process exit", logs)
        self.assertIn("host process timeout elapsed", logs)
        self.assertIn("host process kill requested", logs)
        self.assertIn("host process wait completed", logs)
        self.assertIn("adapter_elapsed_s=", logs)

    def test_process_exit_interrupts_default_stoploss_poll_delay(self):
        module = self.load_agent_module()

        class ExitedProcess:
            pid = 12345
            returncode = 0
            stdin = None

            async def communicate(self, input=None):
                return None

            async def wait(self):
                return self.returncode

        async def fake_exec(binary, *args, **kwargs):
            return ExitedProcess()

        with tempfile.TemporaryDirectory() as temp:
            temp_path = Path(temp)
            mirror = temp_path / "mirror"
            mirror.mkdir()
            environment = {
                "FUSION_CODE_TB2_MIRROR_DIR": str(mirror),
                "FUSION_CODE_TB2_MAX_DURATION_S": "1",
                "FUSION_CODE_TB2_AGENT_TIMEOUT_S": "2",
            }
            with patch.dict(os.environ, environment, clear=True), \
                    patch("asyncio.create_subprocess_exec", side_effect=fake_exec), \
                    patch.object(module.FusionCodeExternal, "_resolve_container", return_value="container"), \
                    patch.object(module.FusionCodeExternal, "_write_exec_wrapper", return_value="wrapper"), \
                    patch.object(module.FusionCodeExternal, "_engine_env", return_value={}), \
                    patch.object(module.FusionCodeExternal, "_stoploss_config", return_value=None), \
                    patch.object(module.FusionCodeExternal, "_copy_l2_manifest", return_value=None), \
                    patch.object(module.FusionCodeExternal, "_populate_usage", return_value=None):
                agent = module.FusionCodeExternal()
                agent.model_name = "test-model"
                agent.logs_dir = temp_path / "logs"
                agent.logs_dir.mkdir()
                started = time.monotonic()
                asyncio.run(agent.run("instruction", object(), FakeContext()))
                elapsed = time.monotonic() - started
        self.assertLess(elapsed, 1)

    def test_adapter_uses_process_exit_when_stdin_communication_stays_pending(self):
        module = self.load_agent_module()

        class ExitedProcess:
            pid = 12345
            returncode = 1

            def __init__(self):
                self.communication_cancelled = False
                self.stdin_closed = False
                self.kill_called = False
                self.stdin = self

            def write(self, data):
                return None

            def close(self):
                self.stdin_closed = True

            async def communicate(self, input=None):
                try:
                    await asyncio.Future()
                except asyncio.CancelledError:
                    self.communication_cancelled = True
                    raise

            async def wait(self):
                return self.returncode

            def kill(self):
                self.kill_called = True

        process = ExitedProcess()

        async def fake_exec(binary, *args, **kwargs):
            return process

        with tempfile.TemporaryDirectory() as temp:
            temp_path = Path(temp)
            mirror = temp_path / "mirror"
            mirror.mkdir()
            environment = {
                "FUSION_CODE_TB2_MIRROR_DIR": str(mirror),
                "FUSION_CODE_TB2_MAX_DURATION_S": "1",
                "FUSION_CODE_TB2_AGENT_TIMEOUT_S": "2",
                "BENCH_STOPLOSS_POLL_S": "0.1",
            }
            with patch.dict(os.environ, environment, clear=True), \
                    patch("asyncio.create_subprocess_exec", side_effect=fake_exec), \
                    patch.object(module.FusionCodeExternal, "_resolve_container", return_value="container"), \
                    patch.object(module.FusionCodeExternal, "_write_exec_wrapper", return_value="wrapper"), \
                    patch.object(module.FusionCodeExternal, "_engine_env", return_value={}), \
                    patch.object(module.FusionCodeExternal, "_stoploss_config", return_value=None), \
                    patch.object(module.FusionCodeExternal, "_copy_l2_manifest", return_value=None), \
                    patch.object(module.FusionCodeExternal, "_populate_usage", return_value=None), \
                    patch.object(module.FusionCodeExternal, "_cleanup_exec_processes", new=unittest.mock.AsyncMock()):
                agent = module.FusionCodeExternal()
                agent.model_name = "test-model"
                agent.logs_dir = temp_path / "logs"
                agent.logs_dir.mkdir()
                context = FakeContext()
                started = time.monotonic()
                asyncio.run(agent.run("instruction", object(), context))
                elapsed = time.monotonic() - started
        self.assertLess(elapsed, 1)
        self.assertEqual(context.metadata["process_exit_code"], 1)
        self.assertFalse(context.metadata["timed_out"])
        self.assertTrue(process.stdin_closed)
        self.assertTrue(process.communication_cancelled)
        self.assertFalse(process.kill_called)

    def test_outer_timeout_allows_terminal_result_after_cli_startup(self):
        module = self.load_agent_module()
        captured = {}

        async def fake_exec(binary, *args, **kwargs):
            captured["args"] = args
            script = (
                "import json, sys, time; sys.stdin.buffer.read(); time.sleep(1.5); "
                "print(json.dumps({'type': 'result', 'subtype': 'error_max_duration', "
                "'is_error': True, 'num_turns': 1, 'duration_ms': 1000, "
                "'usage': {'input_tokens': 12, 'output_tokens': 4}}), flush=True); sys.exit(1)"
            )
            return await real_exec(
                sys.executable, "-I", "-c", script,
                stdin=asyncio.subprocess.PIPE,
                stdout=kwargs["stdout"],
                stderr=asyncio.subprocess.STDOUT,
            )

        with tempfile.TemporaryDirectory() as temp:
            temp_path = Path(temp)
            mirror = temp_path / "mirror"
            mirror.mkdir()
            environment = {
                "FUSION_CODE_TB2_MIRROR_DIR": str(mirror),
                "FUSION_CODE_TB2_MAX_DURATION_S": "1",
                "FUSION_CODE_TB2_AGENT_TIMEOUT_S": "1",
                "BENCH_STOPLOSS_POLL_S": "0.1",
            }
            with patch.dict(os.environ, environment, clear=True), \
                    patch("asyncio.create_subprocess_exec", side_effect=fake_exec), \
                    patch.object(module.FusionCodeExternal, "_resolve_container", return_value="container"), \
                    patch.object(module.FusionCodeExternal, "_write_exec_wrapper", return_value="wrapper"), \
                    patch.object(module.FusionCodeExternal, "_engine_env", return_value={}), \
                    patch.object(module.FusionCodeExternal, "_stoploss_config", return_value=None), \
                    patch.object(module.FusionCodeExternal, "_copy_l2_manifest", return_value=None), \
                    patch.object(module.FusionCodeExternal, "_cleanup_exec_processes", new=unittest.mock.AsyncMock()):
                agent = module.FusionCodeExternal()
                agent.model_name = "test-model"
                agent.logs_dir = temp_path / "logs"
                agent.logs_dir.mkdir()
                context = FakeContext()
                asyncio.run(agent.run("instruction", object(), context))
        self.assertEqual(captured["args"][captured["args"].index("--max-duration") + 1], "1")
        self.assertEqual(context.metadata["process_exit_code"], 1)
        self.assertFalse(context.metadata["timed_out"])
        self.assertEqual(context.n_input_tokens, 12)

    def test_outer_cancellation_still_records_process_evidence(self):
        module = self.load_agent_module()
        captured = {}

        async def fake_exec(binary, *args, **kwargs):
            captured["proc"] = await real_exec(
                sys.executable, "-I", "-c",
                "import sys, time; sys.stdin.buffer.read(); time.sleep(30)",
                stdin=asyncio.subprocess.PIPE,
                stdout=kwargs["stdout"],
                stderr=asyncio.subprocess.STDOUT,
            )
            return captured["proc"]

        with tempfile.TemporaryDirectory() as temp:
            temp_path = Path(temp)
            mirror = temp_path / "mirror"
            mirror.mkdir()
            environment = {
                "FUSION_CODE_TB2_MIRROR_DIR": str(mirror),
                "FUSION_CODE_TB2_MAX_DURATION_S": "60",
                "FUSION_CODE_TB2_AGENT_TIMEOUT_S": "60",
                "BENCH_STOPLOSS_POLL_S": "0.1",
            }
            with patch.dict(os.environ, environment, clear=True), \
                    patch("asyncio.create_subprocess_exec", side_effect=fake_exec), \
                    patch.object(module.FusionCodeExternal, "_resolve_container", return_value="container"), \
                    patch.object(module.FusionCodeExternal, "_write_exec_wrapper", return_value="wrapper"), \
                    patch.object(module.FusionCodeExternal, "_engine_env", return_value={}), \
                    patch.object(module.FusionCodeExternal, "_stoploss_config", return_value=None), \
                    patch.object(module.FusionCodeExternal, "_copy_l2_manifest", return_value=None), \
                    patch.object(module.FusionCodeExternal, "_cleanup_exec_processes", new=unittest.mock.AsyncMock()):
                agent = module.FusionCodeExternal()
                agent.model_name = "test-model"
                agent.logs_dir = temp_path / "logs"
                agent.logs_dir.mkdir()
                context = FakeContext()

                async def scenario():
                    task = asyncio.create_task(agent.run("instruction", object(), context))
                    while "proc" not in captured or captured["proc"].returncode is not None:
                        await asyncio.sleep(0.05)
                    await asyncio.sleep(0.3)
                    task.cancel()
                    with self.assertRaises(asyncio.CancelledError):
                        await task

                asyncio.run(scenario())
        self.assertTrue(context.metadata["timed_out"])
        self.assertIsInstance(context.metadata["process_exit_code"], int)
        self.assertNotEqual(context.metadata["process_exit_code"], 0)

    def test_external_agent_keeps_hook_stderr_out_of_jsonl(self):
        module = self.load_agent_module()
        captured = {}

        async def fake_exec(binary, *args, **kwargs):
            captured["kwargs"] = kwargs
            script = (
                "import json, sys; sys.stdin.buffer.read(); "
                "print(json.dumps({'type': 'result', 'subtype': 'error_max_turns', "
                "'is_error': True, 'num_turns': 13, 'duration_ms': 1000, "
                "'usage': {'input_tokens': 12, 'output_tokens': 4}}), flush=True); "
                "print('SessionEnd hook failed: node: command not found', file=sys.stderr, flush=True); "
                "sys.exit(1)"
            )
            return await real_exec(
                sys.executable, "-I", "-c", script,
                stdin=asyncio.subprocess.PIPE,
                stdout=kwargs["stdout"],
                stderr=kwargs["stderr"],
            )

        with tempfile.TemporaryDirectory() as temp:
            temp_path = Path(temp)
            mirror = temp_path / "mirror"
            mirror.mkdir()
            environment = {
                "FUSION_CODE_TB2_MIRROR_DIR": str(mirror),
                "BENCH_STOPLOSS_POLL_S": "0.1",
            }
            with patch.dict(os.environ, environment, clear=True), \
                    patch("asyncio.create_subprocess_exec", side_effect=fake_exec), \
                    patch.object(module.FusionCodeExternal, "_resolve_container", return_value="container"), \
                    patch.object(module.FusionCodeExternal, "_write_exec_wrapper", return_value="wrapper"), \
                    patch.object(module.FusionCodeExternal, "_engine_env", return_value={}), \
                    patch.object(module.FusionCodeExternal, "_stoploss_config", return_value=None), \
                    patch.object(module.FusionCodeExternal, "_copy_l2_manifest", return_value=None), \
                    patch.object(module.FusionCodeExternal, "_cleanup_exec_processes", new=unittest.mock.AsyncMock()):
                agent = module.FusionCodeExternal()
                agent.model_name = "test-model"
                agent.logs_dir = temp_path / "logs"
                agent.logs_dir.mkdir()
                context = FakeContext()
                asyncio.run(agent.run("instruction", object(), context))
                stream_path = agent.logs_dir / "fusion-code-stream.jsonl"
                stderr_path = agent.logs_dir / "fusion-code-stderr.log"
                events = [json.loads(line) for line in stream_path.read_text().splitlines()]
                self.assertEqual(len(events), 1)
                self.assertEqual(events[0]["type"], "result")
                self.assertIn("SessionEnd hook failed", stderr_path.read_text())
        self.assertNotEqual(captured["kwargs"]["stderr"], asyncio.subprocess.STDOUT)
        self.assertEqual(context.n_input_tokens, 12)
        self.assertEqual(context.metadata["process_exit_code"], 1)

    def test_external_agent_cleans_container_shells_only_after_failed_run(self):
        module = self.load_agent_module()

        async def execute(exit_code, cleanup):
            script = (
                "import json, sys; sys.stdin.buffer.read(); "
                "print(json.dumps({'type': 'result', 'subtype': 'success', "
                "'is_error': False, 'num_turns': 1, 'duration_ms': 1, "
                "'usage': {'input_tokens': 12, 'output_tokens': 4}}), flush=True); "
                f"sys.exit({exit_code})"
            )

            async def fake_exec(binary, *args, **kwargs):
                return await real_exec(
                    sys.executable, "-I", "-c", script,
                    stdin=asyncio.subprocess.PIPE,
                    stdout=kwargs["stdout"],
                    stderr=asyncio.subprocess.STDOUT,
                )

            with tempfile.TemporaryDirectory() as temp:
                temp_path = Path(temp)
                mirror = temp_path / "mirror"
                mirror.mkdir()
                environment = {
                    "FUSION_CODE_TB2_MIRROR_DIR": str(mirror),
                    "FUSION_CODE_TB2_SHELL_DIR": str(temp_path / "shell"),
                    "BENCH_STOPLOSS_POLL_S": "0.1",
                }
                with patch.dict(os.environ, environment, clear=True), \
                        patch("asyncio.create_subprocess_exec", side_effect=fake_exec), \
                        patch.object(module.FusionCodeExternal, "_resolve_container", return_value="container"), \
                        patch.object(module.FusionCodeExternal, "_write_exec_wrapper", return_value="wrapper"), \
                        patch.object(module.FusionCodeExternal, "_engine_env", return_value={}), \
                        patch.object(module.FusionCodeExternal, "_stoploss_config", return_value=None), \
                        patch.object(module.FusionCodeExternal, "_copy_l2_manifest", return_value=None), \
                        patch.object(module.FusionCodeExternal, "_cleanup_exec_processes", cleanup):
                    agent = module.FusionCodeExternal()
                    agent.model_name = "test-model"
                    agent.logs_dir = temp_path / "logs"
                    agent.logs_dir.mkdir()
                    await agent.run("instruction", object(), FakeContext())

        for exit_code, expected_calls in ((0, 0), (1, 1)):
            with self.subTest(exit_code=exit_code):
                cleanup = unittest.mock.AsyncMock()
                asyncio.run(execute(exit_code, cleanup))
                self.assertEqual(cleanup.await_count, expected_calls)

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

    def test_runner_stages_verifier_apt_bash_environment(self):
        spec = importlib.util.spec_from_file_location("quality_bar", ROOT / "benchmarks/quality-bar/run-quality-bar.py")
        quality_bar = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(quality_bar)
        subset, _ = quality_bar.load_subset()
        with tempfile.TemporaryDirectory() as temp:
            output = Path(temp) / "run"
            with patch.object(sys, "argv", [
                "run-quality-bar.py", "--model", "test-model", "--commit", "abc123",
                "--output", str(output), "--dry-run",
            ]):
                self.assertEqual(quality_bar.main(), 0)
            commands = json.loads((output / "commands.json").read_text())
            tb2 = next(command for command in commands if command["source"] == "tb2-a20")
            environment = tb2["environment"]
            startup_path = Path(environment["TB2_VERIFIER_BASH_ENV"])
            self.assertEqual(environment["TB2_VERIFIER_UBUNTU_MIRROR"], "https://mirrors.aliyun.com/ubuntu")
            self.assertTrue(startup_path.is_file())
            startup = startup_path.read_text()
            self.assertIn('sed -i', startup)
            self.assertIn('archive.ubuntu.com/ubuntu/', startup)
            self.assertIn('security.ubuntu.com/ubuntu/', startup)
        self.assertEqual(environment["FUSION_CODE_TB2_MAX_DURATION_S"], "869")
    def test_a20_mount_uses_staged_path_in_fresh_output_directory(self):
        script = ROOT / "benchmarks/tb2/run-a20.sh"
        lines = script.read_text().splitlines()
        start = next(index for index, line in enumerate(lines) if line.startswith("VERIFIER_ENV_ARGS="))
        end = next(index for index, line in enumerate(lines) if line.startswith('echo "[a20] building'))
        setup = "\n".join([
            "#!/usr/bin/env bash",
            "set -euo pipefail",
            "A20_OUTPUT=${A20_OUTPUT:?}",
            "SCRIPT_DIR=${SCRIPT_DIR:?}",
            *lines[start:end],
        ]) + "\n"
        mount_start = next(index for index, line in enumerate(lines) if line.lstrip().startswith("MOUNTS=$(python3"))
        mount_end = next(index for index, line in enumerate(lines) if index > mount_start and line.lstrip().startswith("T0=$(date"))
        mounts = "\n".join([
            "set -euo pipefail",
            'source "$(dirname "$0")/setup"',
            *lines[mount_start:mount_end],
            'printf "%s\\n" "$MOUNTS"',
        ]) + "\n"
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            output = root / "fresh" / "jobs"
            for name, body in (("setup", setup), ("mounts", mounts)):
                path = root / name
                path.write_text(body)
                path.chmod(path.stat().st_mode | stat.S_IXUSR)
            environment = {
                "PATH": os.environ["PATH"],
                "A20_OUTPUT": str(output),
                "SCRIPT_DIR": str(script.parent),
                "FUSION_CODE_TB2_MIRROR_DIR": str(root / "mirror"),
                "FUSION_CODE_TB2_SHELL_DIR": str(root / "shell"),
                "FUSION_CODE_TB2_REPO_PATH": "/app",
            }
            result = subprocess.run(
                ["bash", str(root / "mounts")], env=environment,
                capture_output=True, text=True, check=False,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            mounts_json = next(line for line in result.stdout.splitlines() if line.startswith("[{"))
            mounted = next(mount for mount in json.loads(mounts_json) if mount["target"] == "/tmp/fusion-code-verifier-bash-env.sh")
            self.assertEqual(mounted["source"], str(output / "verifier-bash-env.sh"))
            self.assertTrue(Path(mounted["source"]).is_file())
            self.assertTrue(mounted["read_only"])

    def test_verifier_startup_preserves_slashes_and_supports_ubuntu_ports(self):
        startup = (ROOT / "benchmarks/tb2/verifier-bash-env.sh").read_text()
        self.assertIn('TB2_VERIFIER_UBUNTU_MIRROR%/}', startup)
        self.assertIn("http://ports.ubuntu.com/ubuntu-ports/", startup)
        self.assertIn("${TB2_VERIFIER_PORTS_MIRROR:-${TB2_VERIFIER_UBUNTU_MIRROR%/}-ports}", startup)
        self.assertIn("__fusion_ubuntu_mirror=http://${__fusion_ubuntu_mirror#http://}", startup)
        self.assertIn("__fusion_ports_mirror=http://${__fusion_ports_mirror#http://}", startup)

    def test_verifier_startup_normalizes_explicit_http_mirror(self):
        import subprocess
        script = ROOT / "benchmarks/tb2/verifier-bash-env.sh"
        probe = (
            ". " + str(script) + "; "
            "printf '%s\\n' \"$__fusion_ubuntu_mirror\" \"$__fusion_ports_mirror\""
        )
        result = subprocess.run(
            ["bash", "-c", probe],
            env={"TB2_VERIFIER_UBUNTU_MIRROR": "http://mirrors.example.com/ubuntu"},
            capture_output=True,
            text=True,
        )
        lines = result.stdout.splitlines()
        self.assertTrue(lines, result.stderr)
        for line in lines:
            self.assertNotIn("http://http://", line)
            self.assertNotIn("https://https://", line)
        self.assertEqual(lines[0], "http://mirrors.example.com/ubuntu")
        self.assertEqual(lines[1], "http://mirrors.example.com/ubuntu-ports")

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
    def test_cleanup_bounds_total_wait_and_kills_timed_out_docker_clients(self):
        module = self.load_agent_module()
        children = []
        exits = []

        async def fake_exec(binary, *args, **kwargs):
            child = await real_exec(
                sys.executable, "-I", "-c",
                "import time; time.sleep(30)",
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            children.append(child)
            if len(children) == 1:
                return child

            async def communicate(input=None):
                child.kill()
                await child.wait()
                exits.append(child.returncode)
                return b"", b""

            child.communicate = communicate
            return child

        module.FusionCodeExternal.CLEANUP_RECORD_TIMEOUT_S = 0.2
        module.FusionCodeExternal.CLEANUP_TOTAL_TIMEOUT_S = 1
        with tempfile.TemporaryDirectory() as temp, \
                patch("asyncio.create_subprocess_exec", side_effect=fake_exec):
            shell_dir = Path(temp)
            (shell_dir / "exec-processes").write_text("101:201\n102:202\n")
            agent = module.FusionCodeExternal()
            started = time.monotonic()
            with self.assertLogs("fusion_code_agent_external", level="INFO") as captured:
                asyncio.run(agent._cleanup_exec_processes("container", shell_dir))
            elapsed = time.monotonic() - started
        logs = "\n".join(captured.output)
        self.assertLess(elapsed, 1.5, logs)
        self.assertEqual(len(children), 2, logs)
        for child in children:
            self.assertIsNotNone(child.returncode, "timed-out Docker CLI child was not reaped")
            self.assertLess(child.returncode, 0, "Docker CLI child was not killed")
        self.assertEqual(exits, [-9], logs)
        self.assertIn("container shell cleanup started: records=2", logs)
        self.assertIn("container shell cleanup record started: record_index=1", logs)
        self.assertIn("container shell cleanup timeout: record_index=1", logs)
        self.assertIn("container shell cleanup process killed: record_index=1", logs)
        self.assertIn("container shell cleanup record completed: record_index=2", logs)
        self.assertIn("container shell cleanup completed: records=2", logs)

    @unittest.skipUnless(shutil.which("docker"), "Docker is unavailable")
    def test_exec_wrapper_preserves_inner_exit_code_and_forwards_stdout(self):
        module = self.load_agent_module()
        with tempfile.TemporaryDirectory() as temp:
            shell_dir = Path(temp)
            container = subprocess.run(
                ["docker", "run", "-d", "ubuntu:24.04", "sleep", "60"],
                capture_output=True, text=True, timeout=60, check=False,
            )
            if container.returncode != 0:
                self.skipTest(f"Docker unavailable: {container.stderr.strip()}")
            cid = container.stdout.strip()
            try:
                wrapper = module.FusionCodeExternal()._write_exec_wrapper(cid, shell_dir)
                result = subprocess.run(
                    [str(wrapper), "-c", "printf 'inner-output\\n'; exit 23"],
                    capture_output=True, text=True, timeout=20, check=False,
                )
                self.assertEqual(result.returncode, 23, result.stderr)
                self.assertEqual(result.stdout, "inner-output\n")
            finally:
                subprocess.run(
                    ["docker", "rm", "-f", cid], capture_output=True,
                    timeout=20, check=False,
                )

    @unittest.skipUnless(shutil.which("docker"), "Docker is unavailable")
    def test_exec_wrapper_records_process_and_adapter_kills_it_after_deadline(self):
        module = self.load_agent_module()
        with tempfile.TemporaryDirectory() as temp:
            shell_dir = Path(temp)
            container = subprocess.run(
                ["docker", "run", "-d", "ubuntu:24.04", "sleep", "60"],
                capture_output=True, text=True, timeout=60, check=False,
            )
            if container.returncode != 0:
                self.skipTest(f"Docker unavailable: {container.stderr.strip()}")
            cid = container.stdout.strip()
            try:
                wrapper = module.FusionCodeExternal()._write_exec_wrapper(cid, shell_dir)
                registry = shell_dir / "exec-processes"
                host_process = subprocess.Popen(
                    [str(wrapper), "-c", "exec tail -f /dev/null"],
                    stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                    start_new_session=True,
                )
                deadline = time.monotonic() + 5
                while time.monotonic() < deadline:
                    try:
                        if registry.read_text().strip():
                            break
                    except FileNotFoundError:
                        pass
                    time.sleep(0.02)
                try:
                    os.killpg(host_process.pid, signal.SIGKILL)
                    _, wrapper_error = host_process.communicate(timeout=5)
                    self.assertFalse(wrapper_error, wrapper_error)
                except ProcessLookupError:
                    pass
                self.assertTrue(registry.read_text().strip(), "wrapper did not record process")
                remote_pid = int(registry.read_text().split(":", 1)[0])
                agent = module.FusionCodeExternal()
                asyncio.run(agent._cleanup_exec_processes(cid, shell_dir))
                state = subprocess.run(
                    ["docker", "exec", cid, "ps", "-o", "stat=", "-p", str(remote_pid)],
                    capture_output=True, text=True, timeout=10, check=False,
                ).stdout.strip()
                self.assertTrue(not state or state.startswith("Z"), f"live remote process: {state}")
            finally:
                subprocess.run(
                    ["docker", "rm", "-f", cid], capture_output=True,
                    timeout=20, check=False,
                )


if __name__ == "__main__":
    unittest.main()
