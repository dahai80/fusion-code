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
   (key from `~/.fusion-mlx/settings.json auth.api_key`) and
   `FUSION_CODE_TB2_MODEL`.
4. Pick one task: start from the TB2 task list, choose a simple, explicitly
   non-network-restricted task. Record its task id here.
5. Run: `harbor run --dataset terminal-bench@2.0 --agent fusion-code
   --n-concurrent 1 --task <task-id>` (single 27B engine — never raise
   concurrency).
6. Network-restriction census: count TB2 tasks whose environment blocks
   outbound traffic from the container; list them in this README before
   freezing subset A20.

## Non-goals for the spike

- No score claims. S1 success = one task resolved end-to-end with engine
  calls reaching host MLX from inside the task container.
- No parallelism, no resume, no trajectory conversion (post-spike).
