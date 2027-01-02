---
doc_id: fusion-code/changelog
product: fusion-code
class: app
entry: guided-ui
doc_type: changelog
title: { zh: "变更日志", en: "Changelog" }
audience: engineer
status: draft
version: 0.8.117
updated: 2027-01-02
owner: "@dahai"
source_of_truth:
  - CHANGELOG.md
---

# Changelog

All notable changes to fusion-code are documented here.

## Unreleased

## 0.8.117 - 2027-01-02

### Fixed

- Organization workspace discovery hardening (PR #615): workspace identifiers share the repository_id 128-character cap — oversized query selectors return 400 and oversized grant entries fail the whole policy closed (503)
- Grants files are trust inputs: symlinked or world-writable files fail closed (503), so a swapped or rewritten file can never silently widen authorization (PR #615)
- Login success is always answered with a literal 200; Identity's other 2xx statuses made valid logins look like failures (PR #615)
- Repository discovery resolves through `API_BASE` like the workspaces route — the absolute `/api` path 404s behind the gateway shell embed (PR #615)
- Workspace picker polling stops in guest/denied states instead of re-requesting every ten seconds; live lists keep refreshing and transient outages keep retrying (PR #615)

## 0.8.116 - 2027-01-02

### Added

- Server-side read-only organization workspace discovery authorization (FP-012, PR #610) and workspace repository discovery in the Desktop picker (FP-008, PR #613): identity always derives from the session bearer, gateway-stamped identity headers are exempted from selector-header denials, stale in-flight requests are invalidated

### Fixed

- TB2 adapter classifies `error_tool_error_loop` as a bounded terminal outcome, records process evidence when the outer timeout cancels the agent, and raises the verifier timeout multiplier 2→4 (PR #614)

## 0.8.115 - 2027-01-01

Version bump only (PR #606).

## 0.8.114 - 2026-12-31

### Added

- Ink render probe for idle-CPU diagnostics (PR #600)

### Fixed

- SSE usage translation preserves cache token fields (PR #601)
- React production-mode fix landed on main (PR #603)

## 0.8.113 - 2026-12-30

### Added

- Web GUI aligned to the Codex desktop spec: project tree sidebar, hero home, Rose Pine light theme, spec-exact composer/tick rail geometry, permission + usage popovers (§08/§19)

### Fixed

- Memory: full GC at the turn boundary collapses the RSS ratchet ~10x; memory-soak works with GNU time on Linux
- API: Bun raw fetch connection errors are retried instead of fatally aborting

## 0.8.112 - 2026-12-29

### Added

- fusion-code-desktop macOS shell (Tauri) with full macOS UI redesign (PR #598)

## 0.8.111 - 2026-12-29

### Fixed

- Recover prompt-too-long turns and raise 529 patience, extended to loopback endpoints; compact preemptively on a blocking limit (PRs #595, #596)
- Fail fast on quota-exhausted 429s instead of mislabeling them as repeated 529s (PR #597)

## 0.8.110 - 2026-12-29

### Added

- CODE-01 unattended-run kernel: plan gate, fingerprints, durable ledger, scope + secrets gates (PR #587)
- PreToolUse hook fail-closed crash policy and arch-gate reference hook (PR #591)
- `xhigh` effort level plus the ability to open `/effort` during a running query (PR #592)

### Fixed

- API-error terminal turns are classified as `error_during_execution` (PR #588)
- Batch-order test pollution in query suites; lazy MLX gateway URL (PR #589)
- MultiEdit error renderer no longer crashes the TUI on a bare string (PR #593)
- Compact drops the input head instead of crushing the output budget to 2048 (PR #594)

### Changed

- Relicensed to Apache 2.0 and removed all claude-brand strings from source and binary (PRs #584, #586); README intro gained a search-keyword summary line (PR #585)

## 0.8.109 - 2026-12-26

### Fixed

- TB2 failure-contract miner landed: deterministic TraceGym-style mining of retry-loop / recurring-test / no-verify-before-end contracts from recorded traces, with gate-A practicability audit and task synthesis (PR #578)

### Test

- End-to-end regression pin for the MLX intercepted-stream usage contract (#580): a terminal usage chunk on the internal chat/completions SSE must surface as `message_delta` usage through the intercepted `/v1/messages` path; the zero-usage degraded case is documented. Root cause of the transcript `output_tokens: 0` symptom is upstream (fusion-gateway#956) (PR #582)

## 0.8.108 - 2026-12-23

### Fixed

- A deadline abort that throws inside the model-stream generator is now classified as the bounded `max_duration` outcome instead of a generic `error_during_execution`, so terminal results keep `error_max_duration` with cumulative usage and exact model identity (PR #577)
- Persistent stream-json sessions now abort remaining background work when a bounded terminal outcome (`error_max_duration` / `error_max_turns`) arrives; output close stays gated on one-shot input close so persistent sessions keep their stream open (PR #577)
- TB2 verifier shell no longer produces `http://http://...` when an explicit `http://` Ubuntu mirror override is supplied (PR #577)
- Invalid `"warning"` diagnostic log level in the shutdown failsafe path replaced with the valid `"warn"` level; this was a pre-existing `tsc` error on main (PR #577)

### Changed

- All 38 outstanding Biome lint warnings cleared (unused imports/variables, template literals, literal keys, optional chains, non-null assertions, explicit `any` in a test); lint is now zero-warning (PR #577)

## 0.8.107 - 2026-12-21

### Fixed

- Local MLX streaming request paths (`streamFusionMlx` and the `/v1/messages` interception path) now set `stream_options: { include_usage: true }`, so successful agent tasks report real terminal `output_tokens` instead of `0` (PR #574, closes #572)
- No token estimation or synthesis was added: missing terminal usage remains distinguishable from real usage (PR #574)
- Trajectory exports (SFT/GRPO/DPO) preserve user-role `tool_result` observations between actions instead of silently dropping them (PR #573)
- TB2 A20 runner no longer replaces the operator-managed `~/.local/bin/fusion-code` binary — it uses a worktree-local `dist/fusion-code` — and the engine foreign-traffic watcher excludes the selected model (PR #573)
## 0.8.106 - 2026-12-21

### Fixed

- MLX health probe budget is now `FUSION_MLX_HEALTH_TIMEOUT_MS` (clamped 1000-120000ms, default raised 3000 -> 10000): a healthy local gateway whose `/v1/models` catalog answers in ~3s no longer blocks every local-model request (PR #570, closes #569)
- Preflight failures surface their cause in the thrown error — HTTP status for non-2xx catalog responses, original fetch error for timeouts — instead of only an opt-in debug log (PR #570)

## 0.8.105 - 2026-12-21

### Fixed

- Remote task dispatch now POSIX single-quote escapes remote paths, executable, and prompts so `$(...)` and other shell content in a prompt stays literal on the remote host (PR #567)
- Batch workbench: terminal run events buffered before subscription now complete the task (older manual-run events are ignored via turn_started matching); subscriptions are removed when tasks finish or batches are cancelled (PR #567)
- Cancelling a batch now cancels active model runs through the real runner cancellation interface, including runs whose `startRun()` resolves after cancellation, without overwriting persisted cancelled state (PR #567)
- Registry CLI tests mock only a handler adapter (`cli/handlers/pluginRegistry.ts`), preventing Bun process-global module mocks from replacing the real shared registry service in later test files (PR #567)

### Tests

- 92 web tests, 1,404 root tests (`src/__tests__/ --isolate`), real-runner cancel integration test proves `cancelBatch()` terminates the mock kernel process

## 0.8.104 - 2026-12-20

### Added

- Batch-parallel workbench in the web module (epic #531 P2-2): fan a task list out to isolated-worktree sessions with a concurrency cap (max parallel 1-8, default 3), per-task live state, session links, and cancel. New `#/batches` page + `GET/POST /api/batches`, `GET /api/batches/:id`, `POST /api/batches/:id/cancel` (PR #565)

### Fixed

- Web lint debt cleared so `bun run lint` is green: `delete process.env` -> `Reflect.deleteProperty` in tests, format/import fixes, documented intentional dependency in Composer auto-grow (PR #565)

## 0.8.103 - 2026-12-20

### Added

- Delivery gate phase 2 (#543, #562): with `delivery_gate.mode = tests+autotest`, UI-facing changes are verified headlessly via the `fusion-autotest verify` CLI after the tests leg passes; failures block the turn with failing checks + screenshot evidence, missing CLI fails visibly.
## 0.8.102 - 2026-12-20

### Fixed

- Resolve plugins from installed metadata when no marketplace checkout exists (#554, #560): registry-installed plugins record their original immutable source in `installed_plugins.json` at install time, and the plugin loader falls back to that record when neither the marketplace catalog nor the cached lookup resolves the plugin. Enterprise-policy guard still runs first; unverifiable sources stay fail-closed.

## 0.8.101 - 2026-12-20

### Fixed

- Deferred-minors cleanup from the registry-install review (#555/#531): a successful `plugin install --registry` can no longer fall through to the legacy marketplace installer; installing from the stale cached registry index now discloses "(registry index from local cache)" in the result; a failed rollback settings write is surfaced in the install error instead of failing silently; archive `source.rootDir` from untrusted registry JSON must be a safe relative path (no absolute, traversal, or control characters).
- Removed two dead MCP-service imports flagged by the lint gate (`useManageMCPConnections`).

## 0.8.100 - 2026-12-19

### Added

- **Integrity-pinned direct registry plugin installation (#531 P2 item 1)**: `plugin discover [query]` and `plugin preview <name>` commands; `plugin install <name> --registry [--scope=user|project|local]` installs from the official registry with mandatory immutable pins — git/github/git-subdir sources require a full 40-char commit SHA, archive sources require a canonical `source.sha256` (a top-level registry sha256 never substitutes). Discovery is loose best-effort with stale-cache fallback; explicit install is strict fail-visible with no fallback to an empty result. Preview labels registry declarations as untrusted; install validates the downloaded manifest rather than trusting registry metadata.

### Fixed

- Remote-source plugin roots were never seeded into the dependency map during install, causing silent no-op success for registry/direct installs.
- Plugin settings are now rolled back when plugin materialization fails mid-closure, so a failed install leaves no enabled-but-missing entries.

## 0.8.99 - 2026-12-19

### Added

- Standing quality-bar setup (#550): a SHA256-pinned 35-task coding subset, exact evaluator commands, independent result schema, fail-closed collection and same-ruler comparisons with paired intervals.
- Quality-bar contract tests run in CI; synthetic tests do not claim a live model-quality baseline.

### Fixed

- TB2 and harness-gain evidence now records process exits, exact stream model identity, execution outcomes and isolated source/output identity. Contradictory, stale, partial or malformed evidence fails closed (#550).
- Engine-recovery and branch retries preserve initial artifacts and aggregate their wall time, tokens and retry provenance (#550).

## 0.8.98 - 2026-12-19

### Fixed

- Test and checkpoint maintenance timeouts: import REPLTool directly, load client transport only after lightweight provider rejection, read checkpoint refs and metadata in one Git invocation (#549).
- Teammate mailbox writers use jittered lock retries with a three-second bounded wait, avoiding synchronized polling under contention (#549).

## 0.8.97 - 2026-12-15

### Fixed

- harness-gain reads the current top-level fusion-mlx engine API key while retaining the legacy nested fallback (#546).
- Auxiliary MLX clients in harness-gain use the selected benchmark model instead of loading a second, larger registry model (#546).

## 0.8.96 - 2026-12-14

### Added

- **Delivery gate (#543 phase 1)**: automatic post-edit verification — after user Stop hooks pass on a turn with edits pending verification, the repo's test command is detected (package.json via npm/pnpm/yarn/bun runner lockfiles, pyproject.toml, Cargo.toml, Makefile) and run; failure blocks the turn with structured feedback (command, exit code, duration, output tail) so the agent fixes it before stopping. Gate results are recorded to `~/.fusion-code/delivery-gate/gate-<date>.jsonl` and `fusion_delivery_gate_result` analytics.
- **`deliveryGate` settings section**: `mode: off | tests | tests+autotest` (default `tests`), `timeoutSeconds` (default 300), `maxConsecutiveBlocks` (default 3); env override `FUSION_CODE_DELIVERY_GATE=off|tests|tests+autotest`. `tests+autotest` currently runs the tests leg only and emits a one-time notice — the fusion-autotest leg is pending a headless single-shot CLI upstream.

### Fixed

- t17 fixture verify() test timeout under full-suite load (pytest cold start)

## 0.8.95 - 2026-12-13

### Added

- **P1-6 /rewind combo (#539, part of #531)**: /rewind N restores the working tree to the anchor turn's checkpoint in addition to truncating the conversation; conversation-only fallback outside git repos

### Changed

- **P1-7 capability seam production consumers (#537, part of #531)**: queryModel + toolToAPISchema read ctx.llm via the seam (beta-header gating, thinking selection, strict-tool gating); seams widened to accept a llm-only structural subset; MLX branch of createLlmCapability memoized
- **P1-9 memory pipeline graduation (#540, part of #531)**: fusion_moth_copse defaults ON via unified isMemoryCopseEnabled() (recall prefetch, index mode, auto-extract work without GrowthBook config); FUSION_CODE_MEMORY_LEGACY=1 escape hatch; [[memory-name]] linking convention in memory prompts
- **P1-10 /security-review skill (#541, part of #531)**: bundled adversarial security-review skill (injection, credentials, subprocess/sandbox, web sinks, supply chain)

### Fixed

- checkpoint ring test timeout under full-suite load (#539 follow-up)

## 0.8.94 - 2026-12-13

- **P1-10 /security-review skill (#531)**: bundled adversarial security-review skill (injection, credential handling, subprocess/sandbox escapes, web sinks, supply chain) with severity-honest verdicts; complements the existing /code-review and /simplify skills
- **P1-9 memory pipeline graduation (#531)**: the `fusion_moth_copse` GrowthBook gate now defaults ON — memory recall prefetch (per-query relevant-memory injection), MEMORY.md index mode and auto-extract work without a served GrowthBook config; `FUSION_CODE_MEMORY_LEGACY=1` restores the old default-off. Memory prompts document the [[memory-name]] linking convention. P1-6 checkpoint: /rewind N now restores conversation + working tree (PR 2/3, #539)

## 0.8.94 - 2026-12-13

### Changed

- **P0-1 green CI baseline (#532, part of #531)**: 19 test failures fixed (rg->grep fallback in ctx.fs, process-group kill in ctx.exec timeout, import-cycle TDZs in tool constants, bun mock.module leak replaced with DI in autoCollect, bun test now runs --isolate), 15 lint errors fixed — bun run check exits 0
- **P0-3 workflow runtime graduation (#534, part of #531)**: Workflow tool (agent()/parallel()/pipeline()/phase()) ships in the standard build; FUSION_WORKFLOW_RUNTIME_ENABLED defaults ON (=0 opts out)
- **P0-4 stream resume graduation (#535, part of #531)**: MLX mid-generation drops reconnect via Last-Event-ID instead of restarting the turn; FUSION_CODE_STREAM_RESUME_ENABLED=0|false opts out (was opt-in =1)
- **P0-2 de-brand regression guard (#533, part of #531)**: scripts/check-brand.ts wired into bun run check — comment-stripping scanner, protocol/external-contract allowlist, ratchet baseline (222 entries, new brand residue fails CI); residue fixed while calibrating (tmp prefixes, CLAUDE_AI_* constants, permission-pattern names, remaining user-visible copy)

## 0.8.93 - 2026-12-12

- stream resume graduation (P0-4, #531): MLX mid-generation drop now reconnects via Last-Event-ID instead of restarting the turn; `FUSION_CODE_STREAM_RESUME_ENABLED=0|false` opts out (was opt-in `=1`)
- workflow runtime graduation (P0-3, #531): `feature("WORKFLOW_SCRIPTS")` enters the default build and `FUSION_WORKFLOW_RUNTIME_ENABLED` defaults ON (`=0` opts out) — the Workflow tool (agent()/parallel()/pipeline()/phase()) no longer requires dev-full builds or env opt-in

### Fixed

- test: green CI baseline (P0-1, #532) — 19 failures fixed (rg fallback in ctx.fs, process-group kill in ctx.exec, import-cycle TDZs, mock.module leak -> DI, --isolate), 15 lint errors fixed

## 0.8.93 - 2026-12-12

### Changed

- debrand: residue sweep 3 (#528, part of #516) — identifiers (ClaudeError->FusionCodeError, InterClaudeMessageResult->InterAgentMessageResult, claudeOrange->heatOrange, filterClaudeAliases family->*Legacy*), tmux socket prefix claude-* -> fusion-code-*, auth token source literal "claude.ai" -> "fusion.ai", availability enum claude-ai -> fusion-ai, /mcp dormant scope labels -> "FusionAI (legacy)", analytics values (fusion_init entrypoint, agent_got_blocked, fusion_voice, fusion_md_size), model-facing prompts (init/remember/skillify/SessionMemory/PromptSuggestion/verificationAgent), ModelPicker effort color "claude" -> theme key "brand", bedrock id prefix -> fusion., fusionCodeHints accepts <fusion-code-hint /> alongside legacy <claude-code-hint />, removed disabled claudeInChromeGate stub

## 0.8.92 - 2026-12-12

### Changed

- debrand: execute all 6 decision items of #516 (#526) — **breaking for upstream-format integrations**:
  - env surface is FUSION_* only (clean cut): CLAUDE_JOB_DIR→FUSION_JOB_DIR, CLAUDE_AGENT_SDK_*→FUSION_AGENT_SDK_*, CLAUDE_ENV_FILE→FUSION_ENV_FILE, CLAUDECODE=1→FUSIONCODE=1, CLAUDE_PROJECT_DIR→FUSION_PROJECT_DIR, CLAUDE_PLUGIN_ROOT/DATA/OPTION_*→FUSION_PLUGIN_*, ${CLAUDE_SKILL_DIR}/${CLAUDE_SESSION_ID}→${FUSION_SKILL_DIR}/${FUSION_SESSION_ID} (~81 sites)
  - wire headers renamed: X-Fusion-Code-Session-Id, x-fusion-remote-{container,session}-id, X-Fusion-Code-Ide-Authorization, MCP progress metadata fusioncode/toolUseId
  - VS Code extension id fusion.fusion-code[-internal]; macOS bundle com.fusion.fusion-code.cli-no-window
  - plugin marketplace official org is now github.com/fusion (OFFICIAL_GITHUB_ORG)
  - claude.ai MCP connector pipeline removed end-to-end (catalog stub, two-phase loading, lazy dedup, bounded wait, -p fetch, prefetch merge, proxy fetch, claude.ai connectivity notifications); fusionai-proxy/fusionai remain as dormant output-only type labels
  - bundled skill internal refs renamed (#fusion-code-feedback, fusion-code process names/examples) — real Slack channel TBD

## 0.8.91 - 2026-12-12

### Added

- query: honest unverified terminal — when the verify-before-report nudge is exhausted but edits are still pending verification or the last test run failed, -p runs on local MLX return reason=unverified instead of completed (#520)

### Changed

- bench: tb2 external agent forwards FUSION_MLX_TEMPERATURE/TOP_P, warmup/stream-idle timeout and sseStream budget knobs (#519)
- bench: round-1 draft_negatives keeps main's always-on top-up (append + done-dedup + concurrency) and adds dry-run placeholder re-drafting + --resume full-rewrite semantics (#522)

### Fixed

- debrand: P2 user-visible residue cleanup (#524, part of #516) — remaining ~25 user-visible "Claude" strings -> "Fusion Code" (plan-mode dialogs, permission requests, hooks menus, LogSelector, agent wizard, onboarding, web-search prompt, image notices, tips), MCP clientInfo over the wire now name=fusion-code / "Fusion-Code agentic coding tool", /tmp/claude -> /tmp/fusion-code, tempfile prefix fusion-prompt, config error copy, stale "Anthropic Console key" status notice, dead ANTHROPIC_FOUNDRY_* /status reads removed, web server missingAuthEnv FUSION_*-only
- docs: small-model tool-calling research consolidated — 32B compact-tier bench report, edit-tool ACI shape survey (§6b), per-model native tool-call format notes, round-1 hard-negative DPO addendum + corrected pair counts (#521, #523)

## 0.8.90 - 2026-12-11

### Fixes

- debrand: P0 user-visible residue cleanup (#517, part of #516) — ~30 command hints now say fusion-code (mcp/auth/--remote/--debug/resume/auto-mode/plugin/server/ssh), Linux managed-settings path /etc/claude-code -> /etc/fusion-code, permission dialog copy family de-branded ("Fusion Code requested permissions to use"), logout//status copy no longer claims an Anthropic account, sandbox deps tab drops impossible upstream npm install hint, SendMessageTool Remote Control copy no longer references Anthropic's servers

## 0.8.89 - 2026-12-09

### Tests

- efficiency: seam stream-level and query wiring coverage (#514, closes #512) — streamViaSeam dispatch-rejection/dispatch-failure/success-settlement/default-off passthrough tests over a real local Bun.serve (no mock.module: bun's mock registry is process-global and leaks across test files); query.ts verify-before-report block extracted to services/efficiency/wiring.ts so tests execute the real call-site code (failed-test exit code, edits-pending, attribution-off no-op)

## 0.8.88 - 2026-12-09

### Tests

- efficiency: runtime test coverage for the efficiency consumer (#510, closes #509) — production parseIdentity tested directly (identityTestBridge deleted, fail-open contract asserted), seam hook paths (default-off passthrough, budget reduce/reject, captureEfficiencyUsage cache split, settle settled/incomplete), transition window latch, break report, NDJSON sink assertions via tmpdir FUSION_CODE_EFFICIENCY_SINK; verification records now carry raw exit_code + diff_stat (lastTestExitCode extracted, wired from the query loop); resetEfficiencyStateForTests for the env-gated singleton (48 efficiency tests total)

## 0.8.87 - 2026-12-08

### Features

- efficiency: RFC-012 stage 1b CLI consumer (#507, closes #506) — TraceRecord.metrics@1.1 contract port (computeUsageMetrics, SettlementLedger, migrateBudgetName), TaskBudgetLedger reserve/settle with replay-idempotent settlement, TurnWasteTracker, record-only WARN_COMPACT/DEGRADE/CIRCUIT_BREAK transitions, FUSION_TASK_IDENTITY activation (default-off), seam pre-dispatch budget plan + final-frame settlement, break report with partial diff on budget exhaustion, verification outcome evidence, shared fixture machine-asserted (35 new tests)

## 0.8.86 - 2026-12-07

- **Fix (#504, closes #503)**: `encodeStreamToMessagesSSE` stream timeout env-overridable — `FUSION_CODE_MLX_STREAM_TIMEOUT_MS` (default 300000, 0 disables watchdog, invalid falls back); error message reports effective value; unblocks slow first tokens under engine contention (fusion-bench#91)
- **Feature (#502)**: tb2 external agent forwards `FUSION_MLX_TEMPERATURE`/`FUSION_MLX_TOP_P` when set (round-3 seed-sweep enabler, unset = byte-identical)

## 0.8.85 - 2026-12-06

- **Fix (#499)**: replace stale CLAUDE.md references left from de-brand (test-scenarios.sh scenario 08, FUSION.rules.example priority list) — now FUSION.md / FUSION.local.md; .gitignore guard kept
- **Feature (#500)**: bench branch retry (`BENCH_BRANCH_RETRY=1`) — one annotated in-run retry from the failed tree (#472 item 2), `BENCH_BRANCH_NOTES` hard-negative annotations, off by default

## 0.8.84 - 2026-12-06

- **Fix (#496)**: query loop classifies API-error turn ends as `{ reason: "api_error" }` instead of `"completed"` (Terminal union, `src/query/transitions.ts`) — honest terminal taxonomy for downstream consumers
- **Feat (#497)**: unverified terminal `{ reason: "unverified" }` when the verify-before-report nudge is exhausted and edits remain unverified / last test failed; `fusion_unverified_terminal` analytics event
- **Feature (#494)**: #472 procedural guidelines injection gate (`FUSION_CODE_GUIDELINES`, env-gated byte-identical default, probe-valid only, 40-line cap)

## 0.8.83 - 2026-12-05

- **Fix (#492)**: clamp MLX `max_tokens` to the engine-declared `max_output_tokens` at all 3 chat body-build sites — unclamped 64000 harness default 400'd (`context_length_exceeded`) every request on small-context models (Qwen3-8B: context 40960 / max out 8192); caps probe cached, size-heuristic fallback when engine unreachable
- **Bench (#484/#487/#488/#489/#490)**: #472/#389 round-2/3 miner family — DeLoop loop-pair miner, procedural-guideline miner + `--probe` staleness layer, PEEK orientation-map miner; `FUSION_CODE_ADAPTERS` LoRA routing (all default-off / bench-only)
- **De-brand (#491)**: project context `FUSION.md` (hard cutover), `.fusion-code`/`.fusion-plugin` dirs, ~2300 internal identifier replacements; Anthropic wire-format tokens kept

## 0.8.82 - 2026-12-04

- **Bench (#485)**: bench report #12 — #389 round-1 DPO eval gate FAILED: 19/20 scored, 0 resolved vs 7/20 untuned-8B baseline; forensics (engine memory-fatal churn, 8/20 first-pass verifier timeouts, torch-tensor 5/5 VTE unscored) + round-2 recipe candidates

## 0.8.81 - 2026-12-03

- **Bench (#480)**: bench report #10 — A20 attempt-9 (pinned 27B) results: 19/20 valid trials, 0 resolved; validity rules + infra forensics; run-a20.sh per-trial codesign re-sign + 2x verifier timeout
- **Bench (#481)**: StopLoss dataset builder detects own-timeout cap-burns via the `agent_execution` span (>= 0.9x cap) when harbor records no `AgentTimeoutError` entry — recovers 9 cap-burn samples from the 12-03 A20 run

## 0.8.80 - 2026-12-03

- **Fix (tools, #475)**: `REPL_ONLY_TOOLS` hiding now applies on the MLX provider path — `getTools()` returned early after the tier filter, so primitives stayed exposed under `FUSION_CODE_REPL=1` with FULL-tier models; verified by request capture in both directions
- **Fix (trajectory, #477)**: `trajectory export/train` now honor `--source` (store forwarded as `storeDir`); previously `--source` was ignored and any store outside `--dest` resolved to 0 samples (closes #476)
- **Fix (bench, #474)**: L2 event manifest appends serialized through one promise chain — fire-and-forget appends could land out of order and corrupt sequence-based consumers (StopLoss window features)
- **Bench (#478)**: bench report #11 — #450 two-arm A20 measurement: script mode −11.2% context burn but 0/19 vs 2/18 resolves; gate not met, `FUSION_CODE_REPL` stays default-off (closes #450); adds `backfill_usage.py` + codesign re-sign in run-a20.sh

## 0.8.79 - 2026-12-02

- **REPL (#450/#468)**: persistent REPL kernel — per-process `vm` context survives across REPL calls, `__last` holds previous result, 1 MB retained-state cap with oldest-first eviction; dropped on /clear, --resume, compaction; default off (`FUSION_CODE_REPL_PERSIST=1`), stateless path unchanged until the bench gate shows a measured delta (PR #470)

## 0.8.78 - 2026-12-02

- **Bench (#449)**: StopLoss feature source prefers the L2 event manifest (#462 sidecar) over raw stream-json; adapter copies `*.events.jsonl` into trial logs, `resolve_feature_source` falls back to stream-json for pre-#462 runs (PR #467)
- **Docs**: Code Mode round-2 direction — persistent REPL kernel design appended to `docs/research/code-mode-design.md` (PR #468)

## 0.8.77 - 2026-12-02

- **Bench (#450)**: script-mode bench arm — `BENCH_REPL_MODE=1` on the external runner exports `FUSION_CODE_REPL=1` (primitive tools hidden, long tool chains batch through one REPL script call); two-arm measurement protocol documented in benchmarks/tb2/README.md for the >=30% context-reduction acceptance

## 0.8.76 - 2026-12-02

- **Feature (#462)**: L2 event manifest sidecar (`FUSION_CODE_L2_MANIFEST=1`, default off) — per-session `<session>.events.jsonl` with one bounded record per tool_use/tool_result/assistant-text block, written fire-and-forget from the transcript enqueue choke point; Folio-style L2 runtime view for context folding + StopLoss monitors (#449)

## 0.8.75 - 2026-12-02

- **Fix (#460)**: trajectory collector honors eval verify verdict — `extractVerifyVerdict()` reads the trailing `fusion_eval_turn_summary` event (fusion-eval#62) and overrides tool-hygiene labeling; verify-passed eval sessions with benign tool errors no longer produce zero-reward GRPO samples / missing SFT samples

## 0.8.74 - 2026-12-02

- **Bench (#453)**: stoploss_dataset `--out` value consumed as positional jobs path — explicit positional parsing; every `--out` invocation previously scanned nothing (0 samples)
- **Bench (#458)**: round-1 drafting anti-copy quality guard — drafted negative identical to chosen is retried with explicit anti-copy instruction (4 attempts); supersedes #455, resume part already in #456

## 0.8.73 - 2026-12-02

- **Bench (#389)**: draft_negatives resume mode — (task, mode) pairs already in the out file are skipped, results append; first real 27B drafting pass complete (525/525 negatives via gateway, 510 step-level DPO pairs across 17 tasks / 5 failure modes, artifacts in ~/.fusion/adapt/round1/)

## 0.8.72 - 2026-12-02

- **Bench (#389)**: round-1 step-level DPO pipeline steps 1-2 — exportSteps (run dir to tool-step records, 105 steps / 17 resolved tasks from the surviving 11-28 run), draft_negatives (27B drafting via gateway, 5 named forensics failure modes, dry-run mode), build_pairs (deterministic same-prefix step-level pairs); real drafting run deferred to tonight's GPU window
- **Bench (#449)**: StopLoss early-abort watcher — windowed tool-step features + logistic scorer + 6 naive baselines, verifier-reward labels, precision-first threshold calibration with held-out P/R, adapter watcher (BENCH_STOPLOSS=1 + BENCH_STOPLOSS_MODEL, default off, log-only without weights), collector reports reclaimed GPU-seconds AND false-abort cost

## 0.8.71 - 2026-12-01

- **Bench (#444)**: TB2 collector — per-trial wall seconds + wall/scored summary stats + cost-per-resolved-task in tokens (pptx survey addendum item)
- **Docs (#445)**: bench report #10 skeleton — method sections final (generic pin route, watcher two modes, collector cost metrics); results/forensics/ADAPT placeholders for tonight's A20 attempt-9 run

## 0.8.70 - 2026-12-01

- **Feature (#446)**: outcome-capture consent unified with gateway tenant opt-in (#442) — resolution order tenant policy (`<configDir>/tenant-policy.json`, gw#755 provisioned) > machine env > default OFF; fail-closed on malformed config; `fusion-code outcome status` diagnostics line
- **Feature (#443)**: REPL tool per-inner-call debug logging — each inner call emits tool + truncated detail at call time; completion log carries per-tool counts (observability step, code-mode-design §2.4)

## 0.8.69 - 2026-12-01

- **Bench (#440)**: A20 watcher two modes — `pinned` (default; foreign traffic counted + reported per task, never aborts; valid under the fusion-mlx#1802 generic pin) vs `A20_STRICT=1` (pre-pin abort-at-task-boundary, exit 9)

## 0.8.68 - 2026-12-01

- **Feature (#438)**: `FUSION_CODE_REPL=1` forces REPL mode on for any build (symmetric with the `=0` opt-out; falsy still wins over `FUSION_REPL_MODE=1` and the ant default); 2 new gating tests

## 0.8.67 - 2026-12-01

- **Feature (#436)**: REPL tool POC (Code Mode spike) — JS snippet makes multiple tool calls in one step (`$` shell, read/write/edit, glob/grep); only last expression returns to model context; gated on REPL mode or `BENCH_CODE_MODE=1`, default-off byte-identical; injected post-tier-filter (MLX tier table untouched); lazy require() wiring avoids REPLTool→Tool.js→AgentTool TDZ loop
- **Docs (#433)**: Code Mode design notes — competitor analysis requirements, fusion-mlx implications (long-generation form factor, spec-decode acceptance), bench-gated spike plan (`BENCH_CODE_MODE=1` on fix-git, gated behind A20 baseline)

## 0.8.66 - 2026-12-01

- **Feature (#434)**: outcome capture (#431) — accept/reject/revert/edit-after-accept signals for applied AI edits; consent-gated `FUSION_CODE_OUTCOME_CAPTURE=1` (default OFF = no-op), JSONL store `~/.fusion-code/outcomes/`, gateway correlation-id capture (`x-fusion-correlation-id`), export hook `fusion-code outcome export`, docs `docs/outcome-capture.md`

## 0.8.65 - 2026-12-01

- **Docs (#430)**: bench report #9 (2026-12-01) — Code Mode competitor analysis, A20 attempts 1+2 VOID (foreign traffic), DRA-lite closed

## 0.8.64 - 2026-12-01

- **Docs (#428)**: sync guides with de-brand v0.8.63 env semantics — `model-providers.md` provider selection order + FUSION-only env examples; README (EN/CN) mapping-table removal + explicit local-MLX opt-in; `developer-guide.md` scenarios rewritten; `development.md`/`architecture.md`/`troubleshooting.md`/`feature-flags.md` env tables corrected

## 0.8.63 - 2026-12-01

- **Refactor (#426)**: de-brand layer 2 completion (#419) — `ANTHROPIC_*` env compat removed (`FUSION_CLIENT_KEY`/`FUSION_BASE_URL`/`FUSION_MODEL` are the only credentials); `services/api/claude.ts` renamed to `messages.ts`; vendor wire names dropped (billing header → `x-fusion-billing-header`, `fusion_beta`/`fusion_internal` markers); upstream fusion-mlx strip-pattern issue tracked at fusion-mlx#1796

## 0.8.62 - 2026-12-01

- **Refactor (#424)**: finish de-brand layer 1 (#419) — protocol namespace `Anthropic` renamed to `Messages` with flattened `Beta` nesting; orphaned `src/claude-api/` doc deleted; cost-cap dialog title + retry/compact comments neutralized

## 0.8.61 - 2026-12-01

- **Feature (#420)**: de-brand layer 1+2 (#419) — `anthropic-protocol.ts` renamed to `messages-protocol.ts`; semantic model-family detection in capability provider; hosted Anthropic endpoints removed/env-configurable; no default LLM provider (direct connect now requires `FUSION_BASE_URL`)
- **Feature (#422)**: in-run foreign-traffic watcher armed in A20 runner (#390) — aborts run if any non-allowlisted model endpoint receives traffic

## 0.8.60 - 2026-11-30

- **Feature (#417)**: read-only TB2 results collector (#390) — `benchmarks/tb2/collect_results.py` scans Harbor trial dirs, content-based trial detection (`"task_name"` key in parsed JSON), emits per-trial reward/verifier/usage summary

## 0.8.59 - 2026-11-30

- **Feature (#415)**: TB2 adapter per-trial turn-rate telemetry (#390) — `num_turns` / `duration_s` / `seconds_per_turn` recorded into `AgentContext.metadata` from the stream-json result event; no-network egress sidecar validated on OrbStack

## 0.8.58 - 2026-11-30

- **Docs (#413)**: bench report #8 — TB2 external anchor line opened (#390): S1 pass + 13-run debugging chain, external-mode architecture, census + A20 freeze, ADAPT round-0 dry-validation; A20 baseline section PENDING until engine window

## 0.8.57 - 2026-11-30

- **Feature (#411)**: TB2 A20 runner network-policy staging (#390) — `NETWORK_POLICY=offline` stages `network_mode = "no-network"` into staged task copies (opt-in, egress sidecar unvalidated on OrbStack); default stays public for official-TB2 parity; dry-run findings documented (bare Dockerfiles → empty initial workdir is correct)

## 0.8.56 - 2026-11-30

- **Feature (#409)**: TB2 external adapter own-timeout + usage parsing, A20 baseline runner (#390) — subprocess killed at 870s (`FUSION_CODE_TB2_AGENT_TIMEOUT_S`) so `run()` returns and verifier metrics survive harbor's 900s cap; stream-json `result` usage parsed into `AgentContext` (incl. cache tokens + per-model `modelUsage`); `run-a20.sh` sequential runner over frozen A20 with per-task image/repo detection and pull-time recorded separately

## 0.8.55 - 2026-11-30

- **Feature (#407)**: TB2 network census + subset A20 frozen (#390) — all 89 tasks allow internet at task level; 62 download during image build, 27 fully local; A20 = 14 medium / 6 hard from the local set, exclusions documented, census data committed (`census-2026-11-30.json`)

## 0.8.54 - 2026-11-30

- **Feature (#405)**: TB2 external-mode agent adapter (#390) — S1 spike PASSED (fix-git reward 1.0, verifier 2/2): host-side agent loop, shell commands proxied into task container via `FUSION_CODE_SHELL_PREFIX` + `docker exec`, host mirror of container repo; in-container adapter fixes (`FUSION_AUTH_TOKEN` env var, `ensure_system_dependencies`, binary path)

## 0.8.53 - 2026-11-30

- **Feature (#403)**: TB2 spike S1 runner script (#390) — `benchmarks/tb2/spike-s1.sh` one-command runner (build → static serve → container sanity probe → `harbor run` single task `fix-git`, concurrency 1); spike task frozen + dataset census (85 tasks, per-task docker images)

## 0.8.52 - 2026-11-29

- **Docs (#401)**: TB2 spike S1 unblocked (#390) — earlier vpnkit auth 401 alarm was a probe bug (empty Bearer token from host-shell interpolation); `/v1/models` from container: 200 with key, 401 without; no proxy needed; fusion-mlx#1783 closed as false report

## 0.8.51 - 2026-11-29

- **Docs (#399)**: TB2 spike S1 preflight result (#390) — `host.docker.internal` reaches host loopback without socat; blocker: engine auth 401 on valid-key vpnkit traffic (upstream fusion-mlx#1783); re-probe criterion recorded

## 0.8.50 - 2026-11-29

- **Feature (#397)**: ADAPT round-0 trajectory exporter (#389) — `benchmarks/adapt/exportTrajectories.ts` converts harness-gain run dir to fusion-eval schema v1 for `fusion-trainer ft datasets from-eval`; resolved-only by default, dropped-block counts recorded in manifest

## 0.8.49 - 2026-11-29

- **Docs (#394)**: Terminal-Bench 2.0 external anchor design doc (#390) — TB2/Harbor survey, `BaseInstalledAgent` adapter design, engine-routing analysis, A20 subset plan
- **Feature (#395)**: TB2 spike S1 adapter skeleton (#390) — Harbor `BaseInstalledAgent` subclass (`benchmarks/tb2/`), bench-env dependency only; spike checklist in README

## 0.8.48 - 2026-11-29

- **Fix (#391)**: header-phase timeout on first `mlxFetchWithRetry` attempt — request now aborts after warmup timeout when engine never returns response headers (wedged scheduler slot), instead of hanging forever; retry path unchanged, regression test added
- **Docs (#392)**: bench r7 addendum — T05 root cause and v0.8.47 validation

## 0.8.47 - 2026-11-28

- **Fix (#387)**: sensitive-file symlink gate denied every large Write — the P0-2 deep-scan feeds entire Write contents into the gate; content strings over the filesystem path limit made `lstat` throw ENAMETOOLONG and the fail-closed fallback rejected them all (bench T07 burned its budget bisecting the false positive). A string that cannot name a real file cannot be a symlink — ENAMETOOLONG now returns false; ELOOP/EINVAL/ENOTDIR stay fail-closed. 2 regression tests. Bench suite cap raised 600s → 900s (256k era; T05 resolved at 759.6s on resume@900) with a guard test.

## 0.8.46 - 2026-11-28

- **Docs (#385)**: bench report #7 — 256k context era baseline (v0.8.45): 18/20 standard (0.90, new record), cap knife-edge analysis, invalidated-run lessons, DRA on. Report initially shipped without required frontmatter, failing the `validate` check; frontmatter added to land it.

## 0.8.45 - 2026-11-28

- **Fix (#383)**: sync context cache never populated — #381 fixed the capabilities layer, but the sync `getContextWindowForModel` cache in `utils/context.ts` had no setter, so preflight/autocompact still saw the 32768 fallback. `getMlxModelCapabilities` now fills the cache right after computing the real window (before the first query in both REPL and headless).

## 0.8.44 - 2026-11-28

- **Fix (#381)**: MLX context window read 1/8 of the real size — engine `/v1/models` reports the native window as `context_length` (e.g. 262144 for Qwen3.8-27B-4bit-mtp), but only `max_input_tokens` was read, so every model fell back to the 32768 heuristic and ran with 1/8 of its window (constant compaction + core-tier tool reduction). Also adds `Write` to the MLX core tool tier — an Edit-without-Write core set can modify but never create files, dead-ending tasks that need a new module. 2 new tests.

## 0.8.43 - 2026-11-28

- **Fix (#379)**: status-less transport timeouts stay retryable — a stalled engine response surfaces as a plain `Error("The operation timed out.")` with no HTTP status, which fell through the `!error.status` gate and killed the session on the first stall (bench task died at retry attempt 1/11). `shouldRetry` now retries status-less errors shaped like timeouts; status-carrying errors keep existing rules (408/409/5xx). 4 regression tests.

## 0.8.42 - 2026-11-28

- **Docs (#377)**: bench r6 addendum T17 correction after transcript forensics — original draft called T17 a correctness fail; the transcript shows the agent fought an unsatisfiable fixture (already fixed in #375). Also documents degraded-engine conditions during all three resumed runs (streaming idle warnings, first-token timeouts, five resident models), making T14's 898s pass conservative. Remaining genuine cap-bound fail: T05 alone.

## 0.8.41 - 2026-11-28

- **Fix (#375)**: T17 bench fixture asserted a unified-diff format no tool produces — test file checked `"- b"`/`"+ c"` (sign + space) while the prompt asked for unified-diff-style output, so a correct `difflib.unified_diff` solution failed verify (caused every T17 failure: 2× 600s kill + 1 resume fail). Fixture corrected to `"-b"`/`"+c"`; regression test resolves the canonical stdlib solution through `verify()` and asserts the empty fixture fails.

## 0.8.40 - 2026-11-28

- **Docs (#373)**: bench r6 addendum — resume cap experiment results. Of three 600s kills, 2 are genuinely cap-bound (T14 resolved at 898s under a raised 900s cap; T05 still hit it) and 1 (T17) fails on correctness, not time. 1.5x resumed cap converts exactly the boundary task. Resumed runs are input-heavy (128k-220k input tokens); engine throughput remains the highest-leverage lever.

## 0.8.39 - 2026-11-28

- **Bench (#371)**: `BENCH_RESUME_TIMEOUT_S` cap override for resumed tasks — resumed tasks may need a different cap than fresh ones; validation found the cap (not lost state) was the binding constraint on resume. Overrides the per-task timeout for resumed tasks only, in seconds; unset = same cap. Default behavior unchanged.

## 0.8.38 - 2026-11-28

- **Feat (#366)**: `/checkpoint` file-level snapshot + restore — `create` tars the worktree (minus `.git`/`node_modules`/checkpoint store) to `.fusion-code/checkpoints/<name>.tar` so snapshots work outside git repos; `restore` overlays files from the snapshot, keeps post-checkpoint files on disk, and writes a `pre-restore` backup first so the rollback is itself undoable. Works on non-git worktrees (issue #360 follow-up). Recipe docs for hooks gates added (`docs/hooks-recipes.md`). 5 new tests.
- **Fix (#369)**: bench runner recorded 0/0 tokens for timed-out tasks — the timeout timer resolved the promise before the `child.exited` handler finished transcript finalization; token accounting now awaits exit finalization (`await exitFinalized`).
- **Fix (#367)**: held-out verify specs used wrong field names (`expect`/`path`/`all` instead of `stdout`/`test`/`specs`) and were never exercised — new test resolves each H01-H05 spec against a canned correct solution and asserts failure on the untouched fixture.
- **Docs (#368)**: bench progress report #6 — cost anchoring (`tokensIn`/`tokensOut` per task) and honest scoring methodology.

## 0.8.37 - 2026-11-28

- **Fix (#364)**: hoist `snapshotWorkdir` to module scope — #361 accidentally nested it inside `runHarness` while the timeout-snapshot call site lives in the main loop, which would ReferenceError on the first timed-out task. Hoisted next to `sumTokensFromTranscript` with an updated comment; behavior unchanged.

## 0.8.36 - 2026-11-28

- **Bench (#361, closes #360)**: timeout workdir snapshots + resume — when a task times out, the runner tars its tree to `<taskId>.timeout.tar` in the results dir; a later run with `BENCH_RESUME_DIR=<dir>` restarts timed-out tasks from that snapshot (fixture init skipped) with a deterministic resume preamble appended to the prompt ("continue from current state, verify what is done, finish"), no LLM summarization. Rows carry a `resumed` flag. Snapshot tar logic extracted to `snapshotWorkdir` (shared with DRA).
- **Bench (#362)**: held-out task tier H01-H05 — five frozen fixtures/tasks marked `heldout: true` in `tasks.json`, excluded from regular runs and only executed with `BENCH_HELDOUT=1` (or via `--only`), so iteration never tunes against them.

## 0.8.35 - 2026-11-28

- **Fix (#356)**: DRA replay resolved absolute transcript paths as ambiguous — transcripts record `file_path` under the runner's temp workdir (`hg-<taskId>-<rand>/…`) while snapshots are tarred with that workdir as root, so the `hg-*` segment is now stripped (`toSnapshotPath` in `verify.ts`) before joining; the replay previously went silently all-ambiguous. Deleting a missing file now reports `ambiguous` instead of pretending success. 3 new tests.
- **Bench (#358)**: per-task token totals — the runner sums `input_tokens`/`output_tokens` from the session transcript's assistant usage blocks into each row (`tokensIn`/`tokensOut`) and the run summary, anchoring quality with cost (SWE-Lancer style). Best-effort: missing/unreadable usage counts as zero.
- **Research docs (#357)**: progress report #5 — observability and attribution tooling: silent-stream retry counts, the 15/20 clean rerun, DRA's first needed/unneeded attribution closing the over-edit line, per-task token cost rows.

## 0.8.34 - 2026-11-26

- **UX (#354)**: failed background tasks must be reconciled + deliverable paths clickable. A background agent that died (e.g. 529 cascade) enqueued an `agent_failed` notification, but the final summary then claimed plain completion — failed task notifications now carry an explicit instruction requiring the summary to state what failed and disclose any retry/fallback that produced the deliverable. `applyMarkdown` also linkifies absolute and `~/`-relative file paths (extension required; URLs and bare directories excluded) as `file://` OSC 8 hyperlinks, so reported outputs open directly from the terminal. 5 new tests.

## 0.8.33 - 2026-11-26

- **Fix (#349/#352)**: harden the 529 retry budget from the first iteration — `FUSION_CODE_MAX_529_RETRIES` is now capped at `DEFAULT_MAX_RETRIES` (10) so a stuck gateway still terminates the turn, and values below 1 fall back to the default 3 instead of disabling the budget abort. Plus full `withRetry` loop tests: default 3-strike hard-fail (external user), raised budget riding out a 10-strike cascade, and fallback trigger.

## 0.8.32 - 2026-11-26

- **Fix (#349/#350)**: env-tunable 529 retry budget — `MAX_529_RETRIES` was hardcoded at 3 while other retryable errors got `DEFAULT_MAX_RETRIES=10`, so headless `-p` workers died on short 529 capacity cascades that claude code rode out (~10 retries). New `FUSION_CODE_MAX_529_RETRIES` env raises the budget for unattended dispatches; default 3 unchanged for interactive use, invalid/negative values fall back with a debug log. 5 new tests.

## 0.8.31 - 2026-11-26

- **Bench (#347)**: DRA replay — `benchmarks/harness-gain/dra.ts <resultsDir>` attributes each transcript Edit/Write unit as needed/unneeded via Delta Residue Attribution (arXiv 2611.34875): revert units cumulatively newest-first against the task's final-tree snapshot (`BENCH_DRA=1`) and rerun the task verify at each prefix; a prefix whose verify still passes is jointly unneeded. Task verifiers extracted to `verify.ts` so scoring and replay share the exact predicates; snapshotting moved into `runHarness` (all tasks, replay-side resolved filtering). Bash-heredoc writes stay out of scope, reported as coverage.

## 0.8.30 - 2026-11-26

- **Bench (#345)**: DRA snapshot mode — when `BENCH_DRA=1`, the harness-gain runner tars the final tree of each resolved task (`<taskId>.final.tar` in the output dir) so the over-edit replay can attribute each edit unit. Best-effort: a failed snapshot logs a warning, never fails the run; off by default.

## 0.8.29 - 2026-11-26

- **Bench (#343)**: per-task silent-stream retry counter in the harness-gain runner. The runner now always passes `-D` (the session debug file is the only place the adapter logs silent-stream retries) and counts `Silent stream (no text/tool_use)` lines per task — surfaces the #334 retry firing rate that the 27B regression report flagged as unverifiable. Best-effort: missing/unreadable debug files count as zero, never fail a run. Row + summary carry `silentRetries`.

## 0.8.28 - 2026-11-26

- **Research docs (#341)**: 27B regression record for the #334 build — 15/20 (run T03-46-57-105Z). Four failures (T05/T10/T14/T17) are the known engine-side thermal 600 s-timeout class; T20 failed environmentally (unauthenticated localhost `POST /api/v1/down` stopped fusion-mlx mid-task, second incident in two days, caller attribution filed as fusion-supervisor#173). Clean signals: textEmissions = 0 across all 20 tasks, #321 recovery never fired. Verdict: score not comparable to 18/20 due to the T20 kill.

## 0.8.27 - 2026-11-26

- **Fix (#338)**: strip unterminated analysis/summary blocks in compact summaries. `formatCompactSummary` only stripped the `<analysis>` drafting scratchpad when the closing tag was present, so degenerate model output ending the block without `</analysis>` leaked the whole scratchpad into the compacted summary (the same failure class goose fixed in v1.60.1); an unterminated `<summary>` additionally leaked the raw tag. Unterminated `<analysis>` now strips to the `<summary>` section or to the end; unterminated `<summary>` formats as `Summary:` + content without the raw tag. Closed-tag behavior unchanged. 5 new tests; full suite 1846 pass.

## 0.8.26 - 2026-11-25

- **Research docs (#336)**: progress report #4 — the competitor scan owed from report #3 (Claude Code v2.1.326-331, opencode v2.4.x, goose v1.60.x, window 2026-11-17 → 11-25), the 27B 18/20 new best, the #334 silent-stream retry PR that came out of a scan takeaway, PR ledger #321-#334 (all merged + accepted), and next work items (field-verify #334 in the next 27B regression; #1694 server-side capture follow-up carried over).

## 0.8.25 - 2026-11-25

- **Fix (#334)**: retry once on silent fusion-mlx streams. A local-engine stream completing with no text and no tool_use (empty or thinking-only) is a degraded-engine slip, not a valid turn — the agent loop previously burned a turn of the budget on nothing. New `withSilentStreamRetry` buffers leading non-content events (flushed on first real content, zero added latency), and on a silent end discards the buffer and re-issues the request once (max 2 attempts; mirrors Claude Code v2.1.331's silent-reply retry, adapted for the local engine). Wired at both fusion-mlx entry points; skipped on the stream-resume path (a re-issued request gets a new stream id and would invalidate the cursor/state side-channels); the final silent attempt still yields its buffered prefix rather than swallowing the turn. 4 new tests; full suite 1841 pass.

## 0.8.24 - 2026-11-25

- **Bench docs (#332)**: 27B regression run on v0.8.23 (#321 + #328 + #330) scores **18/20** — new best vs the 17/20 baseline; zero text emissions, zero engine restarts, runner retry never needed. Failures T05/T14 timeouts (known thermal-latency class); chronic degradation-slip tasks T13/T17 passed cleanly. No regression from the nudge/retry changes; delta within single-run noise.

## 0.8.23 - 2026-11-24

- **Bench (#330)**: harness-gain engine-restart resilience — fusion-supervisor auto-recovery SIGTERMs fusion-mlx under sustained 27B decode load (fusion-supervisor#153); sessions launched in the downtime window die instantly with `Local inference service unavailable` and zero out the rest of the run (2 of 3 runs destroyed today, one 6/20 vs 17/20 baseline). When a task log carries the engine-unavailable error, the runner now polls `/health` up to 180 s and re-runs that task once; real failures untouched. Bench tooling only.

## 0.8.22 - 2026-11-24

- **Bench docs (#326)**: 8B cross-tier comparison appended to the 27B baseline report — 8B on v0.8.20 with #321 recovery scores 7/20 (was 3/20 pre-#315); zero timeouts, zero text emissions, all 13 failures genuine verify failures ending mid-work on max-turn exhaustion (transcript evidence per task); cross-tier set T07/T12/T15/T20 fails on 8B, passes on 27B — gap is generation quality, not format handling. Also records a second external SIGTERM engine restart (fusion-mlx #1256 watchdog, launchd context) killing bench tasks.

## 0.8.21 - 2026-11-24

- **Tests (#323)**: streaming-path coverage for the degraded-emission recovery (#321) — `transformMLXStreamToMessages` runs the same `extractToolCallsFromText` pass after the SSE loop, so a `call_<hex>{...}` slip split across two content chunks must recover identically. SSE-simulation test asserts the emitted `tool_use` block and `input_json_delta` payload. Tests only — no source change.
- **Bench docs (#324)**: research progress report #3 (2026-11-20 → 11-24) — 27B baseline 17/20 reproduced across two independent runs; #1694 slip anatomy (name-less `call_<hex>{args-only}`, timing simultaneous with concurrent Kimi parse failures); T05 latency root cause (episodic 3x throughput decay, thermal-throttle signature, isolated via engine logs); next: 8B transcript re-run, #1694 server-side capture.

## 0.8.20 - 2026-11-24

- **Fix (#321)**: recover degraded `call_<hex>{"arg": ...}` tool-call emissions (fusion-mlx #1694). Under concurrent decoding load the engine occasionally leaks a tool call as plain text with no tool-name key — existing text-recovery patterns all require a name, so the call never executed and the bench task timed out (T14 + T17 slips in 2 of 4 full 27B runs). New last-priority extraction pattern in `extractToolCallsFromText`: balanced-JSON extraction after `call_<hex>{`, tool name inferred from the argument signature (Edit → Write → Bash → WebSearch/WebFetch/Grep → Read, specific signatures first), unknown-signature slips stay as visible text, fresh `toolu_` id avoids collision with a real executed call sharing the slip id. Shared by streaming and non-streaming paths. 3 new tests using the verbatim T14/T17 transcript slips; full suite 1824 pass.

## 0.8.19 - 2026-11-23

- **Bench docs (#319)**: 27B full-suite baseline report (17/20 across pre-fix/post-fix engine runs) with failure anatomy — T05 pure latency; T13/T17/T14 plain-text tool-call slips tied to fusion-mlx #1694, each simultaneous with a concurrent Kimi parse failure (same-second / 5 ms), pointing at live concurrent decoding rows; engine-side verification history for 0.10.69 (`3ea0f01b`, `b6edee57` epoch invalidation) incl. the loaded/unloaded rerun matrix. Restored the stranded 32B compact-tier report. Both new reports carry the docs-contract frontmatter (CI `validate` initially failed on missing frontmatter — fixed in `3fcc13a`).

## 0.8.18 - 2026-11-23

- **Bench (#317)**: harness-gain `textEmissions` now counted from the per-task session transcript instead of process stdout — a 600s-capped kill loses buffered stdout, so the exact degradation the metric exists for (T17 ended with a plain-text `call_<id>{...}` emission) reported 0. Transcript path returned by `copySessionTranscript`; stdout fallback unchanged for goose/opencode. Verified against the real degraded T17 transcript: transcript method = 1, stdout = 0. Bench tooling only.

## 0.8.17 - 2026-11-23

- **Bench (#315)**: harness-gain runner now captures the per-task session transcript (newest `projects/**/*.jsonl` under the task's isolated config dir) next to the task log as `*.transcript.jsonl` — failures root-cause from the full turn-by-turn record instead of a stdout tail. Best-effort copy; never fails the run. Bench tooling only — no binary behavior change.

## 0.8.16 - 2026-11-22

- **Test env-leak fix (#313)**: `tests/commands/model-command.test.ts` set `FUSION_MLX_ENABLED=1` in a file-level `beforeEach` with no restore — every later test file in the same bun worker inherited MLX provider routing, which broke `computeContextWindowWarning` (the long-standing full-suite flake that failed on clean main and passed in isolation). Env snapshot + restore in `afterEach`. Full suite: 1826 tests, 0 fail, twice consecutively.

## 0.8.15 - 2026-11-22

- **Edit fuzzy anchor (#308)**: weak local models emit `old_string` with wrong indentation/whitespace drift; byte-exact matching burns recovery turns. New third matching tier in `FileEditTool`/`MultiEditTool` — whitespace-flexible regex fallback (unique match required, word-boundary guarded for single-line searches) plus `rebalanceIndent` that shifts the replacement by the file's indent delta when the fuzzy tier fired. Only fires after exact and quote-normalized matching miss — no change on any input that previously succeeded. Harness-gain Qwen3.8-27B: compact ACI 16/20 (was 12/20).
- **Verify-before-report nudge (#309)**: small local models declare done without running the falsifying test. On the final text turn, if edits happened after the last test/build command, one local-MLX-gated meta nudge asks the model to verify before finishing (1 per session, `verify_before_report` transition).
- **Command loop guard fix (#310)**: `checkCommandLoop` ran pre-exec with always-empty output — a plain repeat counter, not an output loop detector. Now runs post-completion on real stdout; exit-0 repeats get a "already succeeded, report the earlier result" message instead of a dead-end error that small models answered by retrying endlessly.
- **Bench config isolation (#311)**: harness-gain runs now point `FUSION_CODE_CONFIG_DIR` at a fresh temp dir so host `~/.fusion-code` hooks (e.g. RTK command rewrite) no longer leak into measured runs.

## 0.8.14 - 2026-11-21

- **Tool-call-as-text recovery (#304)**: small local models (Qwen3-8B class on fusion-mlx) intermittently emit a tool call as plain text — the turn then looks finished and the session dies unsolved. When the final assistant text matches a tool-call shape (`Name({...})` with a real tool name, `call_<id>{...}`, `<tools>{...}`), the loop now feeds the turn back with a format-correction meta message (mirrors the max-output-tokens recovery pattern; capped at 2 attempts, second one escalates edits to whole-file Write). Gated to local MLX. Bench runner gains a per-task `textEmissions` metric plus verifier/driver fixes (60s verifier bounds, goose headless flags, permissions skip in `-p`).
- **Compact prompt tier for ≤9B local models (#306)**: `getPromptTier` now returns `compact` for models ≤9B params (was `standard`). Same checkpoint, same engine: harness-gain resolve 3/20 → 10/20, mean wall 130s → 74s — prompt size was the dominant gap (ties goose's small-prompt harness measured the same day). `FUSION_CODE_MLX_PROMPT_TIER` env override forces any tier for A/B comparison; invalid values fall back to the automatic mapping.
- **Research (#305)**: small-model tool-calling survey (`docs/research/small-model-tool-calling-2026-11.md` — root-cause experiments, constrained-decoding/ACI/training-flywheel landscape, ranked options) and bench report #2 (`docs/research/bench-reports/2026-11-20-r2.md`) with the cross-harness baseline: fusion-code 3/20, opencode 2/20 (11× 600s deaths), goose 10/20 — 5x resolve-rate gap by harness on identical checkpoint.

## 0.8.13 - 2026-11-21

- **i18n (#302)**: last non-test `src/` Chinese comment/string debt translated (4 files: `src/ink/screen.ts`, `src/tools/ConfigTool/supportedSettings.ts`, `src/utils/computerUse/appNames.ts`, `src/utils/modelCost.ts` — `Local (免费)` → `Local (free)`); closes #299. Kept deliberately: Chinese examples inside the session-title LLM prompt (functional), multilingual UI examples in `LanguagePicker`/`useVoice`. Non-test `src/` comment/log Chinese residue is now 0.

## 0.8.12 - 2026-11-20

- **Bench fix (#297)**: harness-gain `verify()` command branches (`command-exit` / `command-stdout` / `pytest`) crashed with `TypeError: cmd must be an array` — Bun `spawnSync` signature, not Node `child_process`. Command-verified tasks now complete a real run and emit a verdict.
- **i18n (#298)**: all 27 Chinese comments in `src/services/api/fusion-mlx-stream.ts` translated to English (comments only, no behavior change); closes #296. Broader English-only debt tracked in #299 (274 files).

## 0.8.11 - 2026-11-20

- **Bench (#291, #294)**: harness-gain task suite v1 — 20 deterministic tasks (4 easy / 8 medium / 8 hard) with file-based verification (file-contains / pytest / command-exit / json-field / grep-absent), no LLM judging; plus the runner (fixture generation, per-harness drivers, deterministic verify, usage recording). Targets fusion-code vs opencode 1.19.6 vs goose 3.30.1. Bench tooling only — no binary behavior change.

## 0.8.10 - 2026-11-20

- **Diagnostics (#292)**: the `Local inference service unavailable` error now reports the actual resolved endpoint (URL + winning env var + full precedence chain) instead of a hardcoded `default: 11432`. `FUSION_GATEWAY_URL` silently shadows `FUSION_MLX_BASE_URL` — the new message makes that visible immediately (#290).

## 0.8.9 - 2026-11-20

- **Fix (#288)**: engine prompt-cache reads now surface in usage accounting. The OpenAI-endpoint translation layer dropped `prompt_tokens_details.cached_tokens`, so every MLX session recorded `cache_read_input_tokens = 0` (125M baseline input tokens looked fully uncached). Streaming `message_delta` and the non-stream transform now map `cached_tokens` -> `cache_read_input_tokens`; field omitted when 0/absent, so uncached runs stay byte-identical.

## 0.8.8 - 2026-11-20

- **Bench (#283)**: token-efficiency baseline slimmed from 1.4MB per-session JSON to a 1.6KB summary; per-session detail becomes a gitignored `--sessions-out` artifact (regenerable via `bun run benchmarks/token-efficiency-baseline.ts`).
- **Docs (#286)**: CHANGELOG backfilled for 0.8.4-0.8.6; cross-team research handoff docs frontmatter fixed to pass the docs contract.

## 0.8.6 - 2026-11-20

- **Install one-liner (#276)**: `curl | sh` install script (`install.sh`) with download resume on truncated transfers (#277) and correct `fusion-code-<os>-<arch>` inner-tarball name handling (#278).
- **Docs (#279)**: FUSION.md synced with the shipped v0.6.0-v0.8.5 evolution phases (AGENTS.md context, Seatbelt e2e, OTel GenAI traces, async task sessions, reviewer-agent + routines, web review workbench, spec gate, ACP server, tool tier spec, `fusion team`, release distribution) — stale frontmatter refreshed, docs index extended.
- **Research baseline (#280)**: frozen competitive baseline (`docs/research/benchmark-landscape-2026-11.md`) — three-tier benchmark set, metric definitions, twice-weekly research cadence.
- **Research report #1 (#281)**: competitor snapshot pinned with evidence (8 products: Claude Code, Codex CLI, Gemini CLI, Amp, opencode, Aider, Goose, Crush); C1-C9 gap x metric matrix; token/tool efficiency baseline script (`benchmarks/token-efficiency-baseline.ts`) over 2,365 real sessions (49,642 turns, 22,431 tool calls, 10.57% tool-error rate; `cache_read_input_tokens = 0` anomaly flagged for investigation).

## 0.8.5 - 2026-11-16

- **CI (#274, refs #273)**: bun dependency cache in workflows; docs-only changes skip the build/test smoke jobs.

## 0.8.4 - 2026-11-14

- **fix(cli) (#268 contract)**: `fusion team send` requires `--from <member>` per the kernel contract — the lead is not an implicit identity; team e2e style cleanup and team-CLI contract docs (`docs/team-cli.md`).

## 0.8.3 - 2026-11-14

- **T4a `fusion team` CLI (#269, refs #268)**: manifest-based team registration over the agent-studio `teams.*` dispatcher (upstream T3, v0.16.0) — one JSON manifest per project (members with role/skills/tool allowlist/budget, initial tasks, per-repo `namespace_key` isolation); `team register|status|task add|send|disband` fast-path subcommands with JSON output; UDS JSON-RPC client mirroring the daemon's socket resolution and apikey→JWT auth chain with one-time loopback bootstrap. Live-daemon e2e pending upstream dahai80/fusion-agent-studio#710.

## 0.8.2 - 2026-11-14

- **Multi-platform binary releases (#261, #263, #265, #266, closes #262)**: `scripts/package-release.sh` builds and packages all five targets (macOS arm64/x64, Linux x64/arm64, Windows x64) from a single runner — each archive ships the compiled binary plus the secret-scanned `FUSION.rules.example` reference config, with OS+arch-gated `--version` smoke tests and SHA256SUMS. `.github/workflows/release-binaries.yml` uploads the archives to the release on every `v*` tag push (or workflow_dispatch with `upload_tag`); `build.ts` gained `--target=<bun-target>` cross-compilation.
- **Docs (#264)**: README prebuilt-binary install section covering all five release archives.
- **Tests (#259, #260)**: fixed 8 full-suite failures caused by cross-suite env/cwd pollution; `startup.test.ts` migrated to the shared `providerEnv` isolation helper.

## 0.8.1 - 2026-11-14

- **FCS-1 session composer (#257, closes #228)**: the session-view composer now implements the Fusion Composer Standard (five-zone anatomy — context chips, auto-grow input, tool row with 📎→＠ and ⚙ params, persistent hint row); send is an icon-only ⬆ with three states (disabled / enabled / stop-while-running); shortcuts per spec (Enter send, Shift+Enter newline, Esc stop, ⌘K palette, `/` commands); new `POST /api/sessions/:id/cancel` interrupts the active run.

## 0.8.0 - 2026-11-12

Phase 3 of the evolution plan (docs/evolution-plan-2026-11.md) — ecosystem depth.

- **P3.1 ACP server (#253)**: `fusion-code acp` — Agent Client Protocol v1 over stdio (JSON-RPC 2.0, newline-delimited) so ACP editors connect without a bespoke extension. Translation layer over the headless kernel: text deltas → `agent_message_chunk`, tool activity → `tool_call`/`tool_call_update`, kernel result → `stopReason`. stdout carries only ACP messages.
- **P3.2 Tier-spec open standard (#254)**: the local-model tool-tier semantics published as tier-spec v1.0.0 (`docs/tier-spec/`) — normative spec, JSON Schema for tier tables, fusion-code's conformant instance, and a conformance suite pinning the runtime to the published table.
- **P3.3 Video/screen input evaluation (#255)**: real-model evaluation (recording → frames → agent context on Qwen2.5-VL-7B) — recommendation: no kernel surface; the recipe composes today via ffmpeg + Read + local VL models. Report in `docs/research/video-input-evaluation.md`.

## 0.7.0 - 2026-11-12

Phase 2 of the evolution plan (docs/evolution-plan-2026-11.md) — autonomy loop.

- **P2.1 Async task sessions with PR hand-back (#248)**: `fusion-code task start|list|logs|attach|cancel` — detached worker sessions in their own worktree + branch, stream-json result capture, PR created on completion.
- **P2.2 Reviewer-agent layer + cron routines (#249)**: `fusion-code routine add|list|due|fire` with review / security-review / deps-audit presets; findings JSON under `<configDir>/reviews/`; fusion-security SAST context hook (localhost, fail-open); scheduling via system crontab + `routine due` (no daemon).
- **P2.3 Web review workbench (#250)**: Reviews page in the web GUI — findings triage (resolve/dismiss/reopen), jump-to-diff hunk, export findings back into the PR as a markdown comment.
- **P2.4 Spec-driven development gate (#251)**: `fusion-code spec new|plan|tasks|import|list|implement` — flat delta-first specs under `specs/<capability>/`, read-only Spec Kit / OpenSpec import, and a code-enforced turn-boundary gate (implement refuses unapproved task items before any model call). Also fixes a latent fast-path fall-through into the commander parser for all fast-path subcommands.

## 0.6.0 - 2026-11-12

Phase 1 of the evolution plan (docs/evolution-plan-2026-11.md) — capability catch-up.

### Added

- AGENTS.md first-class context file support (P1.1, #245): loads in place of FUSION.md per directory (first existing wins, never both); `/init` now directs fresh projects to AGENTS.md and offers migration for FUSION.md projects.
- macOS Seatbelt end-to-end verification (P1.2, #246): real `sandbox-exec` probes proving workspace-outside writes are denied and `customConfig.filesystem.allowWrite` scopes work on darwin.
- OTel GenAI trace chain (P1.3, #247): minimal OTLP/JSON exporter with zero new dependencies — `fusion.turn` / `gen_ai.tool` / `gen_ai.llm` / `fusion.budget.check` spans sharing one `fusion.turn.id`, with token-usage attributes. Default-off via `FUSION_CODE_OTEL_ENDPOINT` (localhost-only); off = byte-identical.

## 0.5.23 - 2026-11-07

### Fixed

- Repo hygiene after the docs-system adoption (#243): removed `kimi-analysis.md` and `self-improve.md` (deliberately deleted in 0252da36, resurrected by the docs pass) and untracked `ACC_R3.md` (owner working note, stays untracked).
- `ci/validate_docs.py` default `--skip-dirs` now matches the CI workflow list (adds `logs`, `.ruff_cache`, `.fusion`, `.remember`, `.fusion-code`, `web`, `benchmarks`) so a bare local run reports the same result as CI.

### Docs

- Adopt the fusion docs-system v1.1 contract (app x guided-ui): added `docs/product-page.md`, `docs/get-started.md`, `docs/troubleshooting.md`, `docs/img/`; added 12-key frontmatter to all in-scope markdown files; added `ci/validate_docs.py` and `.github/workflows/docs.yml`.
