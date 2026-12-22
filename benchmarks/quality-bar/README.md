# Standing quality bar (#550)

## Pinned subset

`subset.json` is the source of truth. It selects 35 unique tasks: 15 deterministic harness-gain tasks and the frozen 20-task TB2 A20 subset. TB2 source is immutable revision `2fd12b88aafdd04a52c298e3940bcb189f9766d6`; the runner clones or fetches that revision and rejects a different checkout.

The subset digest is SHA256 over the canonical task list plus SHA256 of the local source-suite files and TB2 census. Current digest:

```text
b588c6fb92a9944d1dd55c37ceafc3c7b956473f99dd08084bdad48fdae355fc
```

Recompute it with the dry-run command below whenever any source file changes. The runner rejects reports whose digest does not match the checked-out sources.

## Evaluator commands

Run from the repository root. Use a new output directory for every candidate. No model execution occurs during a dry run and it never writes a passing verdict.

```bash
python3 -I benchmarks/quality-bar/run-quality-bar.py \
    --model Qwen3.8-27B-OptiQ-4bit \
    --commit "$(git rev-parse HEAD)" \
    --output /tmp/fusion-quality-candidate \
    --dry-run

python3 -I benchmarks/quality-bar/run-quality-bar.py \
    --model Qwen3.8-27B-OptiQ-4bit \
    --commit "$(git rev-parse HEAD)" \
    --output /tmp/fusion-quality-candidate
```

The second command runs TB2 then harness-gain sequentially, collects independent verifier results automatically, validates all 35 rows, and writes `gate-result.json`. Both sources use gateway `http://127.0.0.1:11432/v1`; benchmark subprocesses pin both `FUSION_MODEL` and `FUSION_MLX_MODEL`. Engine credentials are read without printing them.

### Dedicated-engine isolation (shared machines)

On a machine where other clients keep using the shared engine, route the run through a dedicated single-model engine instance instead of the gateway: `--engine-url http://127.0.0.1:<port>` re-points both sources, and `--engine-log <path>` re-points the A20 foreign-traffic watcher at the dedicated instance's log. The watcher on the shared engine log would abort the run (exit 9) on unrelated traffic even though the run itself is isolated. Pass the bare engine base URL without a trailing `/v1`: fusion-code appends `/v1/models` and `/v1/chat/completions` itself, so a `/v1`-suffixed base produces `404 /v1/v1/models` and every task fails before inference.

```bash
# Dedicated instance (example: free local port, single pinned model, same engine key).
cd ~/fusion/fusion-mlx && source .venv/bin/activate
KEY=$(python3 -c "import json; print(json.load(open('$HOME/.fusion-mlx/settings.json'))['api_key'])")
nohup fusion-mlx serve --model "$HOME/.fusion-mlx/models/<model-id>" \
    --port 11445 --host 127.0.0.1 --api-key "$KEY" > /tmp/fc-baseline-engine.log 2>&1 &

python3 -I benchmarks/quality-bar/run-quality-bar.py \
    --model qwen3.5-4b-4bit-mtp \
    --commit "$(git rev-parse HEAD)" \
    --output /tmp/fusion-quality-candidate \
    --engine-url http://127.0.0.1:11445 \
    --engine-log /tmp/fc-baseline-engine.log
```

`commands.json` records every exact argument and non-secret environment override. `evidence-contract.json` records the digest, identities, budgets, permissions and schema. `run-state.json` binds collection to the isolated run start, model, commit and digest. TB2 uses its own jobs directory, source checkout and mirror; stale or duplicate trial results are rejected.

Manual collection is only for evidence produced by the matching isolated run:

```bash
python3 -I benchmarks/quality-bar/run-quality-bar.py \
    --model Qwen3.8-27B-OptiQ-4bit \
    --commit "$(git rev-parse HEAD)" \
    --collect-harness /tmp/fusion-quality-candidate/harness-gain \
    --collect-tb2 /tmp/fusion-quality-candidate/tb2-a20 \
    --output /tmp/fusion-quality-candidate
```

Compare a candidate against a complete incumbent report with both commit identities:

```bash
python3 -I benchmarks/quality-bar/run-quality-bar.py \
    --model Qwen3.8-27B-OptiQ-4bit \
    --commit "$(git rev-parse HEAD)" \
    --validate /tmp/fusion-quality-candidate/candidate-report.json \
    --incumbent <incumbent-commit> \
    --incumbent-report /tmp/fusion-quality-incumbent/candidate-report.json \
    --output /tmp/fusion-quality-comparison
```

The candidate and incumbent must use the same subset digest, model, harness, permissions and budgets. Every previously resolved task that becomes unresolved is a regression. Protected failure families are reported only when such a regression affects their tasks; unchanged failures are not new regressions. `comparison.json` reports paired discordant tasks, resolution delta and an approximate 95% paired interval.

## Result schema

`gate-result.json` contains schema version, candidate/incumbent identities, pass/fail state, failures and the candidate report. `candidate-report.json` is the standalone report consumed by `--validate` and `--incumbent-report`. The candidate report requires:

- `schema_version`, `subset_digest`, `model`, `harness`, `commit`;
- `generated_at`, `started_at`, `budgets`, `permissions`;
- `task_count`, `total`, `resolved`, `generation_failures`, `tool_failures`, `retries`;
- `wall_seconds`, `tokens_in`, `tokens_out`, `valid`, `failures`, `rows`.

