---
doc_id: fusion-code/code-mode-design
product: fusion-code
class: app
doc_type: guide
title: { zh: "Code Mode 设计说明：REPL 编排工具调用", en: "Code Mode design: REPL-orchestrated tool calls" }
entry: guided-ui
audience: maintainer
status: draft
version: 2
updated: 2026-12-02
owner: "@dahai"
source_of_truth:
    - docs/research/code-mode-design.md
---

# Code Mode design notes for fusion-code — 2026-12-01

Status: DESIGN (no implementation). Feeds the bench-gated spike described
in bench report #9 §5. Reference: Claude Code Code Mode docs
(https://code.fusion-code.com/docs/en/code-mode, experimental v2.1.323+),
Cloudflare Code Mode (2025-09), Anthropic "code execution with MCP"
(2025-11) — same pattern family.

## 1. What Code Mode is

Instead of one JSON tool call per model turn, the model writes JavaScript
that makes several tool calls in one step:

```javascript
const files = await $`rg -l "function retryPolicy" src`.text();
const target = files.trim().split("\n")[0];
await edit(target, "maxAttempts: 3", "maxAttempts: 5");
({ edited: target, tests: $`npm test -- retryPolicy`.nothrow() });
```

A `REPL` tool executes the code in-session; only the last expression's
value returns to the model's context. Intermediate results (full file
listings, large command output) stay inside the code's scope.

Value: fewer round-trips, fewer tokens in context, parallel calls in one
step, filtered results before the model reads them.

## 2. Requirements on fusion-code

### 2.1 Tool surface as a JS API tree

- Every tool needs a callable JS binding: shell (`$` tagged template),
  file tools (`read`, `write`, `edit`), search, plus MCP tools mapped
  into namespaced objects.
- API tree must be exposed to the model WITHOUT loading schemas into
  context — a generated `.d.ts`-style surface (or compact summary) that
  the model reads on demand, mirroring the schema-not-in-context trick.
- Binding layer is mechanical and can be code-generated from the existing
  tool registry (single source of truth; Rule 5: decide with code, not
  tokens).

### 2.2 REPL execution tool

- New internal tool `REPL` whose input is the code string; runs in the
  session's runtime with: 10-minute foreground cap, background mode for
  long builds (upstream: 2h), stop/`Esc` semantics, per-call timeouts.
- Runtime isolation: upstream runs JS outside the sandbox (shell calls
  inside it ARE sandboxed). For us the first version can run the loop
  with the same trust level as the existing agent loop (bench runs
  already use `--dangerously-skip-permissions`); sandbox parity is a
  later hardening item, not a spike blocker.
- Session resume: code-scoped variables die between executions; the
  model must be told this up front (upstream ships exactly that note on
  resume).

### 2.3 Permission model (the hard part)

- Auto mode upstream: a classifier reviews the WHOLE code block before
  it runs, not each call; runtime values (paths from search output) are
  invisible to it, so per-call rules and hooks still apply under the
  tool's usual name.
- Implication for fusion-code: keep per-call `PreToolUse` hook dispatch
  for calls made inside code (already per-call), add a code-granularity
  classifier path, and honor `deny`/`ask` rules at both levels.
- Distinguishing feature to preserve: `PostToolUse` can redact the code's
  returned value (the only part that reaches the model).

### 2.4 Observability

- Upstream marks calls made from code with `tool_use_id` prefixes
  (`repl_` / `toolu_cc_`) and per-call OTEL spans under the tool's usual
  name. For fusion-code: same shape — calls from code must be
  distinguishable in transcripts and usage accounting (token recording
  shipped earlier this cycle must not double-count REPL overhead).

### 2.5 Failure modes upstream already hit (learn from their changelog)

- Silent skipping of calls with >4096-item input lists; freezes on large
  typed arrays — validate/size-guard REPL inputs.
- Stale tool descriptions after mode/settings changes — regenerate the
  API surface on settings change.
- Resume semantics ("your earlier script variables are gone") must be
  explicit.
- Subagents in Code Mode losing long-running commands — background
  hand-off needs explicit status events.

## 3. Requirements on fusion-mlx

