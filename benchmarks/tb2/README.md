# TB2 anchor spike (S1)

External anchor for harness-gain, per `docs/research/tb2-anchor-design.md`
(fusion-code#390). This directory holds the Harbor adapter for fusion-code.
Harbor is a bench-environment dependency only — never a fusion-code runtime
dependency.

## Files

- `fusion_code_agent.py` — `BaseInstalledAgent` subclass (`fusion-code`),
  mirroring harbor's built-in `claude_code.py` shape. SPIKE QUALITY:
  options/model-connection plumbing is minimal and must be finished before
  any baseline run.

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
