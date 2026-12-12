#!/usr/bin/env python3
"""StopLoss dataset builder (fusion-code#449): harbor jobs dirs -> labeled
window-feature samples.

Layout matches collect_results.py: <jobs>/<job>/<trial>/result.json with
task_name/verifier_result, plus the agent's stream-json log somewhere under
the trial dir (fusion-code-stream.jsonl, written by the external adapter).

Label rule (verifier reward, never guessed):
  label=1  capped by timeout AND reward < 1.0   (abort would reclaim GPU)
  label=0  reward == 1.0                        (aborting = false-abort cost)
  otherwise skip (errored/unscored trials teach nothing about timing)

Usage: python3 stoploss_dataset.py [jobs_dir ...] --out samples.jsonl
"""

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from stoploss_lib import extract_features, resolve_feature_source  # noqa: E402

DEFAULT_JOBS = Path(__file__).resolve().parent / "jobs"
DEFAULT_CAP_S = 900.0


def is_trial_dir(trial_dir: Path) -> bool:
    result_path = trial_dir / "result.json"
    if not result_path.exists():
        return False
    try:
        return "task_name" in json.loads(result_path.read_text())
    except (OSError, json.JSONDecodeError):
        return False


def find_agent_log(trial_dir: Path) -> Path | None:
    # L2 manifest preferred, stream-json fallback (see stoploss_lib)
    return resolve_feature_source(trial_dir)


def main() -> None:
    argv = sys.argv[1:]
    out = Path("samples.jsonl")
    if "--out" in argv:
        out = Path(argv[argv.index("--out") + 1])
    positional = []
    skip_next = False
    for i, a in enumerate(argv):
        if skip_next:
            skip_next = False
            continue
        if a == "--out":
            skip_next = True
            continue
        if a.startswith("--"):
            continue
        positional.append(Path(a))
    given = positional or [DEFAULT_JOBS]

    trial_dirs = []
    for path in given:
        if not path.is_dir():
            continue
        level1 = [d for d in sorted(path.iterdir()) if d.is_dir()]
        for candidate in level1 + [d for c in level1 for d in sorted(c.iterdir()) if d.is_dir()]:
            if is_trial_dir(candidate):
                trial_dirs.append(candidate)

    samples = []
    skipped = 0
    for trial_dir in trial_dirs:
        try:
            data = json.loads((trial_dir / "result.json").read_text())
        except (OSError, json.JSONDecodeError):
            skipped += 1
            continue
        reward = (data.get("verifier_result") or {}).get("rewards", {}).get("reward")
        wall_s = 0.0
        agent_span = 0.0
        try:
            from datetime import datetime

            t0 = datetime.fromisoformat(str(data.get("started_at")))
            t1 = datetime.fromisoformat(str(data.get("finished_at")))
            wall_s = max(0.0, (t1 - t0).total_seconds())
            span = data.get("agent_execution") or {}
            a0 = datetime.fromisoformat(str(span.get("started_at")))
            a1 = datetime.fromisoformat(str(span.get("finished_at")))
            agent_span = max(0.0, (a1 - a0).total_seconds())
        except ValueError:
            wall_s = DEFAULT_CAP_S
        # Cap-burn detection: explicit AgentTimeoutError, or a failed trial
        # whose agent execution reached the cap (harbor sometimes records the
        # external agent's own-timeout kill without an exception entry —
        # A20 attempt-9 dna-assembly/torch-pipeline rows).
        capped = (
            (data.get("exception_info") or {}).get("exception_type") == "AgentTimeoutError"
            or agent_span >= DEFAULT_CAP_S * 0.9
        )
        if reward == 1.0:
            label = 0
        elif capped and reward is not None and reward < 1.0:
            label = 1
        else:
            skipped += 1
            continue
        log_path = find_agent_log(trial_dir)
        if log_path is None:
            print(f"[WARN] no stream log in {trial_dir.name}, skipping")
            skipped += 1
            continue
        features = extract_features(log_path, DEFAULT_CAP_S, wall_s)
        samples.append({
            "trial": data.get("trial_name", trial_dir.name),
            "task": (data.get("task_name") or "").rsplit("/", 1)[-1],
            "label": label,
            "wall_s": wall_s,
            "features": features,
        })

    out.write_text(
        "".join(json.dumps(s, ensure_ascii=True) + "\n" for s in samples)
    )
    pos = sum(1 for s in samples if s["label"] == 1)
    print(f"[dataset] {len(samples)} samples ({pos} positive) -> {out} (skipped {skipped})")


if __name__ == "__main__":
    main()
