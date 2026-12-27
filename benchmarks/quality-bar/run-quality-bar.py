#!/usr/bin/env python3
import argparse
import hashlib
import json
import logging
import math
import os
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

logging.basicConfig(level=logging.INFO, format="[quality-bar] %(message)s")
logger = logging.getLogger("quality-bar")
REPO = Path(__file__).resolve().parents[2]
SUBSET = Path(__file__).with_name("subset.json")
REQUIRED_ROW_FIELDS = (
    "id", "source", "resolved", "generation_failure", "tool_failures", "retries",
    "wall_seconds", "tokens_in", "tokens_out", "failure_provenance", "evaluator",
)
REQUIRED_EVALUATOR_FIELDS = (
    "schema_version", "subset_digest", "model", "harness", "commit", "generated_at",
    "started_at", "budgets", "permissions", "task_count", "total", "resolved",
    "generation_failures", "tool_failures", "retries", "wall_seconds", "tokens_in",
    "tokens_out", "valid", "failures", "rows",
)
BUDGETS = {
    "harness_gain_max_turns": 12,
    "harness_gain_wall_seconds": 900,
    "tb2_wall_seconds": 870,
    "tb2_max_turns": 12,
    "max_output_tokens_per_turn": 8192,
    "branch_retry": False,
}
PERMISSIONS = "dangerously-skip-permissions"
SOURCE_BUDGET_KEYS = {
    "harness-gain": ("harness_gain_max_turns", "harness_gain_wall_seconds", "max_output_tokens_per_turn", "branch_retry"),
    "tb2-a20": ("tb2_wall_seconds", "tb2_max_turns", "max_output_tokens_per_turn", "branch_retry"),
}


def digest_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def canonical(value: object) -> bytes:
    return json.dumps(value, sort_keys=True, separators=(",", ":")).encode()


def source_digests(subset: dict) -> dict[str, str]:
    result = {}
    for name, config in subset["sources"].items():
        for kind in ("suite", "tasks"):
            path = config.get(kind)
            if path:
                result[f"{name}:{kind}"] = digest_bytes((REPO / path).read_bytes())
    return result


def load_subset() -> tuple[dict, str]:
    data = json.loads(SUBSET.read_text())
    ids = [task["id"] for task in data["tasks"]]
    if len(ids) < max(30, data.get("minimum_tasks", 30)) or len(ids) != len(set(ids)):
        raise ValueError("quality subset requires at least 30 unique task ids")
    tasks = json.loads((REPO / "benchmarks/harness-gain/tasks.json").read_text())
    known = {task["id"]: task for task in tasks["tasks"]}
    for task in data["tasks"]:
        if task["source"] == "harness-gain":
            actual = known.get(task["id"])
            if actual is None:
                raise ValueError(f"unknown harness-gain task: {task['id']}")
            for field in ("difficulty", "kind"):
                if task.get(field) != actual.get(field):
                    raise ValueError(f"task metadata mismatch: {task['id']} {field}")
    return data, digest_bytes(canonical({"tasks": data["tasks"], "sources": source_digests(data)}))


def selected_ids(subset: dict, source: str) -> list[str]:
    return [task["id"] for task in subset["tasks"] if task["source"] == source]


