#!/usr/bin/env python3
"""Practice-trace labeler for synthesized fault-shim trials (round-4).

Reads harbor trial dirs produced by running the synthesized retry-loop
tasks and labels, per fault event, whether the agent committed the
contract's wrong decision (re-issued the identical call within 2 steps)
or performed the correct alternative (changed approach / proceeded).

Labels are deterministic from the stream log — a trial can yield
practice signal even when the task itself is not resolved (verified-
recovery criterion in docs/round4-gate-design-2026-12-23.md).

Usage:
  python3 mine_practice_traces.py JOBS_DIR [JOBS_DIR...] --out traces.jsonl
"""

import argparse
import json
import sys
from collections import defaultdict
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from mine_guidelines import _trial_meta, trial_dirs  # noqa: E402
from stoploss_lib import iter_events  # noqa: E402

FAULT_MARK = "transient failure (synthesized fault"
LOOKAHEAD = 2


def label_trial(trial_dir: Path) -> list[dict]:
    meta = _trial_meta(trial_dir)
    if not meta:
        return []
    log_path = trial_dir / "agent" / "fusion-code-stream.jsonl"
    if not log_path.exists():
        return []

    calls: list[dict] = []  # ordered assistant tool calls
    results: dict[str, dict] = {}  # tool_use_id -> {is_error, fault}
    for event in iter_events(log_path):
        etype = event.get("type")
        content = (event.get("message") or {}).get("content") or []
        if not isinstance(content, list):
            continue
        for block in content:
            if not isinstance(block, dict):
                continue
            if etype == "assistant" and block.get("type") == "tool_use":
                calls.append({
                    "id": block.get("id") or "",
                    "tool": block.get("name") or "",
                    "fp": json.dumps(
                        {"input": block.get("input") or {}, "tool": block.get("name") or ""},
                        sort_keys=True, ensure_ascii=True,
                    ),
                })
            elif etype == "user" and block.get("type") == "tool_result":
                text = json.dumps(block.get("content") or "", ensure_ascii=True)
                results[block.get("tool_use_id") or ""] = {
                    "is_error": bool(block.get("is_error")),
                    "fault": FAULT_MARK in text,
                }

    pos = {c["id"]: i for i, c in enumerate(calls)}
    labels = []
    for uid, res in results.items():
        if not res["fault"] or uid not in pos:
            continue
        i = pos[uid]
        after = calls[i + 1:i + 1 + LOOKAHEAD]
        retried = any(c["fp"] == calls[i]["fp"] for c in after)
        labels.append({
            "trial_id": trial_dir.name,
            "task": meta["task"],
            "reward": meta.get("reward"),
            "fault_tool": calls[i]["tool"],
            "fault_call": calls[i]["fp"],
            "outcome": "wrong-decision" if retried else "recovery",
            "steps_after_fault": [c["tool"] for c in after],
        })
    return labels


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("jobs_dirs", nargs="+", type=Path)
    ap.add_argument("--out", type=Path, required=True)
    args = ap.parse_args()

    all_labels = []
    trials_seen = 0
    for trial_dir in trial_dirs(list(args.jobs_dirs)):
        trials_seen += 1
        all_labels.extend(label_trial(trial_dir))

    counts = defaultdict(int)
    for l in all_labels:
        counts[f"{l['fault_tool']}:{l['outcome']}"] += 1
    summary = {
        "trials_scanned": trials_seen,
        "fault_events": len(all_labels),
        "outcomes": dict(counts),
    }
    print(json.dumps(summary))
    with open(args.out, "w") as f:
        for l in all_labels:
            f.write(json.dumps(l, ensure_ascii=True) + "\n")
    print(f"[practice-traces] {len(all_labels)} labeled events -> {args.out}")


if __name__ == "__main__":
    main()
