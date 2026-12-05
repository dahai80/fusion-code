#!/usr/bin/env python3
"""Procedural-guideline miner (#472 round-3, Self-Distilled Memory line).

Deterministic mine -> consolidate over TB2 trial artifacts, no model
judgment (Rule 5):

  mine    - per trial: failed verifier test names (ctrf.json) and
            error-retry loops (identical tool call re-issued after an
            is_error result, from the stream log)
  lesson  - one record per (task, failed test) and per (task, loop
            fingerprint), with the trials that produced it
  consolidate - identical lessons merge (merge_count grows); lessons
            seen in >= MIN_MERGE trials become guideline candidates

Usage: python3 mine_guidelines.py <jobs_dir>... --tasks-root <tb2> \
           --out-guidelines g.jsonl --out-report g.md
"""

import json
import sys
from collections import defaultdict
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from stoploss_lib import iter_events  # noqa: E402

MIN_MERGE = 2
DEFAULT_CAP_S = 900.0


def probe_requirement(guideline_key: str, tasks_root: Path) -> str:
    # Environment-probing curation (arXiv 2609.11060): before a guideline
    # is persisted for injection, check it against the world. Requirement
    # lessons cite "<file>::<test_name>" — the probe verifies the test
    # file still exists in the task checkout AND still defines the test
    # function. valid / stale / unprobed.
    try:
        _, task, named = guideline_key.split("::", 2)
        file_name, test_name = named.split("::", 1)
    except ValueError:
        return "unprobed"
    test_file = tasks_root / task / "tests" / file_name
    if not test_file.exists():
        return "stale"
    func = test_name.split("::")[-1]
    try:
        if f"def {func}" in test_file.read_text(errors="replace"):
            return "valid"
    except OSError:
        return "stale"
    return "stale"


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
    agent_span = 0.0
    span = data.get("agent_execution") or {}
    try:
        from datetime import datetime

        a0 = datetime.fromisoformat(str(span.get("started_at")))
        a1 = datetime.fromisoformat(str(span.get("finished_at")))
        agent_span = max(0.0, (a1 - a0).total_seconds())
    except ValueError:
        agent_span = 0.0
    return {
        "task": (data.get("task_name") or "").rsplit("/", 1)[-1],
        "reward": reward,
        "capped": agent_span >= DEFAULT_CAP_S * 0.9,
        "agent_span_s": round(agent_span),
    }


def _failed_tests(trial_dir: Path) -> list[str]:
    ctrf = trial_dir / "verifier" / "ctrf.json"
    try:
        data = json.loads(ctrf.read_text())
    except (OSError, json.JSONDecodeError):
        return []
    tests = data.get("tests") or (data.get("results") or {}).get("tests") or []
    return [
        f"{t.get('name')}"
        for t in tests
        if t.get("status") == "failed" and t.get("name")
    ]


def _error_retry_loops(log_path: Path) -> list[str]:
    # Fingerprint (tool + input) of calls re-issued identically within 2
    # steps after an is_error tool_result. Alignment is by tool_use id —
    # multi-tool assistant batches break positional 1:1 alignment.
    events = list(iter_events(log_path))
    err_by_id: dict[str, bool] = {}
    step_order: list[tuple[str, str]] = []  # (id, fingerprint)
    for event in events:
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
                    step_order.append((block.get("id") or "", fp))
    loops = []
    for i, (uid, fp) in enumerate(step_order):
        if not err_by_id.get(uid):
            continue
        for j in range(i + 1, min(i + 3, len(step_order))):
            if step_order[j][1] == fp:
                loops.append(fp)
                break
    return loops


def _description(task: str, tasks_root: Path | None) -> str:
    if tasks_root is not None:
        toml = tasks_root / task / "task.toml"
        if toml.exists():
            for line in toml.read_text(errors="replace").splitlines():
                if line.startswith("description"):
                    return line.split("=", 1)[1].strip().strip('"').strip()
    return task