def command_for(subset: dict, source: str, output: Path, model: str, engine_url: str = "", engine_log: str = "") -> tuple[list[str], dict[str, str]]:
    common = {
        "FUSION_MLX_BASE_URL": engine_url or os.environ.get("FUSION_MLX_BASE_URL") or "http://127.0.0.1:11432/v1",
        "FUSION_CODE_MAX_OUTPUT_TOKENS": str(BUDGETS["max_output_tokens_per_turn"]),
        "BENCH_BRANCH_RETRY": "0",
    }
    if source == "harness-gain":
        return (
            ["bun", "run", "benchmarks/harness-gain/run.ts", "--harness", "fusion-code",
             "--only", ",".join(selected_ids(subset, source)), "--out", str(output),
             "--timeout", str(BUDGETS["harness_gain_wall_seconds"]), "--output-format", "stream-json", "--verbose"],
            {**common, "BENCH_MODEL": model,
             "BENCH_MAX_DURATION_S": str(BUDGETS["harness_gain_wall_seconds"] - 1)},
        )
    return (
        ["bash", "benchmarks/tb2/run-a20.sh"],
        {
            **common,
            "TASKS": ",".join(selected_ids(subset, source)),
            "A20_STRICT": "1",
            "MODEL": model,
            "REPO": str(REPO),
            "ENGINE_URL": common["FUSION_MLX_BASE_URL"],
            **({"FUSION_MLX_LOG": engine_log} if engine_log else {}),
            "A20_OUTPUT": str(output),
            "TB2_SOURCE_REVISION": subset["sources"][source]["revision"],
            "TB2_SOURCE_PATH": str(output / "source"),
            "TB2_MIRROR_ROOT": str(output / "mirror"),
            "TB2_SHELL_DIR": str(output / "shell"),
            "FUSION_CODE_TB2_AGENT_TIMEOUT_S": "899",
            "FUSION_CODE_TB2_MAX_DURATION_S": str(BUDGETS["tb2_wall_seconds"] - 1),
            "FUSION_CODE_TB2_ENGINE_URL": common["FUSION_MLX_BASE_URL"],
            "FUSION_CODE_TB2_MAX_TURNS": str(BUDGETS["tb2_max_turns"]),
            "TB2_VERIFIER_BASH_ENV": str(output / "verifier-bash-env.sh"),
            "TB2_VERIFIER_UBUNTU_MIRROR": os.environ.get(
                "TB2_VERIFIER_UBUNTU_MIRROR", "https://mirrors.aliyun.com/ubuntu"
            ),
            **{key: os.environ[key] for key in (
                "TB2_VERIFIER_UV_PYTHON_INSTALL_MIRROR",
                "TB2_VERIFIER_UV_DEFAULT_INDEX",
            ) if os.environ.get(key)},
        },
    )


def prepare_verifier_environment(output: Path, environment: dict[str, str]) -> str:
    startup_path = Path(environment["TB2_VERIFIER_BASH_ENV"])
    startup_path.parent.mkdir(parents=True, exist_ok=True)
    startup_path.write_bytes((REPO / "benchmarks/tb2/verifier-bash-env.sh").read_bytes())
    startup_path.chmod(0o644)
    digest = digest_bytes(startup_path.read_bytes())
    logger.info("TB2 verifier Bash environment staged: %s (sha256=%s)", startup_path, digest)
    return digest


def valid_number(value: object) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and value >= 0


