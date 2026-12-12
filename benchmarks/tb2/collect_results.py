#!/usr/bin/env python3
"""Collect TB2 trial results from harbor job dirs into one summary table.

Usage: python3 collect_results.py [jobs_dir ...]
With no args, scans benchmarks/tb2/jobs/. Prints one row per trial and a
summary block (resolve rate, token totals, turn-rate). Never modifies the
job dirs.
"""

import json
import sys
from datetime import datetime
from pathlib import Path

DEFAULT_JOBS = Path(__file__).resolve().parent / "jobs"


def is_trial_dir(trial_dir: Path) -> bool:
    # Trial-level result.json carries task_name/verifier_result; the
    # job-level one is aggregate stats (schema_version/stats) without
    # task_name. Content check beats name matching — job timestamp names
    # also contain "__".
    result_path = trial_dir / "result.json"
    if not result_path.exists():
        return False
    try:
        with open(result_path) as f:
            return "task_name" in json.load(f)
    except (OSError, json.JSONDecodeError):
        return False


def collect_trial(trial_dir: Path) -> dict | None:
    if not is_trial_dir(trial_dir):
        return None
    result_path = trial_dir / "result.json"
    with open(result_path) as f:
        data = json.load(f)
    task_name = data.get("task_name", trial_dir.name)
    task = task_name.rsplit("/", 1)[-1]
    agent_result = data.get("agent_result") or {}
    exception = data.get("exception_info") or {}
    exception_type = exception.get("exception_type") or ""
    wall_s = None
    try:
        t0 = datetime.fromisoformat(str(data.get("started_at")))
        t1 = datetime.fromisoformat(str(data.get("finished_at")))
        wall_s = max(0, round((t1 - t0).total_seconds()))
    except ValueError:
        pass
    return {
        "wall_s": wall_s,
        "trial": data.get("trial_name", trial_dir.name),
        "task": task,
        "reward": (data.get("verifier_result") or {}).get("rewards", {}).get("reward"),
        "agent_errored": data.get("agent_result") is not None and bool(exception_type),
        "exception": exception_type,
        "tokens_in": agent_result.get("n_input_tokens"),
        "tokens_out": agent_result.get("n_output_tokens"),
        "tokens_cache": agent_result.get("n_cache_tokens"),
        "metadata": agent_result.get("metadata") or {},
        "started_at": data.get("started_at"),
        "finished_at": data.get("finished_at"),
    }


def fmt_row(r: dict) -> str:
    reward = "-" if r["reward"] is None else f"{r['reward']:.1f}"
    flags = []
    if r["exception"] and r["exception"] != "AgentTimeoutError":
        flags.append(r["exception"])
    elif r["exception"] == "AgentTimeoutError":
        flags.append("capped")
    if r["metadata"].get("aborted_early"):
        flags.append(f"stoploss@{r['metadata'].get('abort_time_s', '?')}s")
    meta = r["metadata"]
    turns = meta.get("num_turns", "-")
    spt = meta.get("seconds_per_turn", "-")
    tin = r["tokens_in"] if r["tokens_in"] is not None else "-"
    tout = r["tokens_out"] if r["tokens_out"] is not None else "-"
    wall = r["wall_s"] if r["wall_s"] is not None else "-"
    return (
        f"{r['task'][:34]:34s} reward={reward:4s} wall={str(wall):>5s}s turns={str(turns):>4s} "
        f"s/turn={str(spt):>5s} tok_in={str(tin):>8s} tok_out={str(tout):>7s} "
        f"{' '.join(flags)}"
    )


def main() -> None:
    given = [Path(a) for a in sys.argv[1:]] or [DEFAULT_JOBS]
    rows: list[dict] = []
    for path in given:
        if not path.is_dir():
            continue
        # Layout: <jobs>/<job-timestamp>/<trial-name>/result.json. Accept a
        # jobs root, a single job dir, or anything in between: scan dirs one
        # and two levels below the given path for trial-level result.json.
        level1 = [d for d in sorted(path.iterdir()) if d.is_dir()]
        for candidate in level1 + [d for c in level1 for d in sorted(c.iterdir()) if d.is_dir()]:
            r = collect_trial(candidate)
            if r:
                rows.append(r)
    if not rows:
        print("no trial results found")
        return
    print(f"{'task':34s} {'reward':>6s} {'wall':>6s} {'turns':>5s} {'s/turn':>6s} {'tok_in':>9s} {'tok_out':>8s}")
    for r in rows:
        print(fmt_row(r))
    scored = [r for r in rows if r["reward"] is not None]
    if scored:
        resolved = sum(1 for r in scored if r["reward"] == 1.0)
        total_in = sum(r["tokens_in"] or 0 for r in rows)
        total_out = sum(r["tokens_out"] or 0 for r in rows)
        rates = [
            r["metadata"]["seconds_per_turn"]
            for r in rows
            if r["metadata"].get("seconds_per_turn")
        ]
        print("\n=== summary ===")
        print(f"trials: {len(rows)} | scored: {len(scored)} | resolved: {resolved} "
              f"({resolved / len(scored):.0%})")
        print(f"tokens: in={total_in:,} out={total_out:,}")
        if rates:
            print(f"s/turn: mean={sum(rates) / len(rates):.1f} "
                  f"min={min(rates):.1f} max={max(rates):.1f}")
        capped = sum(1 for r in rows if r["exception"] == "AgentTimeoutError")
        if capped:
            print(f"agent-cap timeouts: {capped} (work may still have resolved)")
        # StopLoss (#449): report reclaimed GPU-seconds AND false-abort cost
        # separately — reclaimed alone hides the miskill cost.
        stopped = [r for r in rows if r["metadata"].get("aborted_early")]
        if stopped:
            reclaimed = sum(r["metadata"].get("abort_time_s") or 0 for r in stopped)
            false_kills = [
                r for r in stopped
                if r["reward"] is not None and r["reward"] == 1.0
            ]
            false_cost = sum(r["wall_s"] or 0 for r in false_kills)
            print(f"stoploss early-aborts: {len(stopped)} | "
                  f"reclaimed~{reclaimed:.0f}s (abort time as floor) | "
                  f"false-aborts: {len(false_kills)} costing {false_cost:.0f}s")
        walls = [r["wall_s"] for r in scored if r["wall_s"] is not None]
        if walls:
            print(f"wall/scored: mean={sum(walls) // len(walls)}s "
                  f"min={min(walls)}s max={max(walls)}s")
            if resolved:
                print(f"cost per resolved: {(total_in + total_out) // resolved:,} tokens")


if __name__ == "__main__":
    main()
