#!/usr/bin/env python3
"""DeLoop-style loop-pair miner (fusion-code#389 round-2 DPO data path).

Scans TB2 trial stream logs (agent/fusion-code-stream.jsonl) for looping
actions — a tool call re-issued identically after having been issued
before in the same rollout (DeLoop, arXiv 2610.19376). Each loop yields
one self-supervised DPO pair with NO judge and NO task reward:

  prompt   = task text + numbered steps so far (round-1 pair format)
  rejected = the looping tool call (JSON)
  chosen   = the first later non-looping action in the same rollout
             (JSON); trials that end while still looping contribute no
             pair (nothing positive to learn from that suffix)

Pairs are deterministic code output (Rule 5): identical logs always
produce identical pairs.

Usage: python3 mine_loop_pairs.py <jobs_dir>... --out loop_pairs.jsonl
"""

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from stoploss_lib import iter_events  # noqa: E402

STRICT_JSON_SUFFIX = (
    "\nReply with STRICT JSON only: "
    '{"tool": "<tool name>", "input": <parameter object>}.'
)


def trial_dirs(jobs_dirs: list[Path]) -> list[Path]:
    found = []
    for path in jobs_dirs:
        if not path.is_dir():
            continue
        level1 = [d for d in sorted(path.iterdir()) if d.is_dir()]
        for candidate in level1 + [
            d for c in level1 for d in sorted(c.iterdir()) if d.is_dir()
        ]:
            log = candidate / "agent" / "fusion-code-stream.jsonl"
            if log.exists():
                found.append(candidate)
    return found


def _steps_with_events(log_path: Path) -> list[dict]:
    # One entry per assistant message with a tool_use block, keeping the
    # original event so pairs can quote the model's own action.
    steps = []
    for event in iter_events(log_path):
        if event.get("type") != "assistant":
            continue
        message = event.get("message") or {}
        for block in message.get("content") or []:
            if isinstance(block, dict) and block.get("type") == "tool_use":
                steps.append({
                    "tool": block.get("name") or "",
                    "input": block.get("input") or {},
                })
                break
    return steps


def _fingerprint(step: dict) -> str:
    return json.dumps(step, sort_keys=True, ensure_ascii=True)


def _task_text(trial_dir: Path, log_path: Path, tasks_root: Path | None) -> str:
    # Stream logs never carry the instruction (it is fed via stdin), so
    # resolve the task text from the trial's result.json task_name plus
    # the tb2 task checkout's description field when a tasks root is
    # given; fall back to the bare task name.
    task_name = ""
    try:
        data = json.loads((trial_dir / "result.json").read_text())
        task_name = (data.get("task_name") or "").rsplit("/", 1)[-1]
    except (OSError, json.JSONDecodeError):
        pass
    if tasks_root is not None and task_name:
        toml = tasks_root / task_name / "task.toml"
        if toml.exists():
            for line in toml.read_text(errors="replace").splitlines():
                if line.startswith("description"):
                    return line.split("=", 1)[1].strip().strip('"').strip()
    return task_name or "(unknown task)"


def _action_json(step: dict) -> str:
    # Key order matches the round-1 pair format ({"input": ..., "tool": ...}).
    return json.dumps(
        {"input": step["input"], "tool": step["tool"]},
        ensure_ascii=True,
        sort_keys=False,
    )


def mine_trial(
    trial_dir: Path, log_path: Path, tasks_root: Path | None
) -> list[dict]:
    steps = _steps_with_events(log_path)
    if len(steps) < 2:
        return []
    task_text = _task_text(trial_dir, log_path, tasks_root)
    pairs = []
    seen: set[str] = set()
    for i, step in enumerate(steps):
        fp = _fingerprint(step)
        if fp not in seen:
            seen.add(fp)
            continue
        # Loop: step i re-issues an identical earlier call. Positive =
        # first later step with a fingerprint never issued before it.
        chosen_idx = None
        issued = set(seen)
        for j in range(i + 1, len(steps)):
            fp_j = _fingerprint(steps[j])
            if fp_j != fp and fp_j not in issued:
                chosen_idx = j
                break
            issued.add(fp_j)
        if chosen_idx is None:
            continue
        steps_text = "".join(
            f"{n}. {_action_json(steps[m])}\n"
            for n, m in enumerate(range(i), start=1)
        )
        prompt = (
            f"Task: {task_text}\n\nSteps completed so far:\n"
            f"{steps_text}{STRICT_JSON_SUFFIX}"
        )
        rejected = _action_json(steps[i])
        chosen = _action_json(steps[chosen_idx])
        if chosen == rejected:
            continue
        pairs.append({"prompt": prompt, "chosen": chosen, "rejected": rejected})
    return pairs


def main() -> None:
    argv = sys.argv[1:]
    out = Path("loop_pairs.jsonl")
    tasks_root: Path | None = None
    if "--out" in argv:
        out = Path(argv[argv.index("--out") + 1])
    if "--tasks-root" in argv:
        tasks_root = Path(argv[argv.index("--tasks-root") + 1])
    positional = []
    skip_next = False
    for i, a in enumerate(argv):
        if skip_next:
            skip_next = False
            continue
        if a in ("--out", "--tasks-root"):
            skip_next = True
            continue
        if a.startswith("--"):
            continue
        positional.append(Path(a))
    jobs_dirs = positional or [Path(__file__).resolve().parent / "jobs"]

    trials = trial_dirs(jobs_dirs)
    all_pairs = []
    seen_pairs: set[str] = set()
    for trial in trials:
        for pair in mine_trial(
            trial, trial / "agent" / "fusion-code-stream.jsonl", tasks_root
        ):
            key = json.dumps(pair, sort_keys=True, ensure_ascii=True)
            if key in seen_pairs:
                continue
            seen_pairs.add(key)
            all_pairs.append(pair)

    out.write_text(
        "".join(json.dumps(p, ensure_ascii=True) + "\n" for p in all_pairs)
    )
    print(
        f"[loop-pairs] {len(all_pairs)} pairs from {len(trials)} trials "
        f"-> {out}"
    )


if __name__ == "__main__":
    main()
