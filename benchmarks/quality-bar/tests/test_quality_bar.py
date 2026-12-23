import importlib.util
import json
import logging
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[3]
SPEC = importlib.util.spec_from_file_location(
    "quality_bar", ROOT / "benchmarks/quality-bar/run-quality-bar.py"
)
quality_bar = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(quality_bar)


class QualityBarTest(unittest.TestCase):
    def setUp(self):
        self.subset, self.digest = quality_bar.load_subset()
        self.temp = tempfile.TemporaryDirectory()
        self.output = Path(self.temp.name)

    def tearDown(self):
        self.temp.cleanup()

    def valid_rows(self):
        return [
            {
                "id": task["id"],
                "source": task["source"],
                "resolved": index % 2 == 0,
                "generation_failure": False,
                "tool_failures": index % 3,
                "retries": index % 2,
                "wall_seconds": index + 0.5,
                "tokens_in": index + 10,
                "tokens_out": index + 2,
                "failure_provenance": "none" if index % 2 == 0 else "verifier-rejected",
                "evaluator": "harbor-verifier" if task["source"] == "tb2-a20" else "harness-gain-deterministic-verifier",
            }
            for index, task in enumerate(self.subset["tasks"])
        ]

    def valid_report(self):
        rows = self.valid_rows()
        return {
            "schema_version": 1,
            "subset_digest": self.digest,
            "model": "test-model",
            "harness": "fusion-code",
            "commit": "abc123",
            "generated_at": "2026-12-19T00:00:00+00:00",
            "started_at": "2026-12-19T00:00:00+00:00",
            "budgets": dict(quality_bar.BUDGETS),
            "permissions": quality_bar.PERMISSIONS,
            "task_count": len(rows),
            "total": len(rows),
            "resolved": sum(row["resolved"] for row in rows),
            "generation_failures": 0,
            "tool_failures": sum(row["tool_failures"] for row in rows),
            "retries": sum(row["retries"] for row in rows),
            "wall_seconds": sum(row["wall_seconds"] for row in rows),
            "tokens_in": sum(row["tokens_in"] for row in rows),
            "tokens_out": sum(row["tokens_out"] for row in rows),
            "valid": True,
            "failures": [],
            "rows": rows,
        }

    def test_fixed_subset_has_at_least_thirty_unique_tasks(self):
        self.assertGreaterEqual(len(self.subset["tasks"]), 30)
        self.assertEqual(len({task["id"] for task in self.subset["tasks"]}), len(self.subset["tasks"]))
        self.assertEqual(len(self.digest), 64)

    def test_complete_independent_report_passes(self):
        self.assertEqual(quality_bar.validate_report(self.valid_report(), self.subset, self.digest), [])

    def test_gate_writes_standalone_candidate_report_for_comparison(self):
        args = quality_bar.argparse.Namespace(
            commit="abc123", incumbent="", model="test-model", harness="fusion-code",
        )
        report = self.valid_report()
        quality_bar.write_gate_result(self.output, args, self.digest, [], report)
        standalone = json.loads((self.output / "candidate-report.json").read_text())
        gate = json.loads((self.output / "gate-result.json").read_text())
        self.assertEqual(standalone, report)
        self.assertEqual(gate["candidate"], report)

    def test_empty_and_underpowered_reports_fail_closed(self):
        report = self.valid_report()
        report.update(rows=[], total=0, task_count=0, resolved=0, tool_failures=0, retries=0, wall_seconds=0, tokens_in=0, tokens_out=0)
        errors = quality_bar.validate_report(report, self.subset, self.digest)
        self.assertTrue(any("missing tasks" in error for error in errors))
        self.assertTrue(any("task count" in error for error in errors))

    def test_zero_generation_evidence_cannot_pass(self):
        report = self.valid_report()
        report["rows"][0]["tokens_in"] = 0
        errors = quality_bar.validate_report(report, self.subset, self.digest)
        self.assertTrue(any("zero input tokens" in error for error in errors))

    def test_source_digest_change_invalidates_report(self):
        errors = quality_bar.validate_report(self.valid_report(), self.subset, "0" * 64)
        self.assertIn("subset digest mismatch", errors)

    def test_missing_independent_evaluator_fails(self):
        report = self.valid_report()
        report["rows"][2].pop("evaluator")
        self.assertTrue(any("evaluator" in error for error in quality_bar.validate_report(report, self.subset, self.digest)))

    def test_non_boolean_resolution_fails(self):
        report = self.valid_report()
        report["rows"][0]["resolved"] = "patch_produced"
        self.assertTrue(any("resolved must be a boolean" in error for error in quality_bar.validate_report(report, self.subset, self.digest)))

    def test_dry_run_emits_pinned_commands_without_verdict(self):
        proc = subprocess.run(
            [
                "python3", "-I", str(ROOT / "benchmarks/quality-bar/run-quality-bar.py"),
                "--model", "test-model", "--commit", "abc123", "--output", str(self.output), "--dry-run",
            ],
            cwd=ROOT,
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        commands = json.loads((self.output / "commands.json").read_text())
        self.assertEqual(len(commands), 2)
        self.assertIn("T01,T02", commands[1]["command"][6])
        self.assertEqual(commands[0]["environment"]["A20_STRICT"], "1")
        self.assertEqual(commands[0]["environment"]["MODEL"], "test-model")
        self.assertEqual(commands[0]["environment"]["FUSION_CODE_TB2_MAX_DURATION_S"], "869")
        self.assertEqual(commands[1]["environment"]["BENCH_MAX_DURATION_S"], "899")
        self.assertEqual(commands[0]["environment"]["REPO"], str(ROOT))
        self.assertEqual(commands[0]["environment"]["A20_OUTPUT"], str((self.output / "tb2-a20").resolve()))
        self.assertEqual(commands[0]["environment"]["TB2_MIRROR_ROOT"], str((self.output / "tb2-a20" / "mirror").resolve()))
        self.assertEqual(commands[0]["environment"]["TB2_SHELL_DIR"], str((self.output / "tb2-a20" / "shell").resolve()))
        self.assertEqual(commands[1]["environment"]["BENCH_MODEL"], "test-model")
        self.assertEqual(commands[1]["environment"]["FUSION_MLX_BASE_URL"], "http://127.0.0.1:11432/v1")
        self.assertIn("--output-format", commands[1]["command"])
        self.assertIn("stream-json", commands[1]["command"])
        self.assertIn("--verbose", commands[1]["command"])
        self.assertFalse((self.output / "gate-result.json").exists())

    def test_tb2_collector_accepts_harbor_task_named_trial_directory(self):
        trial = self.output / "job" / "task__qs67EkA"
        self.tb2_result(trial)
        raw_path = trial / "result.json"
        raw = json.loads(raw_path.read_text())
        raw["task_name"] = "terminal-bench/code-from-image"
        raw["trial_name"] = "task__qs67EkA"
        raw["agent_info"] = {"name": "fusion-code-external", "model_info": None}
        raw["agent_result"]["metadata"]["process_exit_code"] = 1
        raw["verifier_result"]["rewards"]["reward"] = 0.0
        raw_path.write_text(json.dumps(raw))
        stream_path = trial / "fusion-code-stream.jsonl"
        agent_dir = trial / "agent"
        agent_dir.mkdir()
        stream_path.rename(agent_dir / "fusion-code-stream.jsonl")
        stream_path = agent_dir / "fusion-code-stream.jsonl"
        result = json.loads(stream_path.read_text().splitlines()[-1])
        result.update(subtype="error_max_turns", is_error=True)
        stream_path.write_text(stream_path.read_text() + json.dumps(result) + "\n")
        with self.assertRaisesRegex(ValueError, "count-dataset-tokens: expected one trial result, found 0"):
            quality_bar.collect_tb2(
                self.output, self.subset, "test-model",
                self.subset["sources"]["tb2-a20"]["revision"], "2026-12-19T00:00:00+00:00"
            )

    def test_tb2_collector_rejects_duplicate_harbor_task_named_trials(self):
        for name in ("task__qs67EkA", "task__second"):
            self.tb2_result(self.output / "job" / name)
        with self.assertRaisesRegex(ValueError, "expected one trial result, found 2"):
            quality_bar.collect_tb2(
                self.output, self.subset, "test-model",
                self.subset["sources"]["tb2-a20"]["revision"], "2026-12-19T00:00:00+00:00"
            )

    def test_tb2_collector_requires_process_exit_evidence(self):
        for task_id in quality_bar.selected_ids(self.subset, "tb2-a20"):
            trial = self.output / "job" / f"{task_id}__trial"
            self.tb2_result(trial, task_id)
            result_path = trial / "result.json"
            result = json.loads(result_path.read_text())
            result["agent_result"]["metadata"].pop("process_exit_code")
            result_path.write_text(json.dumps(result))
        with self.assertRaisesRegex(ValueError, "process exit code required"):
            quality_bar.collect_tb2(
                self.output, self.subset, "test-model",
                self.subset["sources"]["tb2-a20"]["revision"], "2026-12-19T00:00:00+00:00"
            )

    def test_harness_requires_timeout_provenance(self):
        report = {"model": "test-model", "harness": "fusion-code", "rows": [{
            "id": "T01", "resolved": False, "timedOut": False, "tokensIn": 0, "tokensOut": 0,
        }]}
        (self.output / "summary.json").write_text(json.dumps(report))
        (self.output / "T01.transcript.jsonl").write_text("{}\n")
        with self.assertRaisesRegex(ValueError, "missing generation evidence"):
            quality_bar.collect_harness(self.output, self.subset, "test-model")

    def tb2_result(self, trial: Path, task_id: str = "code-from-image"):
        trial.mkdir(parents=True)
        (trial / "result.json").write_text(json.dumps({
            "task_name": task_id, "trial_name": f"{task_id}__trial",
            "started_at": "2026-12-19T01:00:00+00:00", "finished_at": "2026-12-19T01:01:00+00:00",
            "agent_info": {"model_info": {"name": "test-model"}},
            "agent_result": {"n_input_tokens": 100, "n_output_tokens": 20, "metadata": {
                "source_revision": self.subset["sources"]["tb2-a20"]["revision"], "process_exit_code": 0,
            }},
            "verifier_result": {"rewards": {"reward": 1.0}},
        }))
        (trial / "fusion-code-stream.jsonl").write_text(json.dumps({
            "message": {"content": [{"type": "tool_use", "id": "call-1"}, {"type": "tool_result", "is_error": True}]},
        }) + "\n" + json.dumps({
            "type": "result", "subtype": "success", "is_error": False,
            "num_turns": 2, "usage": {"input_tokens": 100, "output_tokens": 20},
            "modelUsage": {"test-model": {"inputTokens": 100}},
        }) + "\n")

    def test_tb2_collector_rejects_result_model_identity_mismatch(self):
        for task_id in quality_bar.selected_ids(self.subset, "tb2-a20"):
            self.tb2_result(self.output / "job" / f"{task_id}__trial", task_id)
        for trial in (self.output / "job").iterdir():
            stream = trial / "fusion-code-stream.jsonl"
            stream.write_text(stream.read_text().replace('"test-model"', '"other-model"'))
        with self.assertRaisesRegex(ValueError, "stream model identity"):
            quality_bar.collect_tb2(
                self.output, self.subset, "test-model",
                self.subset["sources"]["tb2-a20"]["revision"], "2026-12-19T00:00:00+00:00"
            )

    def test_tb2_collector_reads_independent_verifier_and_model_identity(self):
        for task_id in quality_bar.selected_ids(self.subset, "tb2-a20"):
            self.tb2_result(self.output / "job" / f"{task_id}__trial", task_id)
        rows = quality_bar.collect_tb2(self.output, self.subset, "test-model", self.subset["sources"]["tb2-a20"]["revision"], "2026-12-19T00:00:00+00:00")
        self.assertEqual(len(rows), 20)
        row = next(row for row in rows if row["id"] == "code-from-image")
        self.assertTrue(row["resolved"])
        self.assertEqual(row["tool_failures"], 1)
        self.assertEqual(row["evaluator"], "harbor-verifier")

    def test_harness_rejects_nonzero_process_exit_with_verifier_success(self):
        rows = [{
            "id": task_id, "resolved": True, "exitCode": 1, "timedOut": False,
            "modelUsage": {"test-model": {"inputTokens": 24}},
                "executionOutcome": {"isError": False, "subtype": "success"}, "wallSeconds": 8.5, "tokensIn": 24, "tokensOut": 9,
        } for task_id in quality_bar.selected_ids(self.subset, "harness-gain")]
        (self.output / "summary.json").write_text(json.dumps({
            "model": "test-model", "harness": "fusion-code", "rows": rows,
        }))
        for task_id in quality_bar.selected_ids(self.subset, "harness-gain"):
            (self.output / f"{task_id}.transcript.jsonl").write_text("{}\n")
        with self.assertRaisesRegex(ValueError, "process failed with exit code 1"):
            quality_bar.collect_harness(self.output, self.subset, "test-model")

    def test_harness_sums_branch_retry_cost_and_preserves_failure_provenance(self):
        rows = []
        for task_id in quality_bar.selected_ids(self.subset, "harness-gain"):
            (self.output / f"{task_id}.transcript.jsonl").write_text("{}\n")
            rows.append({
                "id": task_id, "resolved": True, "exitCode": 0, "timedOut": False,
                "branchRetried": task_id == "T01", "silentRetries": 0,
                "resumed": False, "modelUsage": {"test-model": {"inputTokens": 24}},
                "executionOutcome": {"isError": False, "subtype": "success"}, "wallSeconds": 8.5, "tokensIn": 24, "tokensOut": 9,
                "initialAttempt": {
                    "modelUsage": {"test-model": {"inputTokens": 100}}, "wallSeconds": 20.5, "tokensIn": 100, "tokensOut": 30,
                    "timedOut": True, "exitCode": -9,
                },
            })
        (self.output / "T01.branch-retry.transcript.jsonl").write_text("{}\n")
        (self.output / "summary.json").write_text(json.dumps({
            "model": "test-model", "harness": "fusion-code", "rows": rows,
        }))
        collected = quality_bar.collect_harness(self.output, self.subset, "test-model")
        first = collected[0]
        self.assertEqual(first["wall_seconds"], 29.0)
        self.assertEqual(first["tokens_in"], 124)
        self.assertEqual(first["tokens_out"], 39)
        self.assertTrue(first["generation_failure"])
        self.assertEqual(first["failure_provenance"], "generation-timeout")

    def test_harness_sums_engine_retry_cost_and_attempts(self):
        rows = []
        for task_id in quality_bar.selected_ids(self.subset, "harness-gain"):
            (self.output / f"{task_id}.transcript.jsonl").write_text("{}\n")
            rows.append({
                "id": task_id, "resolved": True, "exitCode": 0, "timedOut": False,
                "silentRetries": 0, "resumed": False,
                "modelUsage": {"test-model": {"inputTokens": 24}},
                "executionOutcome": {"isError": False, "subtype": "success"}, "wallSeconds": 8.5, "tokensIn": 24, "tokensOut": 9,
                "initialAttempt": {
                    "modelUsage": {"test-model": {"inputTokens": 100}}, "wallSeconds": 20.5, "tokensIn": 100, "tokensOut": 30,
                    "timedOut": True, "exitCode": 1,
                } if task_id == "T01" else None,
            })
        (self.output / "summary.json").write_text(json.dumps({
            "model": "test-model", "harness": "fusion-code", "rows": rows,
        }))
        collected = quality_bar.collect_harness(self.output, self.subset, "test-model")
        self.assertEqual(collected[0]["wall_seconds"], 29.0)
        self.assertEqual(collected[0]["tokens_in"], 124)
        self.assertEqual(collected[0]["attempts"], 2)
        self.assertEqual(collected[0]["retries"], 1)

    def test_harness_rejects_stale_summary(self):
        rows = [{
            "id": task_id, "resolved": True, "exitCode": 0, "timedOut": False,
            "modelUsage": {"test-model": {"inputTokens": 24}},
                "executionOutcome": {"isError": False, "subtype": "success"}, "wallSeconds": 8.5, "tokensIn": 24, "tokensOut": 9,
        } for task_id in quality_bar.selected_ids(self.subset, "harness-gain")]
        (self.output / "summary.json").write_text(json.dumps({
            "model": "test-model", "harness": "fusion-code",
            "date": "2026-12-19T00:00:00+00:00", "rows": rows,
        }))
        with self.assertRaisesRegex(ValueError, "predates this evaluation"):
            quality_bar.collect_harness(
                self.output, self.subset, "test-model", "2026-12-19T01:00:00+00:00"
            )

    def test_harness_counts_stream_api_retries(self):
        path = self.output / "stream.jsonl"
        path.write_text(json.dumps({"type": "system", "subtype": "api_retry"}) + "\n")
        self.assertEqual(quality_bar.transcript_metadata(path)["retries"], 1)

    def test_tb2_collector_accepts_bounded_turn_budget_verifier_rejection(self):
        for task_id in quality_bar.selected_ids(self.subset, "tb2-a20"):
            trial = self.output / "job" / f"{task_id}__trial"
            self.tb2_result(trial, task_id)
            if task_id == "code-from-image":
                result_path = trial / "result.json"
                result = json.loads(result_path.read_text())
                result["verifier_result"]["rewards"]["reward"] = 0.0
                result["agent_result"]["metadata"]["process_exit_code"] = 1
                result_path.write_text(json.dumps(result))
                (trial / "fusion-code-stream.jsonl").write_text(json.dumps({
                    "type": "result", "subtype": "error_max_turns", "is_error": True,
                    "modelUsage": {"test-model": {"inputTokens": 100}},
                    "num_turns": 13, "usage": {"input_tokens": 77450, "output_tokens": 402},
                }) + "\n")
        rows = quality_bar.collect_tb2(
            self.output, self.subset, "test-model",
            self.subset["sources"]["tb2-a20"]["revision"], "2026-12-19T00:00:00+00:00"
        )
        row = next(row for row in rows if row["id"] == "code-from-image")
        self.assertFalse(row["resolved"])
        self.assertFalse(row["generation_failure"])
        self.assertEqual(row["failure_provenance"], "turn-budget-exhausted")

    def test_tb2_collector_accepts_bounded_duration_verifier_rejection(self):
        for task_id in quality_bar.selected_ids(self.subset, "tb2-a20"):
            trial = self.output / "job" / f"{task_id}__trial"
            self.tb2_result(trial, task_id)
            if task_id == "code-from-image":
                result_path = trial / "result.json"
                result = json.loads(result_path.read_text())
                result["verifier_result"]["rewards"]["reward"] = 0.0
                result["agent_result"]["metadata"]["process_exit_code"] = 1
                result_path.write_text(json.dumps(result))
                (trial / "fusion-code-stream.jsonl").write_text(json.dumps({
                    "type": "result", "subtype": "error_max_duration", "is_error": True,
                    "modelUsage": {"test-model": {"inputTokens": 100}},
                    "num_turns": 8, "usage": {"input_tokens": 35802, "output_tokens": 302},
                }) + "\n")
        rows = quality_bar.collect_tb2(
            self.output, self.subset, "test-model",
            self.subset["sources"]["tb2-a20"]["revision"], "2026-12-19T00:00:00+00:00"
        )
        row = next(row for row in rows if row["id"] == "code-from-image")
        self.assertFalse(row["resolved"])
        self.assertTrue(row["generation_failure"])
        self.assertEqual(row["failure_provenance"], "generation-timeout")

    def test_tb2_collector_rejects_non_json_lines_after_terminal_result(self):
        for task_id in quality_bar.selected_ids(self.subset, "tb2-a20"):
            trial = self.output / "job" / f"{task_id}__trial"
            self.tb2_result(trial, task_id)
            if task_id == "code-from-image":
                stream = trial / "fusion-code-stream.jsonl"
                stream.write_text(stream.read_text() + "\nSessionEnd hook failed: node: command not found\n")
        with self.assertRaisesRegex(ValueError, "malformed JSONL line 3"):
            quality_bar.collect_tb2(
                self.output, self.subset, "test-model",
                self.subset["sources"]["tb2-a20"]["revision"], "2026-12-19T00:00:00+00:00"
            )

    def test_transcript_metadata_rejects_malformed_jsonl(self):
        path = self.output / "stream.jsonl"
        path.write_text('{}\nnot-json\n')
        with self.assertRaisesRegex(ValueError, "malformed JSONL line 2"):
            quality_bar.transcript_metadata(path)

    def test_tb2_collector_rejects_max_turn_error_with_verifier_success(self):
        for task_id in quality_bar.selected_ids(self.subset, "tb2-a20"):
            trial = self.output / "job" / f"{task_id}__trial"
            self.tb2_result(trial, task_id)
            if task_id == "code-from-image":
                (trial / "fusion-code-stream.jsonl").write_text(json.dumps({
                    "type": "result", "subtype": "error_max_turns", "is_error": True,
                    "modelUsage": {"test-model": {"inputTokens": 100}},
                    "num_turns": 12, "usage": {"input_tokens": 100, "output_tokens": 20},
                }) + "\n")
        with self.assertRaisesRegex(ValueError, "headless execution failed: error_max_turns"):
            quality_bar.collect_tb2(
                self.output, self.subset, "test-model",
                self.subset["sources"]["tb2-a20"]["revision"], "2026-12-19T00:00:00+00:00"
            )

    def test_tb2_collector_rejects_verifier_timeout_without_fabricating_reward(self):
        for task_id in quality_bar.selected_ids(self.subset, "tb2-a20"):
            trial = self.output / "job" / f"{task_id}__trial"
            self.tb2_result(trial, task_id)
            if task_id == "code-from-image":
                result_path = trial / "result.json"
                result = json.loads(result_path.read_text())
                result["verifier_result"] = None
                result["exception_info"] = {"exception_type": "VerifierTimeoutError"}
                result_path.write_text(json.dumps(result))
        with self.assertRaisesRegex(ValueError, "independent binary verifier reward required"):
            quality_bar.collect_tb2(
                self.output, self.subset, "test-model",
                self.subset["sources"]["tb2-a20"]["revision"], "2026-12-19T00:00:00+00:00"
            )

    def test_tb2_collector_rejects_killed_stream_without_generation_evidence(self):
        for task_id in quality_bar.selected_ids(self.subset, "tb2-a20"):
            trial = self.output / "job" / f"{task_id}__trial"
            self.tb2_result(trial, task_id)
            if task_id == "code-from-image":
                result_path = trial / "result.json"
                result = json.loads(result_path.read_text())
                result["agent_result"]["n_input_tokens"] = None
                result["agent_result"]["n_output_tokens"] = None
                result["agent_result"]["metadata"].update({"timed_out": True, "process_exit_code": -9})
                result_path.write_text(json.dumps(result))
                (trial / "fusion-code-stream.jsonl").write_text(json.dumps({
                    "type": "assistant", "message": {"usage": {"input_tokens": 3962, "output_tokens": 0}}
                }) + "\n")
        with self.assertRaisesRegex(ValueError, "headless result event required"):
            quality_bar.collect_tb2(
                self.output, self.subset, "test-model",
                self.subset["sources"]["tb2-a20"]["revision"], "2026-12-19T00:00:00+00:00"
            )

    def test_harness_accepts_bounded_turn_budget_verifier_rejection(self):
        rows = [{
            "id": task_id, "resolved": False, "exitCode": 1, "timedOut": False,
            "modelUsage": {"test-model": {"inputTokens": 24}},
            "executionOutcome": {"isError": True, "subtype": "error_max_turns"},
            "wallSeconds": 8.5, "tokensIn": 24, "tokensOut": 9,
        } for task_id in quality_bar.selected_ids(self.subset, "harness-gain")]
        (self.output / "summary.json").write_text(json.dumps({
            "model": "test-model", "harness": "fusion-code", "rows": rows,
        }))
        for task_id in quality_bar.selected_ids(self.subset, "harness-gain"):
            (self.output / f"{task_id}.transcript.jsonl").write_text("{}\n")
        collected = quality_bar.collect_harness(self.output, self.subset, "test-model")
        self.assertTrue(all(row["failure_provenance"] == "turn-budget-exhausted" for row in collected))
        self.assertTrue(all(row["generation_failure"] is False for row in collected))

    def test_harness_rejects_bounded_success_without_terminal_error(self):
        rows = [{
            "id": task_id, "resolved": True, "exitCode": 1, "timedOut": False,
            "modelUsage": {"test-model": {"inputTokens": 24}},
            "executionOutcome": {"isError": False, "subtype": "error_max_turns"},
            "wallSeconds": 8.5, "tokensIn": 24, "tokensOut": 9,
        } for task_id in quality_bar.selected_ids(self.subset, "harness-gain")]
        (self.output / "summary.json").write_text(json.dumps({
            "model": "test-model", "harness": "fusion-code", "rows": rows,
        }))
        for task_id in quality_bar.selected_ids(self.subset, "harness-gain"):
            (self.output / f"{task_id}.transcript.jsonl").write_text("{}\n")
        with self.assertRaisesRegex(ValueError, "bounded outcome requires terminal error"):
            quality_bar.collect_harness(self.output, self.subset, "test-model")

    def test_harness_rejects_bounded_execution_with_verifier_success(self):
        rows = [{
            "id": task_id, "resolved": True, "exitCode": 1, "timedOut": False,
            "modelUsage": {"test-model": {"inputTokens": 24}},
            "executionOutcome": {"isError": True, "subtype": "error_max_turns"},
            "wallSeconds": 8.5, "tokensIn": 24, "tokensOut": 9,
        } for task_id in quality_bar.selected_ids(self.subset, "harness-gain")]
        (self.output / "summary.json").write_text(json.dumps({
            "model": "test-model", "harness": "fusion-code", "rows": rows,
        }))
        for task_id in quality_bar.selected_ids(self.subset, "harness-gain"):
            (self.output / f"{task_id}.transcript.jsonl").write_text("{}\n")
        with self.assertRaisesRegex(ValueError, "verifier success contradicts bounded outcome"):
            quality_bar.collect_harness(self.output, self.subset, "test-model")

    def test_harness_rejects_other_execution_error_with_verifier_rejection(self):
        rows = [{
            "id": task_id, "resolved": False, "exitCode": 1, "timedOut": False,
            "modelUsage": {"test-model": {"inputTokens": 24}},
            "executionOutcome": {"isError": True, "subtype": "error_during_execution"},
            "wallSeconds": 8.5, "tokensIn": 24, "tokensOut": 9,
        } for task_id in quality_bar.selected_ids(self.subset, "harness-gain")]
        (self.output / "summary.json").write_text(json.dumps({
            "model": "test-model", "harness": "fusion-code", "rows": rows,
        }))
        for task_id in quality_bar.selected_ids(self.subset, "harness-gain"):
            (self.output / f"{task_id}.transcript.jsonl").write_text("{}\n")
        with self.assertRaisesRegex(ValueError, "process failed with exit code 1"):
            quality_bar.collect_harness(self.output, self.subset, "test-model")

    def test_tb2_collector_rejects_stale_result(self):
        self.tb2_result(self.output / "job" / "code-from-image__trial")
        with self.assertRaisesRegex(ValueError, "predates this evaluation"):
            quality_bar.collect_tb2(self.output, self.subset, "test-model", self.subset["sources"]["tb2-a20"]["revision"], "2026-12-19T02:00:00+00:00")

    def test_tb2_collector_rejects_duplicate_trials(self):
        self.tb2_result(self.output / "job" / "code-from-image__trial")
        self.tb2_result(self.output / "old-job" / "code-from-image__other")
        with self.assertRaisesRegex(ValueError, "expected one trial result, found 2"):
            quality_bar.collect_tb2(self.output, self.subset, "test-model", self.subset["sources"]["tb2-a20"]["revision"], "2026-12-19T00:00:00+00:00")

    def test_harness_evidence_sums_initial_and_branch_retry_attempts(self):
        rows = []
        for task_id in quality_bar.selected_ids(self.subset, "harness-gain"):
            (self.output / f"{task_id}.transcript.jsonl").write_text(
                json.dumps({"message": {"content": [{"type": "tool_result", "is_error": True}]}}) + "\n"
            )
            rows.append({
                "id": task_id, "resolved": True, "exitCode": 0, "timedOut": False,
                "branchRetried": task_id == "T01", "silentRetries": 2 if task_id == "T01" else 0,
                "resumed": False, "modelUsage": {"test-model": {"inputTokens": 24}},
                "executionOutcome": {"isError": False, "subtype": "success"}, "wallSeconds": 8.5, "tokensIn": 24, "tokensOut": 9,
                "initialAttempt": {
                    "modelUsage": {"test-model": {"inputTokens": 30}},
                    "executionOutcome": {"isError": False, "subtype": "success"},
                    "wallSeconds": 10.0, "tokensIn": 30, "tokensOut": 10,
                    "timedOut": False, "exitCode": 0,
                } if task_id == "T01" else None,
            })
        (self.output / "T01.branch-retry.transcript.jsonl").write_text(
            json.dumps({"message": {"content": [{"type": "tool_result", "is_error": True} for _ in range(2)]}}) + "\n"
        )
        summary = {"model": "test-model", "harness": "fusion-code", "rows": rows}
        (self.output / "summary.json").write_text(json.dumps(summary))
        collected = quality_bar.collect_harness(self.output, self.subset, "test-model")
        self.assertEqual(collected[0]["tool_failures"], 3)
        self.assertEqual(collected[0]["retries"], 3)
        self.assertEqual(collected[0]["attempts"], 2)

    def test_comparison_only_blocks_new_protected_family_regressions(self):
        incumbent = self.valid_report()
        candidate = self.valid_report()
        for report in (incumbent, candidate):
            report["budgets"] = {"max_turns": 12}
            report["permissions"] = "dangerously-skip-permissions"
            report["rows"][1]["failure_family"] = "protected-family"
        comparison = quality_bar.compare_reports(candidate, incumbent, ["protected-family"])
        self.assertTrue(comparison["pass"])
        candidate["rows"][0]["failure_family"] = "protected-family"
        candidate["rows"][0]["resolved"] = False
        candidate["resolved"] -= 1
        comparison = quality_bar.compare_reports(candidate, incumbent, ["protected-family"])
        self.assertFalse(comparison["pass"])
        self.assertEqual(comparison["regressions"], ["T01", "T01:protected-family"])

    def test_comparison_rejects_budget_mismatch(self):
        incumbent = self.valid_report()
        incumbent["budgets"] = {"max_turns": 12}
        candidate = self.valid_report()
        candidate["budgets"] = {"max_turns": 20}
        with self.assertRaisesRegex(ValueError, "budgets differs"):
            quality_bar.compare_reports(candidate, incumbent, [])

    def test_comparison_uses_paired_interval(self):
        incumbent = self.valid_report()
        candidate = self.valid_report()
        comparison = quality_bar.compare_reports(candidate, incumbent, [])
        self.assertEqual(comparison["approximate_95_percent_interval"], [0.0, 0.0])

    def test_tb2_collector_rejects_process_failure_with_success_claim(self):
        for task_id in quality_bar.selected_ids(self.subset, "tb2-a20"):
            trial = self.output / "job" / f"{task_id}__trial"
            self.tb2_result(trial, task_id)
            if task_id == "code-from-image":
                raw = json.loads((trial / "result.json").read_text())
                raw["agent_result"]["metadata"]["process_exit_code"] = 1
                (trial / "result.json").write_text(json.dumps(raw))
        with self.assertRaisesRegex(ValueError, "process failed with exit code 1"):
            quality_bar.collect_tb2(self.output, self.subset, "test-model", self.subset["sources"]["tb2-a20"]["revision"], "2026-12-19T00:00:00+00:00")

    def test_report_rejects_inconsistent_start_time_and_missing_provenance(self):
        report = self.valid_report()
        report["started_at"] = "2026-12-20T00:00:00+00:00"
        report["rows"][0].pop("failure_provenance")
        errors = quality_bar.validate_report(report, self.subset, self.digest)
        self.assertTrue(any("started_at" in error for error in errors))
        self.assertTrue(any("missing failure_provenance" in error for error in errors))

    def test_report_rejects_empty_commit_and_non_string_provenance(self):
        report = self.valid_report()
        report["commit"] = " "
        report["rows"][0]["failure_provenance"] = {"claim": "success"}
        errors = quality_bar.validate_report(report, self.subset, self.digest)
        self.assertTrue(any("missing evidence identity: commit" in error for error in errors))
        self.assertTrue(any("failure_provenance" in error for error in errors))

    def test_report_rejects_unknown_evaluator(self):
        report = self.valid_report()
        report["rows"][0]["evaluator"] = "agent-transcript"
        errors = quality_bar.validate_report(report, self.subset, self.digest)
        self.assertTrue(any("independent evaluator" in error for error in errors))

    def test_collector_rejects_missing_run_state_and_writes_no_report(self):
        harness = self.output / "harness"
        harness.mkdir()
        proc = subprocess.run([
            "python3", "-I", str(ROOT / "benchmarks/quality-bar/run-quality-bar.py"),
            "--model", "test-model", "--commit", "abc123", "--output", str(self.output),
            "--collect-harness", str(harness),
        ], cwd=ROOT, capture_output=True, text=True)
        self.assertNotEqual(proc.returncode, 0)
        gate = json.loads((self.output / "gate-result.json").read_text())
        self.assertFalse(gate["pass"])
        self.assertIsNone(gate["candidate"])
        self.assertIn("isolated run-state.json required", gate["failures"][0])

    def test_collector_rejects_missing_evidence_and_writes_no_valid_report(self):
        (self.output / "run-state.json").write_text(json.dumps({
            "started_at": "2026-12-19T00:00:00+00:00", "model": "test-model",
            "subset_digest": self.digest, "commit": "abc123",
        }))
        harness = self.output / "harness"
        harness.mkdir()
        (harness / "summary.json").write_text(json.dumps({"model": "test-model", "harness": "fusion-code", "rows": []}))
        proc = subprocess.run([
            "python3", "-I", str(ROOT / "benchmarks/quality-bar/run-quality-bar.py"),
            "--model", "test-model", "--commit", "abc123", "--output", str(self.output),
            "--collect-harness", str(harness),
        ], cwd=ROOT, capture_output=True, text=True)
        self.assertNotEqual(proc.returncode, 0)
        gate = json.loads((self.output / "gate-result.json").read_text())
        self.assertFalse(gate["pass"])
        self.assertIsNone(gate["candidate"])

    def test_report_rejects_mismatched_evaluation_identity(self):
        report = self.valid_report()
        report["model"] = "different-model"
        errors = quality_bar.validate_report(report, self.subset, self.digest, model="test-model", harness="fusion-code", commit="abc123")
        self.assertTrue(any("model differs" in error for error in errors))

    def test_dry_run_rejects_nonempty_output(self):
        (self.output / "existing.json").write_text("{}")
        proc = subprocess.run([
            "python3", "-I", str(ROOT / "benchmarks/quality-bar/run-quality-bar.py"),
            "--model", "test-model", "--commit", "abc123", "--output", str(self.output), "--dry-run",
        ], cwd=ROOT, capture_output=True, text=True)
        self.assertNotEqual(proc.returncode, 0)
        gate = json.loads((self.output / "gate-result.json").read_text())
        self.assertFalse(gate["pass"])
        self.assertIn("new empty output directory", gate["failures"][0])

    def test_source_identity_rejects_concurrent_tracked_mutations(self):
        def run(command, **kwargs):
            output = "abc123\n" if command[1] == "rev-parse" else " M benchmarks/harness-gain/run.ts\n"
            return subprocess.CompletedProcess(command, 0, stdout=output, stderr="")

        with mock.patch.object(quality_bar.subprocess, "run", side_effect=run):
            with self.assertRaisesRegex(ValueError, "tracked source files changed"):
                quality_bar.verify_source_identity("abc123", "before harness-gain")

    def test_source_identity_rejects_revision_drift(self):
        def run(command, **kwargs):
            output = "different\n" if command[1] == "rev-parse" else ""
            return subprocess.CompletedProcess(command, 0, stdout=output, stderr="")

        with mock.patch.object(quality_bar.subprocess, "run", side_effect=run):
            with self.assertRaisesRegex(ValueError, "source revision mismatch"):
                quality_bar.verify_source_identity("abc123", "before tb2-a20")

    def test_report_requires_boolean_generation_failure_and_numeric_wall_time(self):
        report = self.valid_report()
        report["budgets"] = {"max_turns": 12}
        report["permissions"] = "dangerously-skip-permissions"
        report["rows"][0]["generation_failure"] = "false"
        report["rows"][0]["wall_seconds"] = True
        errors = quality_bar.validate_report(report, self.subset, self.digest)
        self.assertTrue(any("generation_failure must be a boolean" in error for error in errors))
        self.assertTrue(any("invalid wall_seconds" in error for error in errors))

    def test_report_rejects_stale_evidence(self):
        report = self.valid_report()
        report["budgets"] = {"max_turns": 12}
        report["permissions"] = "dangerously-skip-permissions"
        report["generated_at"] = "2000-01-01T00:00:00+00:00"
        report["started_at"] = "2000-01-01T00:00:00+00:00"
        errors = quality_bar.validate_report(report, self.subset, self.digest, started_at="2026-12-19T00:00:00+00:00")
        self.assertIn("report predates this evaluation", errors)

    def test_comparison_blocks_previously_resolved_regression(self):
        incumbent = self.valid_report()
        candidate = self.valid_report()
        candidate["rows"][0]["resolved"] = False
        candidate["resolved"] -= 1
        comparison = quality_bar.compare_reports(candidate, incumbent, [])
        self.assertFalse(comparison["pass"])
        self.assertEqual(comparison["regressions"], ["T01"])

    def test_comparison_rejects_different_model(self):
        incumbent = self.valid_report()
        incumbent["model"] = "another-model"
        with self.assertRaisesRegex(ValueError, "model differs"):
            quality_bar.compare_reports(self.valid_report(), incumbent, [])

    def test_collector_rejects_model_mismatch(self):
        old = os.environ.get("BENCH_MODEL")
        os.environ["BENCH_MODEL"] = "requested-model"
        try:
            (self.output / "summary.json").write_text(json.dumps({"model": "other-model", "rows": []}))
            with self.assertRaisesRegex(ValueError, "model differs"):
                quality_bar.collect_harness(self.output, self.subset, "requested-model")
        finally:
            if old is None:
                os.environ.pop("BENCH_MODEL", None)
            else:
                os.environ["BENCH_MODEL"] = old


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    unittest.main()
