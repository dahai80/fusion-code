import asyncio
import json
import logging
import os
import shlex
import time
from pathlib import Path

from harbor.agents.base import BaseAgent
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext

logger = logging.getLogger(__name__)

# TB2 spike S1 external-mode adapter (fusion-code#390). TB2 task images are
# linux/amd64; the Bun-compiled fusion binary crashes under Docker Desktop
# qemu emulation (bun JIT). So the agent loop runs on the HOST (arm64 native)
# and every shell command is proxied into the task container through
# FUSION_CODE_SHELL_PREFIX (src/utils/bash/shellPrefix.ts) wrapping
# `docker exec -i <cid> bash -c`. File tools operate on a host mirror of the
# container repo dir; the mirror is bind-mounted into the container at both
# its host path and the container repo path (see spike-s1.sh), so shell and
# file operations stay consistent.


class FusionCodeExternal(BaseAgent):
    CLEANUP_RECORD_TIMEOUT_S = 10.0
    CLEANUP_TOTAL_TIMEOUT_S = 20.0

    @staticmethod
    def name() -> str:
        return "fusion-code-external"

    def version(self) -> str | None:
        return os.environ.get("FUSION_CODE_TB2_VERSION", "spike-external")

    async def setup(self, environment: BaseEnvironment) -> None:
        # Host-mode agent: nothing to install inside the container. The task
        # image already carries git and the repo (baked at build time).
        logger.info("external agent: no in-container setup needed")

    async def _resolve_container(self, environment: BaseEnvironment) -> str:
        # The docker env runs compose with project name = sanitized session_id
        # (harbor/environments/docker/docker.py). Resolve the main service
        # container id the same way.
        from harbor.environments.docker.docker import (
            _sanitize_docker_compose_project_name,
        )

        # The agent session_id ends in "__agent"; the docker env registers its
        # compose project under the env session "<trial>__env" (verified live:
        # container fix-git__<id>__env-main-1, project fix-git__<id>__env).
        base = self.session_id
        if base.endswith("__agent"):
            base = base[: -len("__agent")]
        project = _sanitize_docker_compose_project_name(f"{base}__env")
        proc = await asyncio.create_subprocess_exec(
            "docker",
            "ps",
            "-q",
            "--filter",
            f"label=com.docker.compose.project={project}",
            "--filter",
            "label=com.docker.compose.service=main",
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        stdout, stderr = await proc.communicate()
        cid = stdout.decode().strip().splitlines()[0].strip() if stdout.strip() else ""
        if not cid:
            raise RuntimeError(
                f"cannot resolve main container for compose project {project!r}: "
                f"{stderr.decode().strip()}"
            )
        logger.info("resolved task container %s (project %s)", cid, project)
        return cid

    def _write_exec_wrapper(self, cid: str, shell_dir: Path) -> Path:
        # formatShellPrefixCommand splits the prefix at the last " -" and
        # single-quotes the executable part, so a multi-word command like
        # "docker exec -i <cid> bash" would collapse into one broken word.
        # A single-file wrapper keeps the prefix a single word.
        wrapper = shell_dir / "fc-exec"
        (shell_dir / "exec-processes").unlink(missing_ok=True)
        registry = shlex.quote(str(shell_dir / "exec-processes"))
        identity_script = (
            "stat=$(cat /proc/$$/stat) || exit 1; "
            "rest=${stat##*) }; "
            "read -ra fields <<< \"$rest\"; "
            "printf '%s:%s\\n' $$ \"${fields[19]}\" || exit 1; "
            "exec bash \"$@\""
        )
        wrapper.write_text(
            "#!/bin/bash\n"
            "set -o pipefail\n"
            "docker exec -i "
            f"{shlex.quote(cid)} bash -c {shlex.quote(identity_script)} "
            "fc-exec \"$@\" | {\n"
            "    IFS= read -r identity || exit 1\n"
            f"    printf '%s\\n' \"$identity\" >> {registry} || exit 1\n"
            "    cat\n"
            "}\n"
        )
        wrapper.chmod(0o755)
        logger.info("exec wrapper written: %s", wrapper)
        return wrapper

    async def _cleanup_exec_processes(self, cid: str, shell_dir: Path) -> None:
        cleanup_started = time.monotonic()
        registry = shell_dir / "exec-processes"
        if not registry.exists():
            logger.info(
                "container shell cleanup completed: records=0 elapsed_s=%.3f",
                time.monotonic() - cleanup_started,
            )
            return
        records = []
        for line in registry.read_text().splitlines():
            fields = line.strip().split(":")
            if len(fields) == 2 and all(field.isdigit() for field in fields):
                records.append(f"{fields[0]}:{fields[1]}")
        registry.unlink(missing_ok=True)
        logger.info(
            "container shell cleanup started: records=%d", len(records),
        )
        for record_index, record in enumerate(records, start=1):
            pid, start_ticks = record.split(":")
            remaining = self.CLEANUP_TOTAL_TIMEOUT_S - (
                time.monotonic() - cleanup_started
            )
            if remaining <= 0:
                logger.warning(
                    "container shell cleanup total deadline reached: "
                    "record_index=%d records=%d elapsed_s=%.3f",
                    record_index, len(records), time.monotonic() - cleanup_started,
                )
                break
            logger.info(
                "container shell cleanup record started: record_index=%d "
                "host_pid=%s timeout_s=%.3f",
                record_index, os.getpid(), min(self.CLEANUP_RECORD_TIMEOUT_S, remaining),
            )
            script = (
                f"read pid comm state rest < /proc/{pid}/stat 2>/dev/null || exit 0; "
                f"[ \"$state\" != Z ] || exit 0; "
                f"set -- $rest; [ \"${{19}}\" = {start_ticks} ] || exit 0; "
                f"kill -KILL -{pid} 2>/dev/null || kill -KILL {pid} 2>/dev/null || true"
            )
            proc = None
            record_started = time.monotonic()
            try:
                proc = await asyncio.create_subprocess_exec(
                    "docker", "exec", cid, "sh", "-c", script,
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE,
                )
                _, stderr = await asyncio.wait_for(
                    proc.communicate(),
                    timeout=min(self.CLEANUP_RECORD_TIMEOUT_S, remaining),
                )
                if proc.returncode:
                    logger.warning(
                        "container shell cleanup failed for pid %s: %s",
                        pid, stderr.decode(errors="replace").strip(),
                    )
                logger.info(
                    "container shell cleanup record completed: record_index=%d "
                    "returncode=%s elapsed_s=%.3f",
                    record_index, proc.returncode, time.monotonic() - record_started,
                )
            except TimeoutError:
                logger.warning(
                    "container shell cleanup timeout: record_index=%d elapsed_s=%.3f",
                    record_index, time.monotonic() - record_started,
                )
                if proc is not None and proc.returncode is None:
                    proc.kill()
                    logger.info(
                        "container shell cleanup process killed: record_index=%d",
                        record_index,
                    )
                    await proc.wait()
            except OSError as error:
                logger.warning(
                    "container shell cleanup failed for pid %s: %s", pid, error,
                )
            except asyncio.CancelledError:
                if proc is not None and proc.returncode is None:
                    proc.kill()
                    await proc.wait()
                raise
            finally:
                if proc is not None and proc.returncode is None:
                    proc.kill()
                    await proc.wait()
        logger.info(
            "container shell cleanup completed: records=%d elapsed_s=%.3f",
            len(records), time.monotonic() - cleanup_started,
        )

    def _engine_env(self, wrapper: Path, shell_dir: Path) -> dict[str, str]:
        # The fusion-code process runs on the HOST, so it reaches the engine
        # over plain localhost:11434 (no vpnkit/host.docker.internal hop).
        env = {
            "FUSION_MLX_BASE_URL": os.environ.get(
                "FUSION_CODE_TB2_ENGINE_URL", "http://localhost:11434"
            ),
            "FUSION_AUTH_TOKEN": os.environ["FUSION_CODE_TB2_ENGINE_KEY"],
            "FUSION_MODEL": os.environ.get(
                "FUSION_CODE_TB2_MODEL", "Qwen3.8-27B-4bit-mtp"
            ),
            "FUSION_MLX_MODEL": os.environ.get(
                "FUSION_CODE_TB2_MODEL", "Qwen3.8-27B-4bit-mtp"
            ),
            "FUSION_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
            "FUSION_CODE_SHELL_PREFIX": f"{wrapper} -c",
            "TMPDIR": str(shell_dir),
            "FUSION_CODE_DIAGNOSTICS_FILE": str(
                self.logs_dir / "fusion-code-diagnostics.jsonl"
            ),
        }
        # Eval-gate arm (#389 Gate B/C): route chat requests to the engine's
        # (model, adapter) derived instance when an adapter is configured.
        adapter_path = os.environ.get("FUSION_CODE_TB2_ADAPTER")
        if adapter_path:
            # Fail fast on model/adapter mismatch: the adapter's training
            # base is the parent directory name of the adapter path
            # (adapters/<BASE>/adapt-*), and FUSION_CODE_TB2_MODEL must be
            # that base. A mismatch (e.g. 8B LoRA + default 27B) produces
            # a shape-mismatch engine error and an OPEN circuit breaker
            # that voids every trial in the run (observed 2026-12-05).
            expected_model = Path(adapter_path).resolve().parent.name
            actual_model = env["FUSION_MODEL"]
            if actual_model != expected_model:
                raise SystemExit(
                    f"model/adapter mismatch: FUSION_CODE_TB2_MODEL="
                    f"{actual_model!r} but adapter {adapter_path!r} was "
                    f"trained on base {expected_model!r}; pass "
                    f"MODEL={expected_model}"
                )
            env["FUSION_CODE_ADAPTERS"] = adapter_path
            logger.info("adapter arm: FUSION_CODE_ADAPTERS=%s", adapter_path)
        # #472 guidelines gate arm: inject mined procedural guidelines into
        # the system prompt when a guidelines file is configured. Independent
        # of the adapter arm — both env vars stack.
        guidelines_path = os.environ.get("FUSION_CODE_GUIDELINES")
        if guidelines_path:
            env["FUSION_CODE_GUIDELINES"] = guidelines_path
            logger.info(
                "guidelines arm: FUSION_CODE_GUIDELINES=%s", guidelines_path
            )
        # Round-3 seed sweep: forward the inference-parameter knobs so a
        # sweep can vary sampling without rebuilding. Unset = model defaults.
        for knob in ("FUSION_MLX_TEMPERATURE", "FUSION_MLX_TOP_P"):
            value = os.environ.get(knob)
            if value:
                env[knob] = value
                logger.info("inference knob: %s=%s", knob, value)
        # Large-teacher arms (32B via mitm): a foreign-evicted 32B reload can
        # stall the SSE stream past the 90s idle default, and a contended
        # engine can wedge the scheduler slot past the 60s header-phase
        # default, so the timeout knobs must be forwardable too.
        # Unset = adapter defaults.
        for knob in (
            "FUSION_MLX_TIMEOUT_MS",
            "FUSION_MLX_STREAM_IDLE_TIMEOUT_MS",
            "FUSION_MLX_WARMUP_TIMEOUT_MS",
            # messages.ts stream watchdog (300s default) — a different knob
            # from the adapter-level FUSION_MLX_STREAM_IDLE_TIMEOUT_MS.
            "FUSION_STREAM_IDLE_TIMEOUT_MS",
            # sseStream.ts budgets: 60s inter-chunk stall / 180s first-token
            # defaults kill slow teacher models under contention; "0"
            # disables them and leaves the 600s hard per-read backstop.
            "FUSION_CODE_SSE_STALL_MS",
            "FUSION_CODE_SSE_FIRST_TOKEN_MS",
        ):
            value = os.environ.get(knob)
            if value:
                env[knob] = value
                logger.info("timeout knob: %s=%s", knob, value)
        # Script-mode context economy arm (#450): BENCH_REPL_MODE=1 forces
        # REPL mode on for this build (REPL_ONLY_TOOLS hides the primitive
        # tools, so long tool chains batch through one script call and only
        # the final expression enters context). Default off — the baseline
        # arm keeps the plain per-tool-call loop.
        if os.environ.get("BENCH_REPL_MODE") == "1":
            env["FUSION_CODE_REPL"] = "1"
            logger.info("script-mode arm: FUSION_CODE_REPL=1 (issue #450 measurement)")
        return env

    def _mirror_dir(self) -> Path:
        return Path(os.environ["FUSION_CODE_TB2_MIRROR_DIR"]).resolve()

    async def run(
        self, instruction: str, environment: BaseEnvironment, context: AgentContext
    ) -> None:
        context.metadata = {
            **(context.metadata or {}),
            "model": self.model_name,
            "source_revision": os.environ.get("FUSION_CODE_TB2_SOURCE_REVISION", ""),
        }
        cid = await self._resolve_container(environment)
        shell_dir = Path(
            os.environ.get("FUSION_CODE_TB2_SHELL_DIR", "/tmp/tb2-shell")
        )
        shell_dir.mkdir(parents=True, exist_ok=True)
        wrapper = self._write_exec_wrapper(cid, shell_dir)
        mirror = self._mirror_dir()
        if not mirror.is_dir():
            raise RuntimeError(f"mirror dir missing: {mirror} (see spike-s1.sh)")
        repo_path = os.environ.get("FUSION_CODE_TB2_REPO_PATH", "/app/personal-site")

        binary = os.environ.get(
            "FUSION_CODE_TB2_HOST_BINARY", str(Path.home() / ".local/bin/fusion-code")
        )
        env = self._engine_env(wrapper, shell_dir)
        # The model sees host paths; tell it where the container repo lives so
        # it does not cd into a path that only exists inside the container.
        preamble = (
            "You are running as an external agent: your file tools operate on "
            f"the host workspace {mirror}, which is mirrored live into the task "
            f"container at {repo_path}. Every shell command you run executes "
            "inside the task container, where the same workspace is mounted at "
            f"both {mirror} and {repo_path}. Use {mirror} as your working "
            "directory.\n\n"
        )
        log_path = self.logs_dir / "fusion-code-stream.jsonl"
        logger.info(
            "launching host fusion-code: binary=%s cwd=%s log=%s",
            binary,
            mirror,
            log_path,
        )
        stderr_path = self.logs_dir / "fusion-code-stderr.log"
        proc = None
        try:
            with open(log_path, "w") as log_file, open(stderr_path, "w") as stderr_file:
                proc = await asyncio.create_subprocess_exec(
                    binary,
                    "--verbose",
                    "--output-format=stream-json",
                    # TB2 tasks are throwaway containers with no network egress
                    # from the agent; same rationale as harness-gain run.ts:451.
                    "--dangerously-skip-permissions",
                    "--max-turns",
                    os.environ.get("FUSION_CODE_TB2_MAX_TURNS", "12"),
                    "--max-duration",
                    os.environ.get("FUSION_CODE_TB2_MAX_DURATION_S", "869"),
                    "-p",
                    cwd=str(mirror),
                    env=env,
                    stdin=asyncio.subprocess.PIPE,
                    stdout=log_file,
                    stderr=stderr_file,
                )
                # Own timeout must leave time for CLI startup and for an in-flight
                # tool to close after --max-duration fires. Harbor's task cap is
                # 900s, so the default watchdog stays below it at 899s. An explicit
                # timeout is a lower bound here: the configured generation deadline
                # still gets time to deliver its terminal result.
                max_duration = float(
                    os.environ.get("FUSION_CODE_TB2_MAX_DURATION_S", "869")
                )
                own_timeout = max(
                    float(os.environ.get("FUSION_CODE_TB2_AGENT_TIMEOUT_S", "899")),
                    max_duration + 30,
                )
                # StopLoss early-abort watcher (#449). Default OFF. Needs BOTH
                # BENCH_STOPLOSS=1 and BENCH_STOPLOSS_MODEL (weights json from
                # stoploss_eval.py). Without the weights file it is log-only
                # (scores are logged, nothing is killed). A kill marks
                # aborted_early in context.metadata so collect_results.py can
                # report reclaimed GPU-seconds AND false-abort cost separately.
                stoploss = self._stoploss_config(own_timeout)
                logger.info(
                    "waiting for host process exit: pid=%s own_timeout_s=%s",
                    proc.pid, own_timeout,
                )
                wait_task = asyncio.create_task(proc.wait())
                comm_task = asyncio.create_task(
                    proc.communicate(preamble.encode() + instruction.encode())
                )
                aborted_early = False
                timed_out = False
                elapsed = 0.0
                poll_s = float(os.environ.get("BENCH_STOPLOSS_POLL_S", "30"))
                wait_started = time.monotonic()
                while not wait_task.done():
                    remaining_s = own_timeout - elapsed
                    sleep_s = min(poll_s, max(remaining_s, 0.1))
                    sleep_task = asyncio.create_task(asyncio.sleep(sleep_s))
                    done, _ = await asyncio.wait(
                        (wait_task, sleep_task),
                        timeout=sleep_s + 0.1,
                        return_when=asyncio.FIRST_COMPLETED,
                    )
                    if sleep_task not in done:
                        sleep_task.cancel()
                        await asyncio.gather(sleep_task, return_exceptions=True)
                    elapsed = time.monotonic() - wait_started
                    if stoploss is not None:
                        self._stoploss_poll(stoploss, log_path, elapsed, proc)
                        if stoploss["aborted"]:
                            aborted_early = True
                            break
                    if wait_task.done():
                        break
                    if elapsed >= own_timeout:
                        timed_out = True
                        logger.error(
                            "host process timeout elapsed: pid=%s adapter_elapsed_s=%.3f "
                            "poll_elapsed_s=%.3f returncode=%s",
                            proc.pid, time.monotonic() - wait_started, elapsed,
                            proc.returncode,
                        )
                        logger.error(
                            "fusion-code exceeded own timeout of %ss; killing",
                            own_timeout,
                        )
                        break
                if not wait_task.done() or aborted_early:
                    logger.warning(
                        "host process kill requested: pid=%s adapter_elapsed_s=%.3f",
                        proc.pid, time.monotonic() - wait_started,
                    )
                    if proc.returncode is None:
                        proc.kill()
                    try:
                        await asyncio.wait_for(wait_task, timeout=10)
                    except Exception as error:
                        logger.warning(
                            "host process kill wait incomplete: pid=%s returncode=%s error=%s",
                            proc.pid, proc.returncode, error,
                        )
                if not comm_task.done():
                    if proc.stdin is not None:
                        proc.stdin.close()
                    comm_task.cancel()
                await asyncio.gather(comm_task, return_exceptions=True)
            logger.info(
                "host process wait completed: pid=%s returncode=%s adapter_elapsed_s=%.3f",
                proc.pid, proc.returncode, time.monotonic() - wait_started,
            )
            if proc.returncode != 0 or aborted_early:
                logger.error(
                    "fusion-code exited with code %s; see %s", proc.returncode, log_path
                )
                await self._cleanup_exec_processes(cid, shell_dir)
            context.metadata = {
                **(context.metadata or {}),
                "timed_out": timed_out,
                "process_exit_code": proc.returncode,
            }
            if aborted_early:
                context.metadata = {
                    **(context.metadata or {}),
                    "aborted_early": True,
                    "abort_time_s": round(elapsed, 1),
                }
        except (asyncio.CancelledError, TimeoutError):
            logger.error(
                "outer timeout or cancellation during process wait; recording process evidence"
            )
            if proc is not None:
                if proc.returncode is None:
                    proc.kill()
                    try:
                        await asyncio.wait_for(proc.wait(), timeout=5)
                    except Exception:
                        logger.warning("post-kill process wait incomplete: pid=%s", proc.pid)
                exit_code = proc.returncode if isinstance(proc.returncode, int) else -9
                context.metadata = {
                    **(context.metadata or {}),
                    "timed_out": True,
                    "process_exit_code": exit_code,
                }
                if exit_code == -9:
                    logger.error(
                        "process exit code unverified after kill; recorded -9 (SIGKILL assumed)"
                    )
            raise
        self._copy_l2_manifest(mirror)
        self._populate_usage(context, log_path)

    def _copy_l2_manifest(self, mirror: str) -> None:
        # Copy the L2 event manifest sidecar (FUSION_CODE_L2_MANIFEST=1)
        # for this run's cwd into logs_dir so stoploss_dataset.py can use
        # it as the feature source. Best-effort: absent file = no-op.
        try:
            projects = Path.home() / ".fusion-code" / "projects"
            encoded = str(mirror).replace("/", "-").replace("_", "-").strip("-")
            candidates = [
                p
                for p in projects.rglob("*.events.jsonl")
                if p.name.startswith(encoded[:40])
            ]
            if not candidates:
                return
            newest = max(candidates, key=lambda p: p.stat().st_mtime)
            (self.logs_dir / "fusion-code-events.jsonl").write_bytes(
                newest.read_bytes()
            )
            logger.info("copied L2 manifest %s", newest.name)
        except Exception as error:
            logger.warning("L2 manifest copy skipped: %s", error)

    def _stoploss_config(self, own_timeout: float) -> dict | None:
        if os.environ.get("BENCH_STOPLOSS") != "1":
            return None
        weights_path = os.environ.get("BENCH_STOPLOSS_MODEL", "")
        weights = None
        if weights_path:
            try:
                weights = json.loads(Path(weights_path).read_text())
            except (OSError, json.JSONDecodeError) as error:
                logger.error("stoploss weights unreadable (%s); watcher stays log-only", error)
        return {
            "weights": weights,
            "threshold": float(os.environ.get("BENCH_STOPLOSS_THRESHOLD", weights.get("threshold", 0.5) if weights else "0.5")),
            "cap_s": own_timeout,
            "aborted": False,
        }

    def _stoploss_poll(
        self,
        config: dict,
        log_path: Path,
        elapsed: float,
        proc: asyncio.subprocess.Process,
    ) -> None:
        from stoploss_lib import extract_features, score

        try:
            features = extract_features(log_path, config["cap_s"], elapsed)
            if config["weights"] is None:
                logger.info("stoploss log-only features: %s", features)
                return
            probability = score(features, config["weights"])
            logger.info("stoploss p=%.3f threshold=%.2f features=%s", probability, config["threshold"], features)
            if probability >= config["threshold"]:
                logger.warning(
                    "stoploss ABORT: p=%.3f >= %.2f at %ss (early kill, verifier still runs)",
                    probability,
                    config["threshold"],
                    round(elapsed, 1),
                )
                config["aborted"] = True
                proc.kill()
        except Exception as error:
            # Watcher must never take the trial down on its own failure.
            logger.warning("stoploss poll skipped: %s", error)

    def _populate_usage(self, context: AgentContext, log_path: Path) -> None:
        # Best-effort: the stream-json result event carries usage
        # (input_tokens includes cache reads per fusion-code's schema) plus
        # per-model usage under modelUsage. Never fail the trial over this.
        try:
            lines = log_path.read_text(errors="replace").strip().splitlines()
            for line in reversed(lines):
                # Keep Harbor's usage context tolerant of older transcripts.
                # Quality evidence collection separately validates strict JSONL.
                line = line.strip()
                if not line.startswith("{"):
                    continue
                try:
                    event = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if event.get("type") != "result":
                    continue
                usage = event.get("usage") or {}
                if usage:
                    context.n_input_tokens = usage.get("input_tokens") or usage.get(
                        "prompt_tokens"
                    )
                    context.n_output_tokens = usage.get("output_tokens") or usage.get(
                        "completion_tokens"
                    )
                    context.n_cache_tokens = (
                        usage.get("cache_read_input_tokens") or 0
                    ) + (usage.get("cache_creation_input_tokens") or 0)
                model_usage = event.get("modelUsage") or {}
                if model_usage:
                    from harbor.models.agent.context import ModelUsage

                    context.model_usage = {
                        name: ModelUsage(
                            n_input_tokens=m.get("inputTokens") or 0,
                            n_output_tokens=m.get("outputTokens") or 0,
                            n_cache_tokens=(m.get("cacheReadInputTokens") or 0)
                            + (m.get("cacheCreationInputTokens") or 0),
                            cost_usd=m.get("costUSD") or 0.0,
                        )
                        for name, m in model_usage.items()
                    }
                # Turn-rate telemetry: S1 showed ~28s/turn on the shared
                # engine, which is what turns a 20-task run into hours. Keep
                # it visible per trial.
                num_turns = event.get("num_turns")
                duration_ms = event.get("duration_ms")
                if num_turns and duration_ms:
                    context.metadata = {
                        **(context.metadata or {}),
                        "num_turns": num_turns,
                        "duration_s": round(duration_ms / 1000, 1),
                        "seconds_per_turn": round(
                            duration_ms / 1000 / num_turns, 1
                        ),
                    }
                break
        except Exception as error:
            logger.warning("usage parsing skipped: %s", error)

    def populate_context_post_run(self, context: AgentContext) -> None:
        logger.info(
            "fusion-code external trial done: session_id=%s", self.session_id
        )
