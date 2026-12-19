# TB2 anchor spike (S1)

External anchor for harness-gain, per `docs/research/tb2-anchor-design.md`
(fusion-code#390). This directory holds the Harbor adapter for fusion-code.
Harbor is a bench-environment dependency only — never a fusion-code runtime
dependency.

## Files

- `fusion_code_agent_external.py` — `BaseAgent` subclass
  (`fusion-code-external`), **the working mode**. The agent loop runs on
  the host (darwin-arm64); every shell command is proxied into the task
  container through the `FUSION_CODE_SHELL_PREFIX` hook
  (`src/utils/bash/shellPrefix.ts`) wrapping `docker exec -i <cid> bash -c`.
  The task repo is mirrored to the host (`docker cp` out of the image) and
  bind-mounted back at both the host path and the container repo path, so
  file tools (host fs) and shell commands (container fs) operate on the
  same live files. Why external: TB2 images are linux/amd64 and the
  Bun-compiled binary crashes under Docker Desktop qemu emulation (bun
  JIT); the host loop needs no emulation. Auth env var is
  `FUSION_AUTH_TOKEN` (what fusion-mlx-adapter.ts reads), and the harbor
  compose project for container discovery is `<trial>__env`.
- `fusion_code_agent.py` — `BaseInstalledAgent` subclass (`fusion-code`),
  in-container mode. Kept for environments with native-amd64 agent
  binaries (e.g. Rosetta-enabled or x86 hosts). SPIKE QUALITY: options
  plumbing is minimal and must be finished before any baseline run.
- `collect_results.py` — read-only collector: parses harbor job dirs
  (`jobs/<job>/<trial>/result.json`) into a per-trial table (task,
  reward, turns, s/turn, tokens) plus a summary block (resolve rate,
  token totals, cap-timeout count). `python3 collect_results.py
  [jobs_dir ...]`; defaults to `jobs/`. Handles old trials that predate
  usage parsing (columns show `-`).

## S1 result (2026-11-30)

**PASSED**: task `fix-git`, reward 1.0, verifier 2/2 tests PASSED
(job `2026-11-30__14-31-00`, external mode, Qwen3.8-27B-4bit-mtp over
localhost:11434). The agent recovered the orphaned commit via reflog,
merged it, and resolved the `_includes/about.md` conflict — 32 turns,
all shell commands proxied into the task container. Non-interactive runs
need `--dangerously-skip-permissions` (throwaway container, no network
egress; same rationale as harness-gain run.ts). Known spike gaps: agent
hit the 900s cap after finishing (≈28s/turn on the shared engine); the
adapter does not yet enforce its own timeout or parse token usage.

## Spike task choice (frozen 2026-11-30)

S1 task = **`fix-git`** (recover lost Git commits from a detached HEAD):
small, fully local, no VLM/images, no external downloads, deterministic
tests. Runner: `spike-s1.sh` (builds the binary, serves it on a host
static port, runs harbor with `--n-concurrent 1`). Dataset inspected
shallow-clone: 85 task dirs, every task pins its own docker image
(`task.toml docker_image` field) — image pulls will dominate first-run
wall, record pull time separately from agent time.

## Spike S1 checklist (before any scored run)

1. Host side: engine reachable from Docker with auth enforced.
   **Preflight result 2026-11-29 (final):** `host.docker.internal` reaches
   host-loopback directly and auth accepts valid-key container traffic —
   `/v1/models` from a container: 200 with the key, 401 without. No proxy
   needed. (The earlier 401 alarm was a probe bug — the key was
   interpolated against an undefined host-shell variable, arriving as an
   empty token; fusion-mlx#1783 closed as false report.) When scripting
   probes, expand the key with the host-side variable directly in the
   `-H` argument, or log the received header server-side before
   concluding the server is at fault.
2. Binary serving: host a static server with the built `fusion-code`
   binary; set `FUSION_CODE_TB2_BINARY_URL`.
3. Engine env: set `FUSION_CODE_TB2_ENGINE_URL` / `FUSION_CODE_TB2_ENGINE_KEY`
   (the runner reads top-level `api_key`, then legacy `auth.api_key`, from
   `~/.fusion-mlx/settings.json`) and `FUSION_CODE_TB2_MODEL`. The standing
   quality-bar runner routes through gateway `http://127.0.0.1:11432/v1`
   instead of calling the engine directly.
4. Pick one task: start from the TB2 task list, choose a simple, explicitly
   non-network-restricted task. Record its task id here.
5. Run: `harbor run --dataset terminal-bench@2.0 --agent fusion-code
   --n-concurrent 1 --task <task-id>` (single 27B engine — never raise
   concurrency).
6. Network-restriction census (DONE 2026-11-30): every TB2 task sets
   `allow_internet = true` at the task level (89 tasks — the dataset grew
   from 85), so restriction must come from the runner's network policy.
   Setup-time downloads split the dataset: 62 tasks download during
   image build (apt/pip/curl/wget/git-clone), 27 are fully local. The
   A20 subset is frozen from the fully-local 27 so agent-phase runs can
   use an egress-controlled network policy.

## A20 runner (run-a20.sh) notes

- Sequential over the frozen list, single 27B engine, concurrency 1.
- TB2 source is pinned to revision
  `2fd12b88aafdd04a52c298e3940bcb189f9766d6`. `A20_OUTPUT` selects an
  isolated Harbor jobs directory; the quality-bar runner also isolates the
  source checkout and mirror under its candidate output directory.
- Agent metadata records model, source revision, timeout and process exit
  code. Usage parsing preserves that evidence. The quality collector
  rejects nonzero process exits, stale results and duplicate trials.
- Image + initial-workdir detection per task from `task.toml` and the
  Dockerfile `WORKDIR`. Image-pull wall time is recorded separately from
  agent wall time.
- Unlike fix-git (repo baked into the image), most A20 tasks ship bare
  Dockerfiles — the container workdir starts empty and the agent creates
  the work products. The host mirror therefore starts empty too; that is
  the correct initial state, and harbor only uploads logs/skills into the
  container (never task files), so the mount never conflicts.
- Network policy: task-level `allow_internet=true` maps to harbor PUBLIC.
  Default stays PUBLIC for official-TB2 parity; `NETWORK_POLICY=offline`
  stages `network_mode = "no-network"`. VALIDATED on OrbStack 2026-11-30:
  harbor builds its egress-control sidecar image on demand and completed
  a no-network trial with zero errors (nop agent, job
  `2026-11-30__18-20-10`).

## Subset A20 (frozen 2026-11-30)

20 fully-local tasks, stratified 14 medium / 6 hard across 10 categories.
Excluded from the 27 candidates: sparql-university (800m estimate),
schemelike-metacircular-eval (300m), adaptive-rejection-sampler (180m),
polyglot-rust-c (180m), extract-moves-from-video (heavy media deps),
compile-compcert (niche toolchain), log-summary-date-ranges (overlaps
regex-log).

Medium: code-from-image, count-dataset-tokens, dna-insert,
financial-document-processor, gcode-to-text, kv-store-grpc,
merge-diff-arc-agi-task, polyglot-c-py, pytorch-model-cli, raman-fitting,
regex-log, reshard-c4-data, sqlite-db-truncate, sqlite-with-gcov

Hard: cancel-async-tasks, dna-assembly,
llm-inference-batching-scheduler, protein-assembly,
torch-pipeline-parallelism, torch-tensor-parallelism

## Non-goals for the spike

- No score claims. S1 success = one task resolved end-to-end with engine
  calls reaching host MLX from inside the task container.
- No parallelism, no resume, no trajectory conversion (post-spike).

## StopLoss early-abort watcher (#449)

T05 capped 900s twice, T17 burned 600s twice (bench r6/r7 forensics).
The StopLoss watcher scores a windowed feature view of the growing
stream log and kills the agent early when the trial is clearly lost,
so the verifier still runs and the GPU window is reclaimed.

Default OFF. Enable with BOTH:

- `BENCH_STOPLOSS=1` — arm the watcher in `fusion_code_agent_external`
- `BENCH_STOPLOSS_MODEL=weights.json` — weights from `stoploss_eval.py`
  (without it the watcher is log-only: features are logged, nothing is
  killed)

Optional: `BENCH_STOPLOSS_THRESHOLD` (default = the calibrated value
baked into the weights file), `BENCH_STOPLOSS_POLL_S` (default 30).

Offline pipeline (no engine needed):

```
python3 stoploss_dataset.py [jobs_dir ...] --out samples.jsonl
python3 stoploss_eval.py samples.jsonl --weights weights.json --report eval-report.json
```

Calibration is precision-first: the threshold maximizes recall subject
to precision = 1.0 on the train split; if no threshold is perfectly
precise the eval says so loudly — the live gate (false-abort = 0 on one
real window, else the flag ships off) cannot pass. Metrics report
GPU-seconds reclaimed AND false-abort cost separately
(`collect_results.py`: `stoploss early-aborts: N | reclaimed~Ss | false-aborts: M costing Xs`).

Early kills mark `aborted_early` + `abort_time_s` in the trial
metadata; the trial row is flagged `stoploss@<t>s`. Composition with
checkpoint/rollback (#361/#360) is unchanged — the watcher only kills
the agent subprocess; restore semantics stay in fusion-code.

## Script-mode context economy arm (#450)

`BENCH_REPL_MODE=1` on the runner exports `FUSION_CODE_REPL=1` into the
agent env: the primitive tools (Bash/Read/Write/Edit/Glob/Grep) are
hidden and long tool chains batch through the REPL tool — one script
call, intermediate results stay inside the script, only the final
expression enters context. This is the fusion-code Code-Mode analog
(fusion#18 axis A/E, cc v2.1.330-334 changelog refs).

Measurement protocol (issue #450 acceptance, "measured, not asserted"):

1. Baseline arm: plain A20 run (watcher per README above), collect
   `tok_in`/`tok_out` + reward per task via `collect_results.py`.
2. Script-mode arm: same A20 subset + task order with
   `BENCH_REPL_MODE=1`.
3. Compare on the longest-horizon tasks: context consumption =
   sum(tok_in) per arm; pass-rate must be equal or better. Target:
   >=30% context reduction on the longest-horizon subset at equal or
   better pass rate.

REPL mode is already default-off for external builds — the baseline arm
is byte-identical to today's runs.
