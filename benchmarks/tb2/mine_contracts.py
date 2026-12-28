#!/usr/bin/env python3
"""Failure-contract miner (TraceGym adaptation, arXiv 2612.23755).

Deterministic mine over TB2 trial artifacts, no model judgment (Rule 5).
A failure contract pairs a wrong decision with its correct alternative so
it can seed round-4 training data and guideline gates (#389/#472):

  retry-loop        - identical tool call re-issued within 2 steps after
                      its own is_error result. Wrong: repeat the failed
                      call. Correct: change inputs or approach.
  recurring-test    - the same verifier test failed in >= MIN_MERGE
                      trials of the task. Wrong: leave that behavior
                      broken. Correct: make that exact test pass.
  no-verify-before-end - session ended while ctrf still had failing
                      tests and no test-runner invocation appeared in
                      the last VERIFY_WINDOW assistant tool calls. Wrong:
                      declare completion without running the verifier.
                      Correct: run the failing tests before finishing.

Usage: python3 mine_contracts.py <jobs_dir>... --out-contracts c.jsonl
           --out-report c.md [--min-merge 2]
"""

import json
import sys
from collections import defaultdict
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from mine_guidelines import _failed_tests, _trial_meta, trial_dirs  # noqa: E402
from stoploss_lib import iter_events  # noqa: E402

VERIFY_WINDOW = 8
TEST_CMD_MARKERS = ("pytest", "python -m pytest", "unittest", "cargo test", "npm test", "make test")
MIN_MERGE = 2

RETRY_CORRECT = (
    "after an errored tool result, change the inputs or the approach; "
    "never re-issue the identical call unchanged"
)
VERIFY_CORRECT = (
    "run the task's verifier tests and read the results before declaring "
    "completion"
)


def _no_verify_before_end(log_path: Path) -> bool:
    # True when the last VERIFY_WINDOW assistant tool calls contain no
    # test-runner invocation while the trial's ctrf reports failures.
    # Alignment by stream order — multi-tool batches are separate events.
    tail_calls: list[str] = []
    for event in iter_events(log_path):
        if event.get("type") != "assistant":
            continue
        for block in (event.get("message") or {}).get("content") or []:
            if isinstance(block, dict) and block.get("type") == "tool_use":
                command = str((block.get("input") or {}).get("command") or "")
                tail_calls.append(command)
                tail_calls = tail_calls[-VERIFY_WINDOW:]
    return not any(m in c for c in tail_calls for m in TEST_CMD_MARKERS)


