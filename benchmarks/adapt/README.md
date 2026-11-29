# ADAPT line (#389): verified-trajectory flywheel

Round-0 pipeline: harness-gain run → fusion-eval trajectory export →
`fusion-trainer` SFT (LoRA) on the small tier → re-bench small tier on
harness-gain held-out + standard.

## Data path

```
benchmarks/harness-gain/results/<run>/
  ├── summary.json              # per-task rows: resolved, wall, tokens
  └── T<nn>.transcript.jsonl    # session transcripts (CC session JSONL)
        │  bun run benchmarks/adapt/exportTrajectories.ts <runDir> <out.jsonl> [--all]
        ▼
  trajectories.jsonl            # fusion-eval export schema_version=1
  + trajectories.manifest.json  # provenance + dropped-block counts
        │  fusion-trainer: ft datasets from-eval --export <out.jsonl> --output sft.jsonl
        ▼
  sft.jsonl {"messages": [...]}  → ft sft (LoRA on 8B tier)
```

## Known round-0 limitation (loud, by design)

`tool_use` / `tool_result` / thinking blocks are dropped; consecutive
assistant text is merged. The export distills dialogue text, not tool
traces — fusion-trainer's `load_messages` SFT path consumes plain
`{"role","content"}` messages. Tool-trace-aware training needs an upstream
decision (fusion-trainer issue if pursued); the manifest records per-task
dropped-block counts so the loss is measurable, never silent.

## First verified export (2026-11-29)

Run `fusion-code-2026-11-29T01-42-31-628Z` (v0.8.47 validation, 19/20):
19 resolved trajectories exported, schema keys exact-match fusion-eval
`export.py` (`schema_version/task_id/task_type/arm/model/passed/prompt/
messages/final_diff`), no empty prompts/messages. Unresolved T05 excluded
by default (`--all` re-includes with `passed=false`).

## Gates before any training run

1. GPU window approved (training occupies the engine GPU; no bench in
   parallel).
2. Base model for the small tier registered in fusion-mlx.
3. Eval gate: fine-tuned tier scored on harness-gain **held-out** subset
   first (BENCH_HELDOUT=1), standard subset second; a regression vs the
   7/20 8B baseline voids the round.