Every row requires:

- `id`, `source`, `resolved` (boolean independent verifier verdict), `evaluator`;
- `generation_failure` (boolean), `tool_failures`, `retries`;
- `wall_seconds`, `tokens_in`, `tokens_out`, `failure_provenance`.

`attempts` is additionally emitted by the collectors to distinguish branch retries from total tool calls. TB2 rows require evaluator `harbor-verifier`; harness-gain rows require `harness-gain-deterministic-verifier`. A bounded `error_max_turns` or `error_max_duration` result may have a nonzero process exit only when the independent verifier rejects the task and all terminal usage/model evidence is present. It is recorded as `turn-budget-exhausted` or `generation-timeout`, never as resolved. Any other execution error or nonzero exit is rejected, as is a bounded error contradicted by verifier success.

The gate rejects empty, partial, stale, duplicate, unexpected or malformed rows; missing independent evaluators; zero input-token evidence; unknown evaluators; digest/model/harness/commit mismatch; invalid timestamps, budgets or permissions; inconsistent aggregates; explicit failures; and invalid reports marked valid. `patch_produced`, exit code zero, a nonempty diff or transcript success claims never count as resolution.

Harness-gain resolution comes only from deterministic file/command/pytest verifiers. Branch-retry transcripts contribute tool failures and retries alongside the initial attempt. TB2 resolution comes only from a binary Harbor verifier reward after model, source revision, trial freshness, token usage, stream transcript and process-exit evidence checks.

## Budgets and contract tests

Pinned execution identity:

```json
{
    "harness_gain_max_turns": 12,
    "harness_gain_wall_seconds": 900,
    "tb2_max_turns": 12,
    "tb2_wall_seconds": 870,
    "max_output_tokens_per_turn": 8192,
    "branch_retry": false
}
```

Permissions are `dangerously-skip-permissions` in disposable benchmark workspaces. TB2 and harness-gain run one task at a time. Harness collection rejects nonzero process exits except the bounded outcomes described above, and rejects stale summaries. Both launchers pass a one-second-earlier `--max-duration` (TB2 869 seconds, harness-gain 899 seconds) before the outer 870/900-second hard kill, so bounded runs can retain their terminal usage and model evidence. A hard-killed stream, verifier timeout, missing verifier verdict, missing terminal usage or nonpositive token totals remains invalid and cannot be recast as a valid failed task. Optional `TB2_VERIFIER_UV_PYTHON_INSTALL_MIRROR` and `TB2_VERIFIER_UV_DEFAULT_INDEX` values are forwarded to Harbor verifier environments for reliable dependency setup; they do not change task assertions or agent inference.

TB2 stages `benchmarks/tb2/verifier-bash-env.sh` in the run's `tb2-a20` directory, mounts it read-only at `/tmp/fusion-code-verifier-bash-env.sh`, and passes its path as `BASH_ENV` through Harbor's verifier environment. Harbor uses `docker compose exec`, so setting `BASH_ENV` only in the container image is not sufficient. The startup script rewrites only known Ubuntu archive, security and ARM `ubuntu-ports` URLs to `TB2_VERIFIER_UBUNTU_MIRROR` (default `https://mirrors.aliyun.com/ubuntu`) and its derived ports mirror. It normalizes trailing slashes and uses explicit `http://` apt transport because minimal Ubuntu images can lack CA roots. Apt signature and package-hash verification stay enabled. Task test scripts and assertions are unchanged.

The staged startup file is syntax-checked, and `commands.json` records its SHA-256 digest plus the non-secret verifier environment. A failed mount, startup or dependency download fails visibly; it is not converted into a verifier verdict. Set `TB2_VERIFIER_UBUNTU_MIRROR` empty to disable Ubuntu source rewriting, or override it and optional `TB2_VERIFIER_PORTS_MIRROR` for another mirror. A disposable native-ARM Harbor probe verified the read-only startup mount, `ubuntu-ports` rewrite and signed apt downloads: 37.6 MB in 49 seconds, one trial with zero exceptions in 63 seconds. This infrastructure probe is not quality evidence. If an explicitly enabled branch retry runs, both attempts must be present: input/output tokens, wall time and timeout provenance are aggregated, and both attempts require generation evidence. An automatic engine-recovery retry preserves the initial log, transcript and attempt evidence before retrying; its cost and retry count are included. Stream `api_retry` events count as retries.

Both sources require the headless stream `result.modelUsage` to contain exactly the requested model, not merely a matching self-declared summary identity. They require a boolean `is_error` execution outcome. Accepted bounded outcomes still require an independent verifier rejection; tool-error loops and other execution failures always reject a contradictory successful verifier reward and cannot be collected as bounded tasks. TB2 requires an integer `process_exit_code` for every attempt, including timeouts; harness-gain requires its recorded child exit code.

Synthetic contract tests exercise cancellation/timeout provenance, malformed reports, stale/duplicate evidence and comparison regressions; they do not execute a model or establish a quality score.

```bash
python3 -I -m unittest discover -s benchmarks/quality-bar/tests -v
bash -n benchmarks/tb2/run-a20.sh
```

## Current evidence status

No complete live 35-task candidate/incumbent report exists yet. This issue remains open until real independent evidence is attached. Dry runs and synthetic contract tests are not a quality baseline and are never presented as one. Each promoted fix must name its originating real episode, training/evaluation artifact digest, gate decision and same-subset before/after result; negative results remain recorded.