def valid_count(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


def validate_report(report: object, subset: dict, expected_digest: str, started_at: str | None = None, model: str | None = None, harness: str | None = None, commit: str | None = None) -> list[str]:
    errors = []
    if not isinstance(report, dict):
        return ["report must be a JSON object"]
    for field, expected in (("model", model), ("harness", harness), ("commit", commit)):
        if expected is not None and report.get(field) != expected:
            errors.append(f"report {field} differs from the evaluation identity")
    for field in REQUIRED_EVALUATOR_FIELDS:
        if field not in report:
            errors.append(f"missing field: {field}")
    if errors:
        return errors
    if report["schema_version"] != 1:
        errors.append("schema_version must be 1")
    if report["subset_digest"] != expected_digest:
        errors.append("subset digest mismatch")
    if report.get("budgets") != BUDGETS:
        errors.append("report budgets differ from the pinned execution budgets")
    if report.get("permissions") != PERMISSIONS:
        errors.append("report permissions differ from the pinned execution permissions")
    try:
        generated = datetime.fromisoformat(str(report["generated_at"]).replace("Z", "+00:00"))
        if generated.tzinfo is None or generated > datetime.now(timezone.utc):
            errors.append("generated_at must be a past timezone-aware timestamp")
    except ValueError:
        errors.append("generated_at must be an ISO timestamp")
    try:
        started = datetime.fromisoformat(str(report["started_at"]).replace("Z", "+00:00"))
        if started.tzinfo is None or started > generated:
            errors.append("started_at must be a timezone-aware timestamp no later than generated_at")
    except (ValueError, UnboundLocalError):
        errors.append("started_at must be an ISO timestamp")
    if started_at:
        try:
            evaluation_started = datetime.fromisoformat(started_at.replace("Z", "+00:00"))
            if evaluation_started.tzinfo is None:
                raise ValueError("timezone required")
            if generated < evaluation_started:
                errors.append("report predates this evaluation")
        except (ValueError, UnboundLocalError):
            errors.append("invalid evaluation timestamp")
    expected = {task["id"]: task["source"] for task in subset["tasks"]}
    rows = report["rows"]
    if not isinstance(rows, list):
        return errors + ["rows must be a list"]
    seen = set()
    for index, row in enumerate(rows):
        if not isinstance(row, dict):
            errors.append(f"row {index} is not an object")
            continue
        for field in REQUIRED_ROW_FIELDS:
            if field not in row:
                errors.append(f"row {index}: missing {field}")
        task_id = row.get("id")
        if task_id not in expected:
            errors.append(f"row {index}: unexpected task id {task_id!r}")
            continue
        if task_id in seen:
            errors.append(f"duplicate task id: {task_id}")
        seen.add(task_id)
        if row.get("source") != expected[task_id]:
            errors.append(f"row {task_id}: source mismatch")
        for field in ("resolved", "generation_failure"):
            if not isinstance(row.get(field), bool):
                errors.append(f"row {task_id}: {field} must be a boolean")
        for field in ("tool_failures", "retries", "tokens_in", "tokens_out"):
            if not valid_count(row.get(field)):
                errors.append(f"row {task_id}: {field} must be a nonnegative integer")
        if not valid_number(row.get("wall_seconds")):
            errors.append(f"row {task_id}: invalid wall_seconds")
        evaluator = row.get("evaluator")
        expected_evaluator = "harbor-verifier" if expected[task_id] == "tb2-a20" else "harness-gain-deterministic-verifier"
        if evaluator != expected_evaluator:
            errors.append(f"row {task_id}: independent evaluator {expected_evaluator} required")
        if not isinstance(row.get("failure_provenance"), str) or not row["failure_provenance"]:
            errors.append(f"row {task_id}: nonempty string failure_provenance required")
        if row.get("tokens_in") == 0:
            errors.append(f"row {task_id}: zero input tokens indicates missing generation evidence")
        if row.get("generation_failure") is True and not row.get("failure_provenance"):
            errors.append(f"row {task_id}: generation failure requires provenance")
    if seen != set(expected):
        errors.append(f"missing tasks: {sorted(set(expected) - seen)}")
    for field in ("model", "harness", "commit"):
        if not isinstance(report.get(field), str) or not report[field].strip():
            errors.append(f"missing evidence identity: {field}")
    for field in ("generation_failures", "tool_failures", "retries", "tokens_in", "tokens_out"):
        if not valid_count(report.get(field)):
            errors.append(f"invalid aggregate: {field}")
    if not isinstance(report.get("valid"), bool) or report["valid"] is not True:
        errors.append("report is not marked valid")
    if report.get("failures"):
        errors.append("report has explicit gate failures")
    if report.get("total") != len(expected) or report.get("task_count") != len(expected):
        errors.append("report task count does not cover the full pinned subset")
    if report.get("resolved") != sum(row.get("resolved") is True for row in rows):
        errors.append("resolved aggregate mismatch")
    for field in ("generation_failures", "tool_failures", "retries", "tokens_in", "tokens_out"):
        if not valid_number(report.get(field)) or report.get(field) != sum(row.get(field, 0) for row in rows if valid_number(row.get(field))):
            errors.append(f"{field} aggregate mismatch")
    if not valid_number(report.get("wall_seconds")) or not math.isclose(report["wall_seconds"], sum(row.get("wall_seconds", 0) for row in rows if valid_number(row.get("wall_seconds")))):
        errors.append("wall_seconds aggregate mismatch")
    return errors


def write_gate_result(output: Path, args: argparse.Namespace, digest: str, errors: list[str], report: dict | None = None) -> None:
    result = {
        "schema_version": 1,
        "subset_digest": digest,
        "candidate_commit": args.commit,
        "incumbent_commit": args.incumbent,
        "model": args.model,
        "harness": args.harness,
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "pass": not errors,
        "failures": errors,
        "candidate": report,
    }
    output.mkdir(parents=True, exist_ok=True)
    if report is not None:
        (output / "candidate-report.json").write_text(json.dumps(report, indent=4) + "\n")
    (output / "gate-result.json").write_text(json.dumps(result, indent=4) + "\n")
    if errors:
        for error in errors:
            logger.error(error)
    else:
        logger.info("PASS: complete independent evidence for %s", report["total"])


def transcript_metadata(path: Path) -> dict:
    if not path.is_file():
        raise ValueError(f"transcript required for execution evidence: {path}")
    calls = set()
    failures = 0
    retries = 0
    for line_number, line in enumerate(path.read_text(errors="replace").splitlines(), 1):
        if not line.strip():
            raise ValueError(f"malformed JSONL line {line_number}: blank line: {path}")
        try:
            event = json.loads(line)
        except json.JSONDecodeError as error:
            raise ValueError(f"malformed JSONL line {line_number}: {error.msg}: {path}") from error
        for subtype in event.get("subtypes") or []:
            if "retry" in str(subtype).lower():
                retries += 1
        if event.get("subtype") == "api_retry":
            retries += 1
        message = event.get("message") or {}
        for block in message.get("content") or []:
            if not isinstance(block, dict):
                continue
            if block.get("type") == "tool_use":
                if not block.get("id"):
                    raise ValueError(f"tool call id missing: {path}")
                calls.add(block["id"])
            if block.get("type") == "tool_result" and block.get("is_error") is True:
                failures += 1
    return {"tool_failures": failures, "tool_calls": len(calls), "retries": retries}


def stream_execution_outcome(path: Path) -> dict:
    if not path.is_file():
        raise ValueError(f"stream transcript required for execution evidence: {path}")
    lines = path.read_text(errors="replace").splitlines()
    for line_number in range(len(lines), 0, -1):
        line = lines[line_number - 1]
        if not line.strip():
            raise ValueError(f"malformed JSONL line {line_number}: blank line: {path}")
        try:
            event = json.loads(line)
        except json.JSONDecodeError as error:
            raise ValueError(f"malformed JSONL line {line_number}: {error.msg}: {path}") from error
        if event.get("type") != "result":
            continue
        if not isinstance(event.get("is_error"), bool):
            raise ValueError(f"headless result lacks a boolean execution outcome: {path}")
        return {
            "is_error": event["is_error"],
            "subtype": event.get("subtype") or "unknown",
            "models": list((event.get("modelUsage") or {}).keys()),
        }
    raise ValueError(f"headless result event required for execution evidence: {path}")


def row_metadata(source_dir: Path, task_id: str, branch_retried: bool) -> dict:
    suffixes = ["", ".branch-retry"] if branch_retried else [""]
    metadata = {"tool_failures": 0, "tool_calls": 0, "retries": 0}
    for suffix in suffixes:
        attempt = transcript_metadata(source_dir / f"{task_id}{suffix}.transcript.jsonl")
        for field in metadata:
            metadata[field] += attempt[field]
    return metadata


def collect_harness(source_dir: Path, subset: dict, model: str, started_at: str | None = None) -> list[dict]:
    report = json.loads((source_dir / "summary.json").read_text())
    if report.get("model") != model:
        raise ValueError("harness-gain model differs from requested model")
    if report.get("harness") != "fusion-code":
        raise ValueError("harness-gain harness differs from requested harness")
    if started_at is not None:
        try:
            summary_time = datetime.fromisoformat(str(report.get("date")).replace("Z", "+00:00"))
            evaluation_started = datetime.fromisoformat(started_at.replace("Z", "+00:00"))
            if summary_time.tzinfo is None or evaluation_started.tzinfo is None:
                raise ValueError("timezone required")
            if summary_time < evaluation_started:
                raise ValueError("harness-gain summary predates this evaluation")
        except (TypeError, ValueError) as error:
            if "predates this evaluation" in str(error):
                raise
            raise ValueError("harness-gain valid timezone-aware timestamps required") from error
    expected = set(selected_ids(subset, "harness-gain"))
    rows = []
    for row in report.get("rows", []):
        if row["id"] not in expected:
            raise ValueError(f"unexpected harness-gain row: {row['id']}")
        branch_retried = row.get("branchRetried") is True
        initial = row.get("initialAttempt")
        if branch_retried and not isinstance(initial, dict):
            raise ValueError(f"{row['id']}: initial branch attempt evidence required")
        metadata = row_metadata(source_dir, row["id"], branch_retried)
        tokens_in = row.get("tokensIn")
        tokens_out = row.get("tokensOut")
        wall_seconds = row.get("wallSeconds")
        timed_out = row.get("timedOut") is True
        if not valid_count(tokens_in) or not valid_count(tokens_out) or tokens_in == 0:
            raise ValueError(f"{row['id']}: missing generation evidence")
        if not valid_number(wall_seconds):
            raise ValueError(f"{row['id']}: valid wall time required")
        if initial:
            if list((initial.get("modelUsage") or {}).keys()) != [model]:
                raise ValueError(f"{row['id']}: initial stream model identity differs from requested model")
            initial_outcome = initial.get("executionOutcome") or {}
            if initial.get("timedOut") is not True and (
                not isinstance(initial_outcome.get("isError"), bool) or initial_outcome["isError"]
            ):
                raise ValueError(f"{row['id']}: initial headless execution failed or lacks a valid result")
            if not valid_count(initial.get("tokensIn")) or not valid_count(initial.get("tokensOut")) or initial["tokensIn"] == 0:
                raise ValueError(f"{row['id']}: initial attempt generation evidence required")
            if not valid_number(initial.get("wallSeconds")):
                raise ValueError(f"{row['id']}: initial attempt wall time required")
            tokens_in += initial["tokensIn"]
            tokens_out += initial["tokensOut"]
            wall_seconds += initial["wallSeconds"]
            timed_out = timed_out or initial.get("timedOut") is True
        if row.get("error"):
            raise ValueError(f"{row['id']}: harness execution failed: {row['error']}")
        exit_code = row.get("exitCode")
        if not isinstance(exit_code, int) or isinstance(exit_code, bool):
            raise ValueError(f"{row['id']}: process exit code required")
        outcome = row.get("executionOutcome") or {}
        bounded_outcome = outcome.get("subtype") in ("error_max_turns", "error_max_duration")
        if bounded_outcome and outcome.get("isError") is not True:
            raise ValueError(f"{row['id']}: bounded outcome requires terminal error: {outcome['subtype']}")
        if bounded_outcome and row.get("resolved") is True:
            raise ValueError(f"{row['id']}: verifier success contradicts bounded outcome: {outcome['subtype']}")
        if exit_code != 0 and not timed_out and not bounded_outcome:
            raise ValueError(f"{row['id']}: fusion-code process failed with exit code {exit_code}")
        if initial and initial.get("exitCode") != 0 and initial.get("timedOut") is not True:
            raise ValueError(f"{row['id']}: initial fusion-code process failed with exit code {initial.get('exitCode')}")
        if list((row.get("modelUsage") or {}).keys()) != [model]:
            raise ValueError(f"{row['id']}: stream model identity differs from requested model")
        outcome = row.get("executionOutcome") or {}
        if not timed_out and not bounded_outcome and (not isinstance(outcome.get("isError"), bool) or outcome["isError"]):
            raise ValueError(f"{row['id']}: headless execution failed or lacks a valid result: {outcome.get('subtype', 'missing')}")
        if outcome.get("subtype") == "error_max_turns":
            failure = "turn-budget-exhausted"
        else:
            failure = "generation-timeout" if timed_out or outcome.get("subtype") == "error_max_duration" else "none"
        if failure == "none" and row.get("resolved") is not True:
            failure = row.get("verifyDetail") or "verifier-rejected"
        rows.append({
            "id": row["id"],
            "source": "harness-gain",
            "resolved": row["resolved"],
            "generation_failure": timed_out or outcome.get("subtype") == "error_max_duration",
            "tool_failures": metadata["tool_failures"],
            "retries": int(initial is not None) + int(row.get("silentRetries") or 0) + int(row.get("resumed") is True) + metadata["retries"],
            "attempts": 1 + int(initial is not None),
            "wall_seconds": wall_seconds,
            "tokens_in": tokens_in,
            "tokens_out": tokens_out,
            "failure_provenance": failure,
            "evaluator": "harness-gain-deterministic-verifier",
        })
    if {row["id"] for row in rows} != expected or len(rows) != len(expected):
        raise ValueError("harness-gain result does not cover its full selected subset")
    return rows


def collect_tb2(source_dir: Path, subset: dict, model: str, revision: str, started_at: str) -> list[dict]:
    sys.path.insert(0, str(REPO / "benchmarks/tb2"))
    from collect_results import collect_trial

    expected = selected_ids(subset, "tb2-a20")
    trials_by_task = {}
    for result_path in source_dir.glob("**/result.json"):
        try:
            raw = json.loads(result_path.read_text())
        except (OSError, json.JSONDecodeError):
            continue
        task_name = str(raw.get("task_name") or "").rsplit("/", 1)[-1]
        if task_name in expected:
            trials_by_task.setdefault(task_name, []).append(result_path.parent)
    rows = []
    for task_id in expected:
        candidates = trials_by_task.get(task_id, [])
        if len(candidates) != 1:
            raise ValueError(f"{task_id}: expected one trial result, found {len(candidates)}")
        result_path = candidates[0] / "result.json"
        raw = json.loads(result_path.read_text())
        agent_info = raw.get("agent_info") or {}
        declared_model = (agent_info.get("model_info") or {}).get("name")
        if declared_model is not None and declared_model != model:
            raise ValueError(f"{task_id}: TB2 model differs from requested model")
        try:
            trial_started = datetime.fromisoformat(str(raw.get("started_at")).replace("Z", "+00:00"))
            evaluation_started = datetime.fromisoformat(started_at.replace("Z", "+00:00"))
            if trial_started.tzinfo is None or evaluation_started.tzinfo is None:
                raise ValueError("timezone required")
            if trial_started < evaluation_started:
                raise ValueError(f"{task_id}: TB2 result predates this evaluation")
        except (TypeError, ValueError) as error:
            if str(error).endswith("predates this evaluation"):
                raise
            raise ValueError(f"{task_id}: valid timezone-aware evaluation timestamps required") from error
        row = collect_trial(candidates[0])
        if row is None:
            raise ValueError(f"{task_id}: missing independent trial result")
        if row["task"] != task_id or not isinstance(row["reward"], (int, float)) or row["reward"] not in (0.0, 1.0):
            raise ValueError(f"{task_id}: independent binary verifier reward required")
        stream_path = candidates[0] / "fusion-code-stream.jsonl"
        if not stream_path.is_file():
            stream_path = candidates[0] / "agent" / "fusion-code-stream.jsonl"
        execution = transcript_metadata(stream_path)
        outcome = stream_execution_outcome(stream_path)
        metadata = row["metadata"]
        exception = row["exception"] or ""
        timed_out = exception == "AgentTimeoutError" or metadata.get("timed_out") is True
        exit_code = metadata.get("process_exit_code")
        if not isinstance(exit_code, int) or isinstance(exit_code, bool):
            raise ValueError(f"{task_id}: process exit code required")
        bounded_outcome = outcome["subtype"] in ("error_max_turns", "error_max_duration", "error_tool_error_loop")
        if outcome["is_error"] and bounded_outcome and row["reward"] == 1.0:
            raise ValueError(f"{task_id}: headless execution failed: {outcome['subtype']}; verifier success contradicts bounded outcome")
        if exit_code != 0 and not timed_out and not bounded_outcome:
            raise ValueError(f"{task_id}: fusion-code process failed with exit code {exit_code}")
        if outcome["models"] != [model]:
            raise ValueError(f"{task_id}: stream model identity differs from requested model")
        if metadata.get("source_revision") != revision:
            raise ValueError(f"{task_id}: TB2 source revision mismatch")
        if not valid_number(row["wall_s"]):
            raise ValueError(f"{task_id}: valid wall time required")
        if not valid_count(row["tokens_in"]) or not valid_count(row["tokens_out"]) or row["tokens_in"] == 0:
            raise ValueError(f"{task_id}: missing generation evidence")
        if outcome["is_error"] and not timed_out and not bounded_outcome:
            raise ValueError(f"{task_id}: headless execution failed: {outcome['subtype']}")
        if outcome["subtype"] == "error_max_turns":
            provenance = "turn-budget-exhausted"
        elif outcome["subtype"] == "error_max_duration" or timed_out:
            provenance = "generation-timeout"
        elif outcome["subtype"] == "error_tool_error_loop":
            provenance = "tool-error-loop"
        else:
            provenance = exception or "none"
        if provenance == "none" and row["reward"] != 1.0:
            provenance = "verifier-rejected"
        rows.append({
            "id": task_id,
            "source": "tb2-a20",
            "resolved": row["reward"] == 1.0,
            "generation_failure": timed_out or outcome["subtype"] == "error_max_duration" or bool(exception and not timed_out),
            "tool_failures": execution["tool_failures"],
            "retries": execution["retries"] + int(metadata.get("retries") or 0),
            "attempts": 1,
            "wall_seconds": row["wall_s"],
            "tokens_in": row["tokens_in"],
            "tokens_out": row["tokens_out"],
            "failure_provenance": provenance,
            "evaluator": "harbor-verifier",
        })
    return rows


def compare_reports(candidate: dict, incumbent: dict, protected_families: list[str]) -> dict:
    if not isinstance(incumbent, dict) or incumbent.get("valid") is not True:
        raise ValueError("incumbent report is missing or invalid")
    for field in ("subset_digest", "model", "harness", "budgets", "permissions"):
        if candidate.get(field) != incumbent.get(field):
            raise ValueError(f"incumbent {field} differs from candidate")
    before = {row["id"]: row for row in incumbent["rows"]}
    after = {row["id"]: row for row in candidate["rows"]}
    if set(before) != set(after) or len(before) != len(after):
        raise ValueError("incumbent and candidate task ids differ")
    regressions = []
    discordant_pairs = 0
    for task_id in sorted(before):
        if before[task_id]["resolved"] is True and after[task_id]["resolved"] is not True:
            regressions.append(task_id)
            if before[task_id].get("failure_family") in protected_families or after[task_id].get("failure_family") in protected_families:
                regressions.append(f"{task_id}:protected-family")
        if before[task_id]["resolved"] is not after[task_id]["resolved"]:
            discordant_pairs += 1
    n = len(after)
    candidate_rate = candidate["resolved"] / n
    incumbent_rate = incumbent["resolved"] / n
    if discordant_pairs:
        proportion = discordant_pairs / n
        continuity = 1 / n if discordant_pairs < n else 0
        standard_error = math.sqrt(max(proportion * (1 - proportion) - continuity, 0) / n)
    else:
        standard_error = 0.0
    return {
        "candidate_resolved": candidate["resolved"],
        "incumbent_resolved": incumbent["resolved"],
        "delta": candidate["resolved"] - incumbent["resolved"],
        "delta_rate": candidate_rate - incumbent_rate,
        "paired_discordant_tasks": discordant_pairs,
        "approximate_95_percent_interval": [
            candidate_rate - incumbent_rate - 1.96 * standard_error,
            candidate_rate - incumbent_rate + 1.96 * standard_error,
        ],
        "regressions": regressions,
        "protected_failure_families": protected_families,
        "pass": candidate["resolved"] >= incumbent["resolved"] and not regressions,
    }


def aggregate(subset: dict, digest: str, args: argparse.Namespace, rows: list[dict], started_at: str) -> dict:
    return {
        "schema_version": 1,
        "subset_digest": digest,
        "model": args.model,
        "harness": args.harness,
        "commit": args.commit,
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "started_at": started_at,
        "budgets": BUDGETS,
        "permissions": PERMISSIONS,
        "task_count": len(rows),
        "total": len(rows),
        "resolved": sum(row["resolved"] is True for row in rows),
        "generation_failures": sum(row["generation_failure"] is True for row in rows),
        "tool_failures": sum(row["tool_failures"] for row in rows),
        "retries": sum(row["retries"] for row in rows),
        "wall_seconds": sum(row["wall_seconds"] for row in rows),
        "tokens_in": sum(row["tokens_in"] for row in rows),
        "tokens_out": sum(row["tokens_out"] for row in rows),
        "valid": True,
        "failures": [],
        "rows": rows,
    }


def validate_and_compare(report: dict, subset: dict, digest: str, args: argparse.Namespace, started_at: str | None) -> tuple[list[str], dict | None]:
    errors = validate_report(report, subset, digest, started_at, args.model, args.harness, args.commit)
    comparison = None
    if not errors and args.incumbent_report:
        incumbent = json.loads(args.incumbent_report.read_text())
        incumbent_errors = validate_report(incumbent, subset, digest, model=args.model, harness=args.harness, commit=args.incumbent)
        if incumbent_errors:
            raise ValueError("incumbent report is invalid: " + "; ".join(incumbent_errors))
        comparison = compare_reports(report, incumbent, args.protected_failure_family)
        if not comparison["pass"]:
            errors.extend(comparison["regressions"] or ["candidate resolved fewer tasks than incumbent"])
    return errors, comparison


def verify_source_identity(commit: str, stage: str) -> None:
    revision = subprocess.run(
        ["git", "rev-parse", "HEAD"], cwd=REPO, check=True,
        capture_output=True, text=True,
    ).stdout.strip()
    if revision != commit:
        raise ValueError(f"source revision mismatch {stage}: expected {commit}, got {revision}")
    status = subprocess.run(
        ["git", "status", "--porcelain=v1", "--untracked-files=no"],
        cwd=REPO, check=True, capture_output=True, text=True,
    ).stdout
    if status:
        logger.error("tracked source mutation %s:\n%s", stage, status)
        raise ValueError(f"tracked source files changed {stage}; run evidence is not reproducible")


def main() -> int:
    parser = argparse.ArgumentParser(description="Fail-closed quality-bar subset runner and evidence gate")
    parser.add_argument("--model", default=os.environ.get("BENCH_MODEL", ""))
    parser.add_argument("--harness", default="fusion-code")
    parser.add_argument("--commit", default="")
    parser.add_argument("--incumbent", default="")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--validate", type=Path)
    parser.add_argument("--collect-harness", type=Path)
    parser.add_argument("--collect-tb2", type=Path)
    parser.add_argument("--incumbent-report", type=Path)
    parser.add_argument("--protected-failure-family", action="append", default=[])
    parser.add_argument("--engine-url", default="", help="override inference base URL, no trailing /v1 (fusion-code appends /v1/... itself); e.g. dedicated baseline engine http://127.0.0.1:11445")
    parser.add_argument("--engine-log", default="", help="override the fusion-mlx server log the A20 watcher tails (dedicated-engine isolation)")
    args = parser.parse_args()
    output = args.output.resolve()
    try:
        subset, digest = load_subset()
        if not args.model or args.harness != "fusion-code" or not args.commit:
            raise ValueError("--model, --harness fusion-code and --commit are required")
        if args.incumbent_report and not args.incumbent:
            raise ValueError("--incumbent commit is required with --incumbent-report")
        run_state_path = output / "run-state.json"
        run_state = json.loads(run_state_path.read_text()) if run_state_path.exists() else None
        started_at = run_state["started_at"] if run_state else None
        if args.validate:
            report = json.loads(args.validate.read_text())
            errors, comparison = validate_and_compare(report, subset, digest, args, started_at)
            if comparison:
                output.mkdir(parents=True, exist_ok=True)
                (output / "comparison.json").write_text(json.dumps(comparison, indent=4) + "\n")
            write_gate_result(output, args, digest, errors, report)
            return 1 if errors else 0
        if args.collect_harness or args.collect_tb2:
            if not run_state:
                raise ValueError("isolated run-state.json required for result collection")
            if run_state["model"] != args.model or run_state["subset_digest"] != digest or run_state["commit"] != args.commit:
                raise ValueError("result collection identity differs from the isolated run")
            rows = []
            if args.collect_harness:
                rows.extend(collect_harness(args.collect_harness.resolve(), subset, args.model, started_at))
            if args.collect_tb2:
                rows.extend(collect_tb2(args.collect_tb2.resolve(), subset, args.model, subset["sources"]["tb2-a20"]["revision"], started_at))
            report = aggregate(subset, digest, args, rows, started_at)
            errors, comparison = validate_and_compare(report, subset, digest, args, started_at)
            if comparison:
                (output / "comparison.json").write_text(json.dumps(comparison, indent=4) + "\n")
            write_gate_result(output, args, digest, errors, report)
            return 1 if errors else 0
        output.mkdir(parents=True, exist_ok=True)
        if any(output.iterdir()):
            raise ValueError("execution requires a new empty output directory")
        started_at = datetime.now(timezone.utc).isoformat()
        commands = []
        for source in reversed(list(subset["sources"])):
            cmd, extra = command_for(subset, source, output / source, args.model, args.engine_url, args.engine_log)
            commands.append({"source": source, "command": cmd, "environment": extra})
        tb2_command = next(command for command in commands if command["source"] == "tb2-a20")
        tb2_command["verifier_startup_sha256"] = prepare_verifier_environment(
            output / "tb2-a20", tb2_command["environment"]
        )
        (output / "commands.json").write_text(json.dumps(commands, indent=4) + "\n")
        (output / "evidence-contract.json").write_text(json.dumps({
            "schema_version": 1, "subset_digest": digest, "model": args.model,
            "harness": args.harness, "commit": args.commit, "budgets": BUDGETS,
            "permissions": PERMISSIONS, "required_fields": list(REQUIRED_EVALUATOR_FIELDS),
            "required_row_fields": list(REQUIRED_ROW_FIELDS),
        }, indent=4) + "\n")
        if args.dry_run:
            logger.info("dry-run only; no quality verdict produced")
            return 0
        run_state_path.write_text(json.dumps({"started_at": started_at, "model": args.model, "subset_digest": digest, "commit": args.commit}, indent=4) + "\n")
        for command in commands:
            verify_source_identity(args.commit, f"before {command['source']}")
            env = os.environ.copy()
            env.update(command["environment"])
            logger.info("running %s", command["source"])
            result = subprocess.run(command["command"], cwd=REPO, env=env)
            if result.returncode:
                raise RuntimeError(f"{command['source']} failed with exit code {result.returncode}")
            verify_source_identity(args.commit, f"after {command['source']}")
        verify_source_identity(args.commit, "before result collection")
        rows = collect_tb2(output / "tb2-a20", subset, args.model, subset["sources"]["tb2-a20"]["revision"], started_at)
        rows.extend(collect_harness(output / "harness-gain", subset, args.model, started_at))
        report = aggregate(subset, digest, args, rows, started_at)
        errors, comparison = validate_and_compare(report, subset, digest, args, started_at)
        if comparison:
            (output / "comparison.json").write_text(json.dumps(comparison, indent=4) + "\n")
        write_gate_result(output, args, digest, errors, report)
        return 1 if errors else 0
    except (OSError, ValueError, RuntimeError, KeyError, TypeError) as error:
        write_gate_result(output, args, locals().get("digest", "unresolved"), [str(error)])
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