def main() -> None:
    argv = sys.argv[1:]
    out_g = Path("guidelines.jsonl")
    out_md = Path("guidelines.md")
    tasks_root: Path | None = None
    probe = "--probe" in argv
    if "--out-guidelines" in argv:
        out_g = Path(argv[argv.index("--out-guidelines") + 1])
    if "--out-report" in argv:
        out_md = Path(argv[argv.index("--out-report") + 1])
    if "--tasks-root" in argv:
        tasks_root = Path(argv[argv.index("--tasks-root") + 1])
    positional = []
    skip_next = False
    for i, a in enumerate(argv):
        if skip_next:
            skip_next = False
            continue
        if a == "--probe":
            continue
        if a in ("--out-guidelines", "--out-report", "--tasks-root"):
            skip_next = True
            continue
        if a.startswith("--"):
            continue
        positional.append(Path(a))
    jobs_dirs = positional or [Path(__file__).resolve().parent / "jobs"]

    lessons: dict[str, dict] = defaultdict(
        lambda: {"merge_count": 0, "trials": [], "extra": ""}
    )

    def add(key: str, kind: str, task: str, trial: str, extra: str) -> None:
        record = lessons[key]
        record["kind"] = kind
        record["task"] = task
        record["extra"] = extra
        if trial not in record["trials"]:
            record["trials"].append(trial)
            record["merge_count"] += 1

    n_trials = 0
    for trial_dir in trial_dirs(jobs_dirs):
        meta = _trial_meta(trial_dir)
        if not meta or meta.get("reward") in (None, 1.0):
            continue
        n_trials += 1
        trial_id = trial_dir.name
        task = meta["task"]
        for name in _failed_tests(trial_dir):
            add(
                f"require::{task}::{name}",
                "requirement",
                task,
                trial_id,
                f"verifier test failed {meta['agent_span_s']}s"
                + (" (cap-burn)" if meta["capped"] else ""),
            )
        for call in _error_retry_loops(
            trial_dir / "agent" / "fusion-code-stream.jsonl"
        ):
            step = json.loads(call)
            add(
                f"loop::{task}::{step['tool']}",
                "error-retry-loop",
                task,
                trial_id,
                f"identical {step['tool']} call re-issued within 2 steps "
                "after its own error result",
            )

    guidelines = [
        {"guideline": key, **record}
        for key, record in sorted(
            lessons.items(), key=lambda kv: -kv[1]["merge_count"]
        )
        if record["merge_count"] >= MIN_MERGE
    ]
    if probe:
        for g in guidelines:
            g["probe"] = (
                probe_requirement(g["guideline"], tasks_root)
                if tasks_root is not None and g["kind"] == "requirement"
                else "unprobed"
            )
        stale = sum(1 for g in guidelines if g["probe"] == "stale")
        print(f"[probe] {stale} stale candidates flagged")

    out_g.write_text(
        "".join(json.dumps(g, ensure_ascii=True) + "\n" for g in guidelines)
    )

    lines = [
        "# Guideline candidates (#472 round-3, deterministic mine)",
        "",
        f"Source: {n_trials} failed trials, {len(lessons)} raw lessons, "
        f"{len(guidelines)} consolidated candidates (merge_count >= {MIN_MERGE}).",
        "",
    ]
    by_task: dict[str, list[dict]] = defaultdict(list)
    for g in guidelines:
        by_task[g["task"]].append(g)
    for task in sorted(by_task, key=lambda t: -by_task[t][0]["merge_count"]):
        lines.append(f"## {task}")
        lines.append(f"> {_description(task, tasks_root)}")
        lines.append("")
        for g in by_task[task][:8]:
            label = (
                g["guideline"].split("::", 1)[1]
                if g["kind"] == "requirement"
                else g["guideline"].split("::")[-1]
            )
            lines.append(
                f"- [{g['kind']} x{g['merge_count']}] {label} — {g['extra']}"
            )
        lines.append("")
    out_md.write_text("\n".join(lines))
    print(
        f"[guidelines] {len(guidelines)} candidates from {n_trials} failed "
        f"trials ({len(lessons)} raw lessons) -> {out_g} / {out_md}"
    )


if __name__ == "__main__":
    main()
