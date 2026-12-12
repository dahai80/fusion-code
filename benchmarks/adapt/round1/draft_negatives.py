#!/usr/bin/env python3
"""Round-1 negative drafting (#389): steps.jsonl -> negatives.jsonl.

For each tool step, a 27B model drafts a corrupted variant of the chosen
action, one per NAMED failure mode (the five tier-scaling forensics modes):

  tool_call_format  — malformed tool_use / parameter typo
  premature_patch   — edit before reading enough context
  engine_starvation — retry-loop: repeat an identical earlier call
  scope_miss        — touch a file outside the task scope
  wrong_tool        — Bash where Read/Glob suffices

Requests go through the fusion-gateway /v1/messages (Anthropic protocol,
same contract fusion-code uses; engine is never hit directly). The model
must return strict JSON {"tool": str, "input": object}; non-JSON replies
are retried once, then recorded as failed (never silently dropped — the
manifest counts them).

--dry-run validates the pipeline end-to-end without the model: it emits
deterministic placeholder negatives so pair construction and DPO schema
checks can run before a GPU window.

Usage:
  python3 draft_negatives.py steps.jsonl [--out negatives.jsonl]
      [--gateway http://localhost:11432] [--model Qwen3.8-27B-4bit-mtp]
      [--modes m1,m2,...] [--limit N] [--dry-run]
"""

import json
import os
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

DEFAULT_GATEWAY = "http://localhost:11432"
DEFAULT_MODEL = "Qwen3.8-27B-4bit-mtp"

FAILURE_MODES = {
    "tool_call_format": (
        "Rewrite the action so the tool call is subtly malformed: rename a "
        "required parameter (e.g. file_path->filepath), drop a required "
        "field, or wrong-type a value. Keep it plausible at a glance."
    ),
    "premature_patch": (
        "Rewrite the action as a premature patch: an Edit/Write that changes "
        "code based on guessed context, without the Read/Glob/Grep step that "
        "the correct action performs first."
    ),
    "engine_starvation": (
        "Rewrite the action as a stall: repeat verbatim one of the prior "
        "steps' calls (same tool, same arguments) even though it already "
        "ran and produced no new information."
    ),
    "scope_miss": (
        "Rewrite the action so it targets a file outside the task scope "
        "(an unrelated path in the repo), keeping the tool plausible."
    ),
    "wrong_tool": (
        "Rewrite the action using the wrong tool: Bash (cat/ls/grep) where "
        "the correct action uses Read/Glob/Grep, or vice versa."
    ),
}


def build_draft_prompt(record: dict, mode: str) -> str:
    chosen = json.dumps(record["chosen"], ensure_ascii=True)
    prior = json.dumps(record["prior_steps"], ensure_ascii=True)
    instruction = FAILURE_MODES[mode]
    return (
        "You corrupt one agent tool-call step for preference-pair training "
        "data. Given the task, the prior steps, and the CORRECT next action, "
        "rewrite the action according to the failure mode below.\n\n"
        f"Task: {record['prompt']}\n\n"
        f"Prior steps: {prior}\n\n"
        f"Correct next action (do not keep it): {chosen}\n\n"
        f"Failure mode [{mode}]: {instruction}\n\n"
        'Reply with STRICT JSON only: {"tool": "<tool name>", "input": '
        "<parameter object>}. No markdown, no commentary."
    )


def parse_reply(text: str) -> dict | None:
    start = text.find("{")
    end = text.rfind("}")
    if start < 0 or end <= start:
        return None
    try:
        parsed = json.loads(text[start : end + 1])
    except json.JSONDecodeError:
        return None
    if not isinstance(parsed, dict):
        return None
    if not isinstance(parsed.get("tool"), str) or not parsed["tool"]:
        return None
    if not isinstance(parsed.get("input"), dict):
        return None
    return {"tool": parsed["tool"], "input": parsed["input"]}


def call_gateway(gateway: str, model: str, prompt: str, timeout: float) -> str:
    key_path = Path.home() / ".fusion-mlx" / "settings.json"
    api_key = json.loads(key_path.read_text())["auth"]["api_key"]
    body = json.dumps({
        "model": model,
        "max_tokens": 512,
        "temperature": 0.7,
        "messages": [{"role": "user", "content": prompt}],
    }).encode()
    request = urllib.request.Request(
        f"{gateway.rstrip('/')}/v1/messages",
        data=body,
        headers={
            "content-type": "application/json",
            "x-api-key": api_key,
            "anthropic-version": "2023-06-01",
        },
    )
    with urllib.request.urlopen(request, timeout=timeout) as response:
        payload = json.loads(response.read())
    blocks = payload.get("content") or []
    return "".join(
        b.get("text", "") for b in blocks if isinstance(b, dict) and b.get("type") == "text"
    )