- Form factor shifts: fewer requests, longer ones, more parallel tool
  bursts inside one turn. Single-user Metal engine: throughput during
  long generations matters more than request-switch latency.
- Spec-decode interplay (27B + Qwen3.5-4B suffix): code is
  higher-entropy text than chat; watch acceptance rates if BENCH_CODE_MODE
  runs on the 27B (ties into fusion-mlx#1776 telemetry ask).
- Prompt-cache behavior: the API tree summary adds a stable prefix block
  — verify prefix cache hits across turns (prefix cache exists; #1802
  pin issue is orthogonal but lands in the same window).

## 4. Requirement on the LLM (the binding constraint)

- Compositional code generation, reading a `.d.ts`-style API tree without
  schema-in-context, and self-debugging a failed script — these are
  capability asks our 27B may not meet. Expectation: small models lose
  more to broken scripts than they save in tokens.
- This is the spike's hypothesis to falsify, and a candidate ADAPT
  round-1 training target (successful REPL scripts as verified
  trajectories; failure loops oversampled per #389 RL note).

## 5. Spike plan (bench-gated)

1. Precondition: A20 baseline lands (report #8 §5).
2. Implement minimal REPL path behind `BENCH_CODE_MODE=1`:
   code-gen JS tool bindings from the registry + `REPL` tool + per-call
   hook dispatch from code + transcript marking. No sandbox, no
   classifier (bench runs skip permissions anyway).
3. Run fix-git (S1 task) with and without the flag; compare turns, wall,
   tokens, resolve. Single-task delta, not a score claim.
4. Decision gate: only if the 27B completes ≥1 scripted flow without
   harness bailout does Code Mode graduate from spike to roadmap item;
   otherwise it becomes an LLM-capability data point feeding the
   training line instead.

## 6. Non-goals for the spike

- MCP tool mapping, sandbox parity, background code, subagent-in-code,
  permission classifier — all deferred; each is a separate PR with its
  own gate.

## 7. Round-2 direction: persistent REPL kernel (added 2026-12-02)

POC status first (v0.8.67+): REPLTool ships behind REPL mode /
BENCH_CODE_MODE=1 — JS snippet makes several tool calls, last expression
returns. Verified on 27B: a count task solved in 2 REPL calls, read+edit
flow green. State is code-scoped: variables die between REPL calls, and
the prompt says so.

Scroll ("Context as an Environment", arXiv 2608.21690) argues actions and
session memory converge on one mechanism: an append-only event log plus a
persistent kernel whose variables outlive a single code block. fusion-code
already holds the log half (transcripts + L2 event manifest, #462); the
missing half is cross-call state in REPLTool.

### 7.1 What persistence buys

- Expensive intermediate results (glob listings, file reads, test output)
  survive across calls: the model re-references them by name instead of
  re-running or re-pasting.
- Multi-step tasks stop paying the re-discovery tax every call — on the
  27B this is the dominant token cost after the first turn.
- Same principle as Rule 5: state lives in the runtime, not re-derived
  from context each turn.

### 7.2 Minimal design (keep it boring)

- REPLTool keeps one `vm.Script`-based context per session instead of a
  fresh one per call. Explicit, serialized execution (REPL calls are
  already sequential); no worker pool.
- Session lifecycle: context created at session start, dropped on
  `/clear`, compact, or session resume (matches upstream "your earlier
  script variables are gone" note — keep the prompt warning).
- Size guard: cap total retained binding size (e.g. 1 MB); on overflow,
  drop oldest non-function bindings and log. Prevents the upstream
  freeze-on-large-typed-arrays class of failure.
- Observability: tool calls made from a later code block keep the same
  `repl_` marking — no new telemetry surface.
- No security change: trust level identical to the current POC.

### 7.3 Gate

Same shape as the §5 spike gate: 27B must show a measured delta (fewer
repeat reads / lower tokens on a multi-step task) before persistence
replaces the current stateless default. If the model cannot exploit
named state, persistence is dead weight and stays flag-gated.

Related: Folio L1/L2/L3 folding (2611.16627) for what views over the
event log can look like; CodeMem (2512.15813) for distilling recurring
REPL workflows once persistence lands.
