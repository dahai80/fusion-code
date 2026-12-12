#!/usr/bin/env python3
"""Backfill usage for A20 trials whose result event carries no usage
(cap-killed runs have no result event; fast-fails have empty modelUsage).

Recover cumulative input tokens by summing per-message usage over
assistant events in the agent's stream-json log, then patch
n_input_tokens/n_output_tokens into the trial result.json (idempotent:
only fills empty values).

Usage: python3 -I backfill_usage.py <jobs_dir> [...]
"""

import glob
import json
import sys
from pathlib import Path


def sum_stream_usage(stream_log: Path) -> tuple[int, int]:
    total_in = 0
    total_out = 0
    for line in stream_log.read_text(errors="replace").splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue
        if event.get("type") != "assistant":
            continue
        usage = (event.get("message") or {}).get("usage") or {}
        total_in += usage.get("input_tokens") or 0
        total_out += usage.get("output_tokens") or 0
    return total_in, total_out


def main() -> None:
    patched = 0
    for jobs_dir in sys.argv[1:]:
        for result_path in sorted(glob.glob(f"{jobs_dir}/*/*/result.json")):
            data = json.loads(Path(result_path).read_text())
            if data.get("agent_result", {}).get("n_input_tokens"):
                continue
            logs = sorted(
                Path(result_path).parent.glob("agent/fusion-code-stream.jsonl")
            )
            if not logs:
                continue
            total_in, total_out = sum_stream_usage(logs[0])
            if total_in == 0:
                continue
            agent = data.setdefault("agent_result", {})
            agent["n_input_tokens"] = total_in
            agent["n_output_tokens"] = total_out
            if agent.get("metadata") is None:
                agent["metadata"] = {}
            agent["metadata"]["usage_source"] = "stream-backfill"
            Path(result_path).write_text(json.dumps(data, indent=2) + "\n")
            task = (data.get("task_name") or "?").rsplit("/", 1)[-1]
            print(f"[backfill] {task}: tok_in={total_in} tok_out={total_out}")
            patched += 1
    print(f"[backfill] patched {patched} trials")


if __name__ == "__main__":
    main()
