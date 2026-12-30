# Memory Optimization: Findings and Methodology

Status: in progress. Goal — fusion-code REPL memory usage at or below
claude-code levels for equivalent 10h+ interactive sessions.

## Observed problem (2026-12-29)

Long-lived interactive REPLs reached 2-4GB RSS after 12-13h, while claude
code (same Bun runtime) stayed under 1GB.

### Evidence collected

- `vmmap` on a 4.4GB REPL: physical footprint 2.4GB; native malloc zones
  ~8MB, JS JIT ~30MB, Gigacage ~50MB; the bulk is 132 × 32MB "WebKit
  Malloc" PRV regions (~4.2GB) — JSC/bmalloc blocks. bmalloc does not
  return freed blocks to the OS, so RSS sits at the historical high-water
  mark.
- Synthetic text-churn A/B (600 turns × 1MB via mock SSE server,
  `/usr/bin/time -l` max RSS): `--smol` build 234MB vs non-smol 263MB
  (~11% delta). Text churn does NOT reproduce 4GB — the live 4GB is either
  real live data or high-water from allocation patterns absent from the
  synthetic workload.
- Streaming soak (this repo's `scripts/memory-soak.sh`): peak RSS plateaus
  with turn count (200 turns = 214MB, 500 turns = 224MB, 256KB/turn
  assistant payload). No per-turn leak in the pure streaming path.
- `BUN_JSC_forceRAMSize=134217728` had no effect at that scale.
- Ruled out as live-set hogs:
  - fileHistory backups (`src/utils/fileHistory.ts`) — store only the
    on-disk backup path (`backupFileName`), not content, and are capped at
    `MAX_SNAPSHOTS = 100`.
  - conversation compaction — compaction replaces the in-memory messages
    array (shrink path in `src/utils/messagesSetter.ts`).

### Shipped

- `--smol` baked into release binaries (`scripts/build.ts`, opt-out via
  `FUSION_CODE_NO_SMOL=1`).

### Remaining suspects for the 4GB live set

1. Large tool outputs retained in the conversation (build logs, big file
   reads) — not exercised by the current soak.
2. Subagent/fork fan-out within one process.
3. MCP servers and hooks accumulating buffers.

Next step: extend the soak to a tool-heavy workload (mock server issues
tool_use turns; tools write/read multi-MB files) and re-measure.

## Methodology (this is the part that must survive)

- Measure `physical footprint` (kernel accounting) and peak RSS
  (`/usr/bin/time -l`), never RSS snapshots alone — bmalloc high-water
  makes RSS lie about live data.
- Every hypothesis gets a minimal reproducible experiment before a fix.
- The soak harness (`scripts/memory-soak.ts` + `scripts/memory-soak.sh`)
  is hermetic: own mock server on an ephemeral port, isolated
  `FUSION_CODE_CONFIG_DIR` (no global hooks/settings leak in), MLX-local
  env vars pointing at the mock.
- CI gate (`memory-gate` job in `.github/workflows/ci.yml`): 500-turn soak
  peak RSS must stay under budget. Baseline ~224MB, budget 512MB (2x
  headroom for runner variance — tighten as data accumulates).
- Mock server speaks Anthropic-style `/v1/messages` SSE — that is the path
  the SDK/stream-json client uses; `/v1/chat/completions` is NOT hit in
  this mode (cost one debugging round to learn).
- Runbook for a bloated live REPL: `footprint <pid>` → `vmmap --summary`
  → categorize regions (malloc zones / JIT / Gigacage / bmalloc PRV) →
  reproduce the dominant category in the soak harness before changing any
  code.