def mine_contracts(jobs_dirs: list[Path], min_merge: int = MIN_MERGE) -> list[dict]:
    retries: dict[str, dict] = defaultdict(lambda: {"trials": [], "tool": ""})
    tests: dict[str, dict] = defaultdict(lambda: {"trials": [], "test": ""})
    no_verify: dict[str, dict] = defaultdict(lambda: {"trials": []})

    for trial_dir in trial_dirs(jobs_dirs):
        meta = _trial_meta(trial_dir)
        if not meta or meta.get("reward") in (None, 1.0):
            continue
        trial_id = trial_dir.name
        task = meta["task"]
        log_path = trial_dir / "agent" / "fusion-code-stream.jsonl"
        failed = _failed_tests(trial_dir)

        # retry-loop: identical (tool, input) re-issued within 2 steps of
        # its own error result (same alignment rule as mine_guidelines).
        err_by_id: dict[str, bool] = {}
        step_order: list[tuple[str, str, str]] = []  # (id, fingerprint, tool)
        if log_path.exists():
            for event in iter_events(log_path):
                if event.get("type") == "user":
                    for block in (event.get("message") or {}).get("content") or []:
                        if isinstance(block, dict) and block.get("type") == "tool_result":
                            uid = block.get("tool_use_id")
                            if uid:
                                err_by_id[uid] = bool(block.get("is_error"))
                elif event.get("type") == "assistant":
                    for block in (event.get("message") or {}).get("content") or []:
                        if isinstance(block, dict) and block.get("type") == "tool_use":
                            fp = json.dumps(
                                {"input": block.get("input") or {}, "tool": block.get("name") or ""},
                                sort_keys=True,
                                ensure_ascii=True,
                            )
                            step_order.append((block.get("id") or "", fp, block.get("name") or ""))
            for i, (uid, fp, tool) in enumerate(step_order):
                if not err_by_id.get(uid):
                    continue
                for j in range(i + 1, min(i + 3, len(step_order))):
                    if step_order[j][1] == fp:
                        rec = retries[f"{task}::{fp}"]
                        rec["tool"] = tool
                        if trial_id not in rec["trials"]:
                            rec["trials"].append(trial_id)
                        break

        for name in failed:
            rec = tests[f"{task}::{name}"]
            rec["test"] = name
            if trial_id not in rec["trials"]:
                rec["trials"].append(trial_id)

        if failed and log_path.exists() and _no_verify_before_end(log_path):
            if trial_id not in no_verify[task]["trials"]:
                no_verify[task]["trials"].append(trial_id)

    contracts: list[dict] = []
    for key, rec in sorted(retries.items()):
        task, _fp = key.split("::", 1)
        contracts.append({
            "contract_id": f"retry-loop::{key}",
            "kind": "retry-loop",
            "task": task,
            "wrong_decision": f"re-issued an identical {rec['tool']} call after its own error result",
            "correct_alternative": RETRY_CORRECT,
            "count": len(rec["trials"]),
            "trials": rec["trials"],
        })
    for key, rec in sorted(tests.items()):
        if len(rec["trials"]) < min_merge:
            continue
        task, _name = key.split("::", 1)
        contracts.append({
            "contract_id": f"recurring-test::{key}",
            "kind": "recurring-test",
            "task": task,
            "wrong_decision": f"verifier test {rec['test']} left failing across {len(rec['trials'])} trials",
            "correct_alternative": f"make {rec['test']} pass; it is part of the task verifier",
            "count": len(rec["trials"]),
            "trials": rec["trials"],
        })
    for task, rec in sorted(no_verify.items()):
        contracts.append({
            "contract_id": f"no-verify-before-end::{task}",
            "kind": "no-verify-before-end",
            "task": task,
            "wrong_decision": "declared completion while verifier tests still failed and no test-runner invocation appeared in the last tool calls",
            "correct_alternative": VERIFY_CORRECT,
            "count": len(rec["trials"]),
            "trials": rec["trials"],
        })
    return contracts


def main() -> None:
    argv = sys.argv[1:]
    out_c = Path("contracts.jsonl")
    out_md = Path("contracts.md")
    min_merge = MIN_MERGE
    if "--out-contracts" in argv:
        out_c = Path(argv[argv.index("--out-contracts") + 1])
    if "--out-report" in argv:
        out_md = Path(argv[argv.index("--out-report") + 1])
    if "--min-merge" in argv:
        min_merge = int(argv[argv.index("--min-merge") + 1])
    positional = []
    skip_next = False
    for i, a in enumerate(argv):
        if skip_next:
            skip_next = False
            continue
        if a in ("--out-contracts", "--out-report", "--min-merge"):
            skip_next = True
            continue
        if a.startswith("--"):
            continue
        positional.append(Path(a))
    jobs_dirs = positional or [Path(__file__).resolve().parent / "jobs"]

    contracts = mine_contracts(jobs_dirs, min_merge)
    out_c.write_text(
        "".join(json.dumps(c, ensure_ascii=True) + "\n" for c in contracts)
    )

    by_kind: dict[str, list[dict]] = defaultdict(list)
    for c in contracts:
        by_kind[c["kind"]].append(c)
    lines = [
        "# Failure contracts (TraceGym adaptation, deterministic mine)",
        "",
        f"{len(contracts)} contracts: "
        + ", ".join(f"{k}={len(v)}" for k, v in sorted(by_kind.items()))
        + f" (recurring-test/no-verify min_merge={min_merge}).",
        "",
    ]
    for kind in sorted(by_kind):
        lines.append(f"## {kind}")
        lines.append("")
        for c in by_kind[kind][:20]:
            lines.append(
                f"- {c['task']} x{c['count']} — {c['wrong_decision']} | fix: {c['correct_alternative']}"
            )
        lines.append("")
    out_md.write_text("\n".join(lines))
    print(
        f"[contracts] {len(contracts)} contracts -> {out_c} / {out_md}"
    )


if __name__ == "__main__":
    main()
