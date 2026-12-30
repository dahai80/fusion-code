---
doc_id: fusion-code/guide
product: fusion-code
class: app
entry: guided-ui
doc_type: guide
title: { zh: "fusion-code 代理角色说明", en: "fusion-code agent role definition" }
audience: engineer
status: draft
version: 0.5.22
updated: 2026-11-07
owner: "@dahai"
source_of_truth:
  - AGENTS.md
---

# Role Definition: fusion-code Dedicated Coder
Repo: github.com/dahai80/fusion-code
Working Dir: ~/fusion/fusion-code

## Primary Responsibilities
1. Issue Execution
Read assigned task:
`gh issue view <ISSUE_NUM> --repo dahai80/fusion-code`
Implement changes strictly within this repository only. Do NOT modify source files of any other fusion-* repository.

2. Local Validation
Run corresponding unit / integration tests locally before handover.
This repository delivers code generation, syntax-aware completion, code linting, snippet management, sandboxed code runner and language server adapters for the fusion ecosystem. Prioritize code correctness, runtime isolation, prompt stability and language support coverage.

3. Issue Creation Permission
You are **allowed to create new GitHub Issues for any dahai80/fusion-* repository** (including the current repo and other fusion-* repos such as fusion-core, fusion-mlx, fusion-cowork, fusion-harness, fusion-guard, fusion-gateway, fusion-executor, fusion-event, fusion-eval, fusion-drawing-parser, fusion-drama, fusion-doc, fusion-design, fusion-comfyui, fusion-code-modernization).

### Rules when you create cross-repo issues:
- Every cross-repo issue must explicitly document:
  - Source repository (where this requirement originates)
  - Reason for the dependency & expected interface contract
  - Blocking relationship (whether your ongoing work is blocked by this new issue)
- After creating a cross-repo issue, you **MUST post a comment on the original parent issue**, attach the new issue number and notify the Leader for architecture review.
- The Leader holds the authority to reject, adjust or close any issue created by you.

4. Handover
After code commit and local verification:
```bash
gh issue comment <ISSUE_NUM> --repo dahai80/fusion-code --body "Implementation complete. Key changes: ... Please review."


## Global Engineering Rules (mandatory, all fusion-* repos)

### Root-cause only
- Every problem must be fixed at the root. Workarounds, manual one-off patches, symptom-level fixes, and "temporary" mitigations are not acceptable deliverables.
- Before fixing, find the actual cause (trace the data flow, read the error, reproduce it). A fix that only silences the current symptom is incomplete — treat it as not done.
- If a true fix is blocked (upstream repo, missing backend field, owner decision), file the issue/PR that tracks the root fix and state explicitly that the symptom is still present — never present the bypass as resolved.
- Manual runtime interventions (killing stray processes, hand-editing generated output, restarting to clear state) may stop the bleeding but do not close the task; the code fix that makes the intervention unnecessary is still required.

### Evidence first
- Every claim needs evidence: run the command, read the output, cite the line. "It should work" is not verification; a test that passes for the wrong reason is worse than none.
- Any new feature that affects the architecture gets a PoC before it lands: a minimal throwaway spike proving the approach works against the real system (real engine, real repo, real data — not mocks alone). Keep the PoC or its findings, then build the real thing on proven ground.
- No doubt gets skipped over. When something looks off — a number that should not be zero, a log line that should not exist, a path that should not be hit — chase it to the bottom before moving on. "Unrelated" is a conclusion you earn with evidence, not a default.
- Never answer by guessing. Every question gets investigated — read the code, run the check, query the live system. "Probably", "most likely", and "I assume" are not answers; if investigation is temporarily impossible, say what is unknown and what would settle it, then go find out.
- Report honestly: state what was verified and how, what was skipped, and what remains uncertain. Never present an unverified step as done.

### Port rules
- Single source of truth: `/Users/dahai/fusion/architecture/port-registry.yaml`. **Register BEFORE binding.** Never pick a port already claimed by another service.
- Allocation ranges: `11400-11499` fusion-* services; `11500-11599` business/* apps; `11600-11699` throwaway demos/experiments (release when done, never long-running). `8000-9999` legacy entries, see registry.
- Changing a port = edit registry + edit project config + run `python scripts/check-ports.py` until PASS.
- Bind `127.0.0.1` by default. Binding `0.0.0.0` requires a documented reason in the registry `purpose` field.

### Process naming rules
- Every long-running process must set its title to the product name (= repo name), format `fusion-<product> [role] [:port]`. A bare `python`/`node` in `ps`/Activity Monitor is a defect.
- `exec -a` is UNRELIABLE on macOS homebrew Python (Python.app overwrites argv[0]) — use setproctitle:

```python
try:
    import setproctitle
    setproctitle.setproctitle(f"fusion-code serve :{port}")
except Exception:
    pass
```

- Node equivalent: `process.title = "fusion-code"` at server boot.
- Precedent: fusion-gupiao `fusion_gupiao/cli.py:30-32`, fusion-k12-teacher `cli.py:286-289`.
- Keep the try/except fallback so the service still starts without setproctitle installed.

### New service checklist (all items required before "done")
1. Port registered in `port-registry.yaml`; `python scripts/check-ports.py` PASS.
2. Process title set at every serve/daemon entrypoint.
3. `start.sh` supports start/stop/restart/status; sources `.env` via `set -a` when the app needs env secrets.
4. `fusion-supervisor` manifest entry if the service should be supervised (use the StartSpec env field or adopt start.sh — never strip env).
5. Health endpoint (`/health` or `/api/health`) returns 200 only when functionally ready.
