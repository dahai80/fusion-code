#!/usr/bin/env python3
"""StopLoss shared library (fusion-code#449).

Windowed tool-step features from a fusion-code stream-json log, a pure
python logistic scorer, and the handcrafted baseline policies used in the
offline eval. Nothing here talks to the network; the watcher and the
eval/dataset scripts both import from this module.

Feature window = the last WINDOW_STEPS assistant tool steps of the run.
"""

import hashlib
import json
from pathlib import Path

WINDOW_STEPS = 6

FEATURE_NAMES = [
    "frac_elapsed",
    "repeat_identical",
    "tool_errors_window",
    "no_edit_streak",
    "turns",
    "seconds_per_turn",
]

EDIT_TOOLS = {"Edit", "Write", "MultiEdit", "NotebookEdit"}


def iter_events(log_path: Path):
    try:
        text = log_path.read_text(errors="replace")
    except OSError:
        return
    for line in text.split("\n"):
        if line.strip():
            try:
                yield json.loads(line)
            except json.JSONDecodeError:
                continue


def _is_l2_manifest(events) -> bool:
    return bool(events) and events[0].get("kind") in (
        "tool_use",
        "tool_result",
        "text",
    )


def l2_to_events(records) -> list[dict]:
    # Adapt L2 manifest records (bounded digests) into the pseudo
    # stream-json event shape the feature extractors already consume.
    # Digests are truncated at 200 chars upstream, so repeat_identical
    # fingerprints key on the digest string — collisions are possible but
    # bounded and only make the monitor MORE conservative, not less.
    events = []
    for record in records:
        kind = record.get("kind")
        if kind == "tool_use":
            events.append({
                "type": "assistant",
                "message": {"content": [{
                    "type": "tool_use",
                    "name": record.get("tool") or "",
                    "input": {"digest": record.get("digest") or ""},
                }]},
            })
        elif kind == "tool_result":
            events.append({
                "type": "user",
                "message": {"content": [{
                    "type": "tool_result",
                    "is_error": bool(record.get("is_error")),
                }]},
            })
    return events


def resolve_feature_source(trial_dir: Path) -> Path | None:
    # L2 manifest preferred (bounded, compact, no full bodies); stream-json
    # fallback for runs before FUSION_CODE_L2_MANIFEST existed.
    l2 = sorted(trial_dir.rglob("fusion-code-events.jsonl"))
    if l2:
        return l2[0]
    stream = sorted(trial_dir.rglob("fusion-code-stream.jsonl"))
    return stream[0] if stream else None


def _assistant_steps(events) -> list[dict]:
    # One entry per assistant message that carries tool_use blocks: the
    # step action is the FIRST tool_use of the message (multi-tool batches
    # are one model decision for stall purposes).
    steps = []
    for event in events:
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


def _action_fingerprint(step: dict) -> str:
    payload = json.dumps(step, sort_keys=True, ensure_ascii=True)
    return hashlib.sha256(payload.encode()).hexdigest()[:16]


def _error_results(events) -> list[bool]:
    # tool_result error flags, in order (stream-json user messages carry
    # tool_result blocks with is_error).
    flags = []
    for event in events:
        if event.get("type") != "user":
            continue
        for block in (event.get("message") or {}).get("content") or []:
            if isinstance(block, dict) and block.get("type") == "tool_result":
                flags.append(bool(block.get("is_error")))
    return flags


def extract_features(log_path: Path, cap_seconds: float, now_seconds: float) -> dict:
    events = list(iter_events(log_path))
    if _is_l2_manifest(events):
        events = l2_to_events(events)
    steps = _assistant_steps(events)
    window = steps[-WINDOW_STEPS:]
    fingerprints = [_action_fingerprint(s) for s in window]

    repeat_identical = 0
    for i in range(1, len(fingerprints)):
        if fingerprints[i] == fingerprints[i - 1]:
            repeat_identical += 1

    errors = _error_results(events)[-WINDOW_STEPS:]
    tool_errors_window = sum(1 for e in errors if e)

    no_edit_streak = 0
    for step in reversed(steps):
        if step["tool"] in EDIT_TOOLS:
            break
        no_edit_streak += 1

    turns = len(steps)
    seconds_per_turn = (now_seconds / turns) if turns else 0.0
    frac_elapsed = (now_seconds / cap_seconds) if cap_seconds > 0 else 0.0
    return {
        "frac_elapsed": min(frac_elapsed, 1.5),
        "repeat_identical": repeat_identical,
        "tool_errors_window": tool_errors_window,
        "no_edit_streak": no_edit_streak,
        "turns": turns,
        "seconds_per_turn": seconds_per_turn,
    }


def score(features: dict, weights: dict) -> float:
    # weights = {"bias": float, "w": {name: float}}. Missing feature keys
    # count 0; unknown weight keys are ignored.
    total = weights.get("bias", 0.0)
    for name in FEATURE_NAMES:
        total += weights.get("w", {}).get(name, 0.0) * features.get(name, 0.0)
    # Numerically stable sigmoid.
    if total >= 0:
        return 1.0 / (1.0 + pow(2.718281828459045, -total))
    exp_t = pow(2.718281828459045, total)
    return exp_t / (1.0 + exp_t)


def fit_weights(samples: list[dict], epochs: int = 300, lr: float = 0.5) -> dict:
    # Pure-python logistic regression on the handcrafted features. Small
    # data (dozens of trials) — no dependency needed.
    weights = {"bias": 0.0, "w": {name: 0.0 for name in FEATURE_NAMES}}
    if not samples:
        return weights
    for _ in range(epochs):
        grad = {"bias": 0.0, "w": {name: 0.0 for name in FEATURE_NAMES}}
        for sample in samples:
            features = sample["features"]
            label = 1.0 if sample["label"] else 0.0
            pred = score(features, weights)
            error = pred - label
            grad["bias"] += error
            for name in FEATURE_NAMES:
                grad["w"][name] += error * features.get(name, 0.0)
        n = len(samples)
        weights["bias"] -= lr * grad["bias"] / n
        for name in FEATURE_NAMES:
            weights["w"][name] -= lr * grad["w"][name] / n
    return weights


# --- Naive baseline policies (offline eval comparators) -------------------
# Each policy returns True (abort) given features + threshold params.


def baseline_always_continue(features: dict, **_) -> bool:
    return False


def baseline_elapsed(features: dict, threshold: float = 0.75, **_) -> bool:
    return features["frac_elapsed"] >= threshold


def baseline_error_count(features: dict, threshold: int = 3, **_) -> bool:
    return features["tool_errors_window"] >= threshold


def baseline_repeat(features: dict, threshold: int = 2, **_) -> bool:
    return features["repeat_identical"] >= threshold


def baseline_no_edit(features: dict, threshold: int = 12, **_) -> bool:
    return features["no_edit_streak"] >= threshold


def baseline_stall(features: dict, **_) -> bool:
    # Composite handcrafted stall heuristic: stalled turn-rate on top of
    # errors OR identical repeats, only meaningful past mid-run.
    return (
        features["frac_elapsed"] >= 0.5
        and (features["repeat_identical"] >= 2 or features["tool_errors_window"] >= 2)
    )


BASELINES = {
    "always_continue": baseline_always_continue,
    "elapsed_075": baseline_elapsed,
    "errors_ge3": baseline_error_count,
    "repeats_ge2": baseline_repeat,
    "no_edit_ge12": baseline_no_edit,
    "stall_composite": baseline_stall,
}
