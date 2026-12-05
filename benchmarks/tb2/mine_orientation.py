#!/usr/bin/env python3
"""PEEK-style orientation-map miner (#472 arm (c), arXiv 2605.19932).

Complements mine_guidelines.py (failure lessons) with workspace
orientation notes mined from SUCCESSFUL trials (reward == 1.0):

  source   - per successful trial: Bash/Read/Write/Edit tool calls whose
             tool_result was NOT an error (aligned by tool_use id —
             multi-tool assistant batches break positional alignment)
  lesson   - one record per (task, tool, input-prefix), with the trials
             that produced it
  consolidate - identical records merge (merge_count grows); records
             seen in >= MIN_MERGE trials become orientation candidates

Deterministic code output (Rule 5): identical logs always produce
identical candidates.

Usage: python3 mine_orientation.py <jobs_dir>... --out orient.jsonl \
           --out-report orient.md
"""

import json
import sys
from collections import defaultdict
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from stoploss_lib import iter_events  # noqa: E402

MIN_MERGE = 2
MAX_INPUT_CHARS = 200
ORIENT_TOOLS = {"Bash", "Read", "Write", "Edit"}


def trial_dirs(jobs_dirs: list[Path]) -> list[Path]:
    found = []
    for path in jobs_dirs:
        if not path.is_dir():
            continue
        level1 = [d for d in sorted(path.iterdir()) if d.is_dir()]
        for candidate in level1 + [
            d for c in level1 for d in sorted(c.iterdir()) if d.is_dir()
        ]:
            if (candidate / "result.json").exists():
                found.append(candidate)
    return found


def _trial_meta(trial_dir: Path) -> dict:
    try:
        data = json.loads((trial_dir / "result.json").read_text())
    except (OSError, json.JSONDecodeError):
        return {}
    reward = (data.get("verifier_result") or {}).get("rewards", {}).get("reward")
    return {
        "task": (data.get("task_name") or "").rsplit("/", 1)[-1],
        "reward": reward,
    }


def _successful_actions(log_path: Path) -> list[dict]:
    # Tool calls with non-error results, from successful trials only.
    # Alignment by tool_use id (multi-tool batches break positional 1:1).
    events = list(iter_events(log_path))
    err_by_id: dict[str, bool] = {}
    calls: dict[str, dict] = {}
    order: list[str] = []
    for event in events:
        if event.get("type") == "user":
            for block in (event.get("message") or {}).get("content") or []:
                if isinstance(block, dict) and block.get("type") == "tool_result":
                    uid = block.get("tool_use_id")
                    if uid:
                        err_by_id[uid] = bool(block.get("is_error"))
        elif event.get("type") == "assistant":
            for block in (event.get("message") or {}).get("content") or []:
                if (
                    isinstance(block, dict)
                    and block.get("type") == "tool_use"
                    and (block.get("name") or "") in ORIENT_TOOLS
                ):
                    uid = block.get("id") or ""
                    calls[uid] = {
                        "tool": block.get("name") or "",
                        "input": block.get("input") or {},
                    }
                    order.append(uid)
    return [
        calls[uid]
        for uid in order
        if uid in calls and not err_by_id.get(uid, True)
    ]


def _label(action: dict) -> str:
    tool = action["tool"]
    input_data = action.get("input") or {}
    if tool == "Bash":
        text = str(input_data.get("command") or "")
    else:
        text = str(input_data.get("file_path") or input_data.get("path") or "")
    text = " ".join(text.split())
    if len(text) > MAX_INPUT_CHARS:
        text = text[: MAX_INPUT_CHARS - 3] + "..."
    return f"{tool}: {text}" if text else f"{tool}:"


def main() -> None:
    argv = sys.argv[1:]
    out = Path("orientation.jsonl")
    out_md = Path("orientation.md")
    if "--out" in argv:
        out = Path(argv[argv.index("--out") + 1])
    if "--out-report" in argv:
        out_md = Path(argv[argv.index("--out-report") + 1])
    positional = []
    skip_next = False
    for i, a in enumerate(argv):
        if skip_next:
            skip_next = False
            continue
        if a in ("--out", "--out-report"):
            skip_next = True
            continue
        if a.startswith("--"):
            continue
        positional.append(Path(a))
    jobs_dirs = positional or [Path(__file__).resolve().parent / "jobs"]

    records: dict[str, dict] = defaultdict(
        lambda: {"merge_count": 0, "trials": []}
    )
    n_success = 0
    for trial_dir in trial_dirs(jobs_dirs):
        meta = _trial_meta(trial_dir)
        if not meta or meta.get("reward") != 1.0:
            continue
        n_success += 1
        trial_id = trial_dir.name
        task = meta["task"]
        for action in _successful_actions(
            trial_dir / "agent" / "fusion-code-stream.jsonl"
        ):
            key = f"orient::{task}::{_label(action)}"
            record = records[key]
            record["kind"] = "orientation"
            record["task"] = task
            if trial_id not in record["trials"]:
                record["trials"].append(trial_id)
                record["merge_count"] += 1

    candidates = [
        {"guideline": key, **record}
        for key, record in sorted(
            records.items(), key=lambda kv: -kv[1]["merge_count"]
        )
        if record["merge_count"] >= MIN_MERGE
    ]
    out.write_text(
        "".join(json.dumps(c, ensure_ascii=True) + "\n" for c in candidates)
    )

    lines = [
        "# Orientation-map candidates (#472 arm (c), PEEK 2605.19932)",
        "",
        f"Source: {n_success} successful trials, {len(records)} raw records, "
        f"{len(candidates)} consolidated (merge_count >= {MIN_MERGE}).",
        "",
    ]
    by_task: dict[str, list[dict]] = defaultdict(list)
    for c in candidates:
        by_task[c["task"]].append(c)
    for task in sorted(by_task, key=lambda t: -by_task[t][0]["merge_count"]):
        lines.append(f"## {task}")
        lines.append("")
        for c in by_task[task][:12]:
            label = c["guideline"].split("::", 2)[-1]
            lines.append(f"- [orientation x{c['merge_count']}] {label}")
        lines.append("")
    out_md.write_text("\n".join(lines))
    print(
        f"[orientation] {len(candidates)} candidates from {n_success} "
        f"successful trials ({len(records)} raw records) -> {out} / {out_md}"
    )


if __name__ == "__main__":
    main()
