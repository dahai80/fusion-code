---
doc_id: fusion-code/tb2-anchor-design
product: fusion-code
class: app
doc_type: guide
title: { zh: "Terminal-Bench 2.0 外部锚定设计", en: "Terminal-Bench 2.0 external anchor design" }
entry: guided-ui
audience: maintainer
status: draft
version: 1
updated: 2026-11-29
owner: "@dahai"
source_of_truth:
    - docs/research/tb2-anchor-design.md
---

# Terminal-Bench 2.0 external anchor design

Issue: fusion-code#390. Motivation: harness-gain is our own 20-task suite —
a rising score there cannot rule out harness overfit. This doc specifies an
independent anchor: Terminal-Bench 2.0 (TB2), an external public suite with
its own scorer, run through the Harbor framework.

## 1. Survey facts (verified 2026-11-29 via GitHub API)

- **Dataset**: `laude-institute/terminal-bench-2` — ~89 tasks at repo root.
  Each task dir: `instruction.md`, `task.toml`, `environment/`,
  `solution/` (oracle), `tests/`.
- **Harness**: Harbor (`laude-institute/harbor`, official TB2 runner):
  `harbor run --dataset terminal-bench@2.0 --agent <name> --model <m>`.
  Local execution uses Docker.
- **Custom agent contract** (harbor docs, "Custom agents"): two base classes.
  - `BaseInstalledAgent` — Harbor installs and runs the agent CLI **inside**
    the task container (recommended path; this is how the `claude-code`
    agent works). Methods: `name()`, `install()`, `configure()`, `run()`
    (receives `instruction`, `environment`, `context`).
  - `BaseAgent` — external agent loop controlling the container through
    `BaseEnvironment`. Only needed when the loop cannot run inside the box.
- **Scoring**: per-task `tests/` executed by Harbor against the final
  container state; resolved/total. No LLM judge — deterministic verifier,
  same philosophy as harness-gain `verify()`.
- TB2 tasks assume a Linux container with a shell; fusion-code's toolset
  (bash, Read/Write/Edit, grep, glob) is Unix-native — a structural fit.

## 2. Why fusion-code fits `BaseInstalledAgent`

fusion-code ships as a single Bun binary with a headless mode. The adapter
mirrors `src/harbor/agents/installed/fusion_code.py`:

1. `install()`: place the `fusion` binary (prebuilt artifact or
   `bun run build` output) into the task environment.
2. `configure()`: write auth + endpoint env (see §3).
3. `run()`: `fusion -p <instruction>` non-interactive, with the task
   working directory as cwd.
4. Trajectory: fusion-code already writes session transcripts; harvest
   tokens/wall from them in `populate_context_post_run`.

## 3. The engine problem (the one real obstacle)

fusion-code is MLX-driven: the LLM lives at `localhost:11434` on the Apple
Silicon host (Metal — cannot run inside a Linux container). TB2 trials run
in Docker containers, so the adapter must route engine traffic out of the
container:

- Path: `FUSION_MLX_BASE_URL=http://host.docker.internal:11434` (Docker
  Desktop provides `host.docker.internal` natively).
- **Verified 2026-11-29 (spike S1 preflight, final):** vpnkit reaches
  host-loopback services and the engine auth accepts valid-key container
  traffic — `/v1/models` from a container: 200 with the key, 401 without.
  **No proxy of any kind is needed**; the earlier "auth rejects vpnkit
  traffic" report (fusion-mlx#1783, closed) was a probe bug on our side —
  the key was interpolated in the host shell where the container env var
  was undefined, so the header arrived as an empty token. Lesson recorded:
  when probing from a container, expand secrets with the host-side
  variable in the `-H` argument, or verify the token actually arrived
  before blaming the server. The socat/forwarder options below are dead
  — kept only to show why they are unnecessary.
  1. **Reverse proxy** — a tiny localhost forwarder (socat) exposing a
     Docker-bridge-reachable port with the auth key enforced
     (`~/.fusion-mlx/settings.json auth.api_key`). Engine code untouched.
  2. Rebind fusion-mlx to the Docker bridge interface only, auth key
     mandatory. Touches engine config — needs upstream sign-off.
- **Auth**: fusion-code already resolves the engine key from settings; the
  adapter sets the key as an env var for the in-container agent.
- Risk: some TB2 environments restrict network. Tasks with no outbound
  network cannot reach the host engine at all. This is a **spike item
  S1** — measure how many of the 89 tasks run network-restricted before
  committing to a full run.

## 4. Cost control: subset first

A full 89-task run is serial (single 27B engine; no concurrent decode) and
at the observed ~300s average wall per task lands at 8-12h. Plan:

- **Anchor subset A20**: 20 tasks sampled stratified by task family
  (build/compile, data-processing, algorithmic, system-config). Fixed
  seed, list frozen in the repo so runs are comparable. ≈ 2-3h per run.
- Cap: 900s per task (same as harness-gain protocol; keeps the
  cap-sensitivity story consistent).
- Record per task: resolved, wall, tokens in/out — same row schema as
  harness-gain, so the two suites land in one comparison table.

## 5. Success criteria

1. Spike (S1): one TB2 task solved end-to-end by fusion-code through the
   harbor adapter, engine calls reaching the host MLX from inside the
   container. No score claim.
2. Baseline: A20 subset scored once on healthy-engine conditions
   (pre-launch gate from the harness-gain playbook: idle machine, single
   resident model, post-restart smoke test).
3. Anchor verdict: harness-gain 19/20 vs TB2 A20 score — reported side by
   side in the next bench report, not averaged, not normalized.

## 6. Risks

| Risk | Mitigation |
| --- | --- |
| Network-restricted tasks block engine access | Spike S1 measures prevalence; affected tasks excluded and listed, never silently skipped |
| Docker on Apple Silicon + Metal engine contention | Engine runs on host Metal; container CPU use is agent-side only — validate load during spike |
| Overfitting the anchor (prompt tuning against A20) | A20 frozen at first baseline; new tasks only via full-suite runs; anchor re-run quarterly |
| fusion binary in-container install drift | Pin binary version per run; record sha in trial logs (gitShaPin already exists) |

## 7. Next steps

1. S1 spike + adapter skeleton (`harbor` custom agent in a separate
   `benchmarks/tb2/` dir of fusion-code; harbor is a pip dependency of the
   bench env, not of fusion-code itself).
2. Count network-restricted tasks; freeze A20.
3. Baseline run + report #8 section.
