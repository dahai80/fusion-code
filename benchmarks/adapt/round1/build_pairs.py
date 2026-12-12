#!/usr/bin/env python3
"""Round-1 DPO pair construction (#389): steps.jsonl + negatives.jsonl ->
step-level preference pairs (dpo.jsonl), deterministic, no model calls.

Pair shape matches the fusion-trainer DPO contract used by
`fusion-code trajectory export --format dpo` ({prompt, chosen, rejected})
plus provenance fields. The prompt is the SAME serialized context prefix
for both sides of a pair — task + prior steps — so the only difference is
the diverging action, which is what makes the pair step-level.

Validation (loud, per pair): chosen == rejected -> skip + warn; empty
prompt -> skip. The script never edits drafted negatives.

Usage: python3 build_pairs.py steps.jsonl negatives.jsonl [--out dpo.jsonl]
"""

import json
import sys
from pathlib import Path


def render_prompt(record: dict) -> str:
    prior = "\n".join(
        f"{i + 1}. {p['tool']}: {p['summary']}"
        for i, p in enumerate(record["prior_steps"])
    ) or "(no prior steps)"
    return (
        f"Task: {record['prompt']}\n\n"
        f"Steps completed so far:\n{prior}\n\n"
        "Reply with STRICT JSON only: {\"tool\": \"<tool name>\", "
        "\"input\": <parameter object>}."
    )


def render_action(action: dict) -> str:
    return json.dumps(action, ensure_ascii=True, sort_keys=True)


def main() -> None:
    argv = sys.argv[1:]
    if len(argv) < 2 or "-h" in argv or "--help" in argv:
        print(__doc__)
        sys.exit(1)
    steps_path, negatives_path = Path(argv[0]), Path(argv[1])
    out = Path("dpo.jsonl")
    if "--out" in argv:
        out = Path(argv[argv.index("--out") + 1])

    steps = {}
    for line in steps_path.read_text().split("\n"):
        if not line.strip():
            continue
        record = json.loads(line)
        steps[(record["task_id"], record["step_index"])] = record
    negatives = [json.loads(line) for line in negatives_path.read_text().split("\n") if line.strip()]

    pairs = []
    skipped = []
    per_mode: dict[str, int] = {}
    for neg in negatives:
        record = steps.get((neg["task_id"], neg["step_index"]))
        if record is None:
            skipped.append(f"{neg['task_id']}#{neg['step_index']}: no source step")
            continue
        chosen = render_action(record["chosen"])
        rejected = render_action(neg["rejected"])
        if chosen == rejected:
            skipped.append(f"{neg['task_id']}#{neg['step_index']}/{neg['failure_mode']}: identical")
            continue
        prompt = render_prompt(record)
        if not prompt.strip():
            skipped.append(f"{neg['task_id']}#{neg['step_index']}: empty prompt")
            continue
        pairs.append({
            "prompt": prompt,
            "chosen": chosen,
            "rejected": rejected,
            "source": "adapt-round1",
            "task_id": record["task_id"],
            "step_index": record["step_index"],
            "failure_mode": neg["failure_mode"],
            "drafting_model": neg.get("drafting_model", "unset"),
        })
        per_mode[neg["failure_mode"]] = per_mode.get(neg["failure_mode"], 0) + 1

    out.write_text(
        "".join(json.dumps(p, ensure_ascii=True) + "\n" for p in pairs)
    )
    print(f"[pairs] {len(pairs)} pairs -> {out}")
    for mode, count in sorted(per_mode.items()):
        print(f"[pairs]   {mode}: {count}")
    for line in skipped[:10]:
        print(f"[pairs] SKIP {line}")
    if len(skipped) > 10:
        print(f"[pairs] SKIP ... {len(skipped) - 10} more")


if __name__ == "__main__":
    main()
