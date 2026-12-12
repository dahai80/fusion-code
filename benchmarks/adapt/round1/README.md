# Round-1 step-level DPO pipeline (#389)

Round-0 SFT distilled dialogue text only. Round-1 adds step-level
preference pairs targeting the five NAMED failure modes from the
tier-scaling forensics (bench reports r3/r6/r7):

| mode | meaning |
|---|---|
| `tool_call_format` | malformed tool_use / parameter typo |
| `premature_patch` | edit before reading enough context |
| `engine_starvation` | retry-loop: repeat an identical earlier call |
| `scope_miss` | touch a file outside the task scope |
| `wrong_tool` | Bash where Read/Glob suffices |

Recipe: positives alone under-signal (LiteSearch-VL arXiv 2608.29357
pattern) — a 27B model drafts a corrupted variant of each step, and
step-level DPO pairs are built deterministically on top of the round-0
LoRA (`--init-adapter-path`, fusion-trainer #76).

## Steps 1-2 (no GPU window needed)

```
harness-gain run dir
  |  python3 exportSteps.py <runDir> --out steps.jsonl
  v
steps.jsonl        # one record per tool step of RESOLVED tasks
  |  python3 draft_negatives.py steps.jsonl --out negatives.jsonl
  |      (27B via fusion-gateway /v1/messages; --dry-run = no model)
  v
negatives.jsonl    # one drafted negative per (step, failure mode)
  |  python3 build_pairs.py steps.jsonl negatives.jsonl --out dpo.jsonl
  v
dpo.jsonl          # {prompt, chosen, rejected, task_id, step_index,
                   #  failure_mode} — same pair shape as
                   #  `fusion-code trajectory export --format dpo`
```

The pair prompt is the SAME serialized context prefix (task + prior
steps) on both sides; only the action diverges. That is what makes the
pairs step-level rather than trajectory-level.

## Steps 3-4 (GPU window, later)

1. `ft datasets from-eval`-style ingestion of `dpo.jsonl` by
   fusion-trainer, DPO on the round-0 LoRA (`--init-adapter-path`).
2. Eval gate: 8B standard-20 vs the 7/20 baseline first; held-out
   H01-H05 behind `BENCH_HELDOUT=1`; escalation rate per task class.

## First real drafting pass (2026-12-02)

Idle 27B via gateway, `--concurrency 4`, two passes (103 non-JSON
replies recovered on resume): 525/525 drafted — 105 per failure mode
across 17 tasks. `build_pairs.py` produced **510 pairs** (15 skipped:
drafted action identical to chosen — model returned the original step,
pair would be a no-op). Artifacts under `~/.fusion/adapt/round1/`
(steps.jsonl, negatives.jsonl, dpo.jsonl — training data, not
committed). Spot-check: `filepath` param typo (tool_call_format),
`cat` via Bash instead of Glob (wrong_tool), verbatim repeat of the
prior step (engine_starvation).

## Drafting source note

The original round-0 export source run (`fusion-code-2026-11-29T01-42-31`,
19/20) was cleaned under the process-data hygiene rule; the surviving
run `fusion-code-2026-11-28T06-03-35-552Z` (Qwen3.8-27B, 17/20 resolved)
is the drafting source — 105 steps from 17 resolved tasks.
