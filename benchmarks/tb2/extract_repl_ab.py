#!/usr/bin/env python3
"""Extract per-trial token/context metrics for the REPL A/B experiment.

Metrics per trial: arm, task, reward (verifier_result.rewards.reward),
total input tokens + turns + agent seconds (result.json agent_result
.model_usage / .metadata), opening input tokens (first assistant usage
event in the stream log).

Usage:
  python3 extract_repl_ab.py --arm off jobs-off/ --arm on jobs-on/ --out ab.jsonl
"""

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from mine_guidelines import _trial_meta, trial_dirs  # noqa: E402
from stoploss_lib import iter_events  # noqa: E402


def opening_input_tokens(log_path: Path):
    if not log_path.exists():
        return None
    for ev in iter_events(log_path):
        if ev.get("type") != "assistant":
            continue
        usage = (ev.get("message") or {}).get("usage") or {}
        if usage.get("input_tokens"):
            return usage["input_tokens"]
    return None


def trial_row(arm: str, trial: Path) -> dict | None:
    meta = _trial_meta(trial)
    if not meta or not meta.get("task"):
        return None
    data = {}
    try:
        data = json.loads((trial / "result.json").read_text())
    except (OSError, json.JSONDecodeError):
        pass
    ar = data.get("agent_result") or {}
    mu = ar.get("model_usage") or {}
    model = next(iter(mu), None)
    totals = mu.get(model) or {} if model else {}
    md = ar.get("metadata") or {}
    return {
        "arm": arm,
        "task": meta["task"],
        "trial_id": trial.name,
        "reward": meta.get("reward"),
        "opening_input_tokens": opening_input_tokens(trial / "agent" / "fusion-code-stream.jsonl"),
        "total_input_tokens": totals.get("n_input_tokens"),
        "output_tokens": totals.get("n_output_tokens"),
        "turns": md.get("num_turns"),
        "agent_seconds": md.get("duration_s"),
        "timed_out": md.get("timed_out"),
    }


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("jobs_dirs", nargs="+", type=Path)
    ap.add_argument("--arm", action="append", required=True)
    ap.add_argument("--out", type=Path, required=True)
    args = ap.parse_args()

    if len(args.arm) != len(args.jobs_dirs):
        raise SystemExit("--arm count must match jobs dir count")

    rows = []
    for arm, jobs in zip(args.arm, args.jobs_dirs):
        for trial in trial_dirs([jobs]):
            row = trial_row(arm, trial)
            if row:
                rows.append(row)

    with open(args.out, "w") as f:
        for r in rows:
            f.write(json.dumps(r, ensure_ascii=True) + "\n")
    print(f"[repl-ab] {len(rows)} trials -> {args.out}")


if __name__ == "__main__":
    main()
