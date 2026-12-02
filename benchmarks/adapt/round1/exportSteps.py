#!/usr/bin/env python3
"""Round-1 step extraction (#389): harness-gain run dir -> tool-step records.

Reads the CC session transcripts of RESOLVED tasks (summary.json
resolved=true) and emits one record per assistant tool step:

  {schema_version, run, task_id, model, step_index, prompt,
   prior_steps: [{tool, summary}], chosen: {tool, input}}

`prior_steps` is the bounded context prefix a DPO pair will condition on;
`chosen` is the actual correct action (the run resolved, so every step is
treated as positive). Tool_result text is not exported (drafting only needs
the action + prefix); keep the file readable.

Usage: python3 exportSteps.py <runDir> [--out steps.jsonl] [--max-prior 8]
"""

import json
import sys
from pathlib import Path

SCHEMA_VERSION = 1
DEFAULT_MAX_PRIOR = 8


def input_summary(tool: str, payload: dict) -> str:
    # One-line digest of a tool_use input for the context prefix. Bounded:
    # commands and paths matter most, long bodies are truncated.
    keys = ("command", "file_path", "pattern", "path", "query", "url")
    for key in keys:
        value = payload.get(key)
        if isinstance(value, str) and value.strip():
            text = value.strip().replace("\n", " ")
            return f"{key}={text[:160]}"
    body = json.dumps(payload, ensure_ascii=True)
    return body[:160]


def extract_steps(run_dir: Path, max_prior: int) -> list[dict]:
    summary = json.loads((run_dir / "summary.json").read_text())
    model = summary.get("model") or "unset"
    run = run_dir.name
    records = []
    for row in summary.get("rows", []):
        if not row.get("resolved"):
            continue
        task_id = row["id"]
        tpath = run_dir / f"{task_id}.transcript.jsonl"
        if not tpath.exists():
            print(f"[WARN] transcript missing for {task_id}, skipping")
            continue
        prompt = ""
        prior: list[dict] = []
        step_index = 0
        for line in tpath.read_text(errors="replace").split("\n"):
            if not line.strip():
                continue
            try:
                obj = json.loads(line)
            except json.JSONDecodeError:
                continue
            message = obj.get("message") or {}
            role = message.get("role")
            content = message.get("content")
            if role == "user" and not prompt:
                if isinstance(content, str) and content.strip():
                    prompt = content
                elif isinstance(content, list):
                    texts = [
                        b.get("text", "")
                        for b in content
                        if isinstance(b, dict) and b.get("type") == "text"
                    ]
                    joined = "\n".join(t for t in texts if t.strip())
                    if joined.strip():
                        prompt = joined
            elif role == "assistant" and isinstance(content, list):
                for block in content:
                    if not (isinstance(block, dict) and block.get("type") == "tool_use"):
                        continue
                    tool = block.get("name") or ""
                    payload = block.get("input") or {}
                    if not tool:
                        continue
                    records.append({
                        "schema_version": SCHEMA_VERSION,
                        "run": run,
                        "task_id": task_id,
                        "model": model,
                        "step_index": step_index,
                        "prompt": prompt,
                        "prior_steps": list(prior[-max_prior:]),
                        "chosen": {"tool": tool, "input": payload},
                    })
                    prior.append({
                        "tool": tool,
                        "summary": input_summary(tool, payload),
                    })
                    step_index += 1
    return records


def main() -> None:
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    run_dir = Path(args[0]) if args else None
    if run_dir is None or not run_dir.is_dir():
        print("usage: exportSteps.py <runDir> [--out steps.jsonl] [--max-prior N]")
        sys.exit(1)
    out = Path("steps.jsonl")
    if "--out" in sys.argv:
        out = Path(sys.argv[sys.argv.index("--out") + 1])
    max_prior = DEFAULT_MAX_PRIOR
    if "--max-prior" in sys.argv:
        max_prior = int(sys.argv[sys.argv.index("--max-prior") + 1])
    records = extract_steps(run_dir, max_prior)
    out.write_text(
        "".join(json.dumps(r, ensure_ascii=True) + "\n" for r in records)
    )
    tasks = len({r["task_id"] for r in records})
    print(f"[exportSteps] {len(records)} steps from {tasks} resolved tasks -> {out}")


if __name__ == "__main__":
    main()