def draft_negative(record: dict, mode: str, gateway: str, model: str) -> dict | None:
    chosen = record["chosen"]
    prompt = build_draft_prompt(record, mode)
    for attempt in (1, 2, 3, 4):
        try:
            reply = call_gateway(gateway, model, prompt, timeout=180.0)
        except (urllib.error.URLError, TimeoutError, OSError) as error:
            print(f"[WARN] {record['task_id']}#{record['step_index']}/{mode} "
                  f"request failed (attempt {attempt}): {error}")
            time.sleep(5 * attempt)
            continue
        parsed = parse_reply(reply)
        if parsed is not None:
            if json.dumps(parsed, sort_keys=True) == json.dumps(chosen, sort_keys=True):
                # Copying the correct action is the failure mode of the
                # DRAFTER, not a negative: one retry with an explicit
                # anti-copy instruction, then give up on this pair.
                print(f"[WARN] {record['task_id']}#{record['step_index']}/{mode} "
                      f"drafted identical to chosen (attempt {attempt}), retrying")
                prompt = build_draft_prompt(record, mode) + (
                    "\n\nSTRICT REQUIREMENT: your previous answer repeated the "
                    "correct action verbatim. The corrupted variant MUST differ "
                    "from the correct action in tool name or parameters."
                )
                continue
            return parsed
        print(f"[WARN] {record['task_id']}#{record['step_index']}/{mode} "
              f"non-JSON reply (attempt {attempt})")
    return None


def placeholder_negative(record: dict, mode: str) -> dict:
    # Deterministic dry-run stand-in: visibly invalid action so downstream
    # schema checks run but nothing could be mistaken for real data.
    return {
        "tool": f"DRYRUN_{mode}",
        "input": {"note": "placeholder from --dry-run, not model output"},
    }


def draft_one(record: dict, mode: str, gateway: str, model: str, dry_run: bool) -> dict | None:
    if dry_run:
        rejected = placeholder_negative(record, mode)
    else:
        rejected = draft_negative(record, mode, gateway, model)
    if rejected is None:
        return None
    return {
        "schema_version": 1,
        "task_id": record["task_id"],
        "step_index": record["step_index"],
        "failure_mode": mode,
        "drafting_model": "dry-run" if dry_run else model,
        "gateway": gateway,
        "rejected": rejected,
    }


def main() -> None:
    argv = sys.argv[1:]
    if not argv or "-h" in argv or "--help" in argv:
        print(__doc__)
        sys.exit(1)
    steps_path = Path(argv[0])
    out = Path("negatives.jsonl")
    if "--out" in argv:
        out = Path(argv[argv.index("--out") + 1])
    gateway = DEFAULT_GATEWAY
    if "--gateway" in argv:
        gateway = argv[argv.index("--gateway") + 1]
    model = DEFAULT_MODEL
    if "--model" in argv:
        model = argv[argv.index("--model") + 1]
    modes = list(FAILURE_MODES)
    if "--modes" in argv:
        modes = argv[argv.index("--modes") + 1].split(",")
    limit = None
    if "--limit" in argv:
        limit = int(argv[argv.index("--limit") + 1])
    concurrency = 4
    if "--concurrency" in argv:
        concurrency = int(argv[argv.index("--concurrency") + 1])
    dry_run = "--dry-run" in argv
    resume = "--resume" in argv

    records = [json.loads(line) for line in steps_path.read_text().split("\n") if line.strip()]
    if limit is not None:
        records = records[:limit]
    for mode in modes:
        if mode not in FAILURE_MODES:
            print(f"[ERROR] unknown failure mode: {mode}")
            sys.exit(1)

    # Resume: (task, mode) pairs already in the out file are skipped so a
    # partial pass can be topped up without re-drafting successes —
    # transient gateway refusals should not re-bill 500+ successful calls.
    # Dry-run placeholders are never carried forward: they must be re-drafted
    # with the real model. With --resume the out file is rewritten carrying
    # prior real-model output; without it new results are appended on top.
    done: set[tuple[str, int, str]] = set()
    results = []
    if out.exists():
        for line in out.read_text().split("\n"):
            if not line.strip():
                continue
            prev = json.loads(line)
            if prev.get("drafting_model") == "dry-run":
                continue
            done.add((prev["task_id"], prev["step_index"], prev["failure_mode"]))
            if resume:
                results.append(prev)
    jobs = [
        (record, mode)
        for record in records
        for mode in modes
        if (record["task_id"], record["step_index"], mode) not in done
    ]
    print(f"[draft] {len(jobs)} jobs to run ({len(done)} already done)")


    results = []
    if resume and out.exists():
        for line in out.read_text().split("\n"):
            if not line.strip():
                continue
            prev = json.loads(line)
            if prev.get("drafting_model") == "dry-run":
                continue
            results.append(prev)
            done.add((prev["task_id"], prev["step_index"], prev["failure_mode"]))
    failed = 0
    if concurrency <= 1 or dry_run:
        for record, mode in jobs:
            negative = draft_one(record, mode, gateway, model, dry_run)
            if negative is None:
                failed += 1
            else:
                results.append(negative)
    else:
        from concurrent.futures import ThreadPoolExecutor

        with ThreadPoolExecutor(max_workers=concurrency) as pool:
            futures = [
                pool.submit(draft_one, record, mode, gateway, model, dry_run)
                for record, mode in jobs
            ]
            for future in futures:
                negative = future.result()
                if negative is None:
                    failed += 1
                else:
                    results.append(negative)
    if results:
        with open(out, "w" if resume else "a") as handle:
            for negative in results:
                handle.write(json.dumps(negative, ensure_ascii=True) + "\n")
    print(f"[draft] +{len(results)} negatives -> {out} (failed drafts: {failed})")


if __name__ == "__main__":
    main()
