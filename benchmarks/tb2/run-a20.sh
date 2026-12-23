#!/usr/bin/env bash
# TB2 A20 baseline runner (fusion-code#390). Runs the frozen 20-task subset
# (see README "Subset A20") sequentially with the external-mode adapter.
# Single 27B engine: concurrency MUST stay 1 — tasks run one at a time.
# Per the census note, image pulls are recorded separately from agent wall
# time (first run per image dominates; later runs hit the local cache).
# Preconditions: same as spike-s1.sh (harbor, docker/OrbStack up, task
# images pulled via docker.1ms.run + retag, engine gate clean, exclusive
# engine window — foreign-model traffic starves the 27B, see T05/S1 r6).
set -euo pipefail

# Engine-window watcher: two modes.
# - pinned (default): the 27B is pinned via the fusion-mlx#1802 generic pin
#   route, so foreign requests can no longer evict it — they only add
#   compute contention (wall degradation; A20 scores resolve, not wall).
#   Foreign traffic is COUNTED and reported per task, never aborts.
# - strict (A20_STRICT=1): pre-pin behavior — any foreign-model request
#   voids the run at the task boundary (exit 9).
LOGFILE=${FUSION_MLX_LOG:-$HOME/.fusion-mlx/logs/server.log}
STRICT=${A20_STRICT:-0}
FOREIGN_TOTAL=0
WATCH_START=$(date '+%Y-%m-%dT%H:%M')
WATCH_FLAG=/tmp/a20-watcher-flag.$$
WATCH_PID=""
# The watcher writes any foreign-model request line into the flag file; the
# main loop checks the file between tasks (a pipeline subshell cannot kill
# the parent, so detection must be file-based, not exit-code-based).
start_watcher() {
    rm -f "$WATCH_FLAG"
    (
        tail -n 0 -F "$LOGFILE" 2>/dev/null \
            | grep --line-buffered -E "OpenAI /chat: model=" \
            | grep --line-buffered -vE "model=(Qwen3.8-27B-4bit-mtp|mlx-community--Qwen3.5-4B-MLX-4bit|Qwen3.5-4B)" \
            | grep --line-buffered -v -F -e "$WATCH_EXCLUDE_PATTERN" \
            | while read -r line; do
                printf '%s\n' "$line" >> "$WATCH_FLAG"
            done
    ) &
    WATCH_PID=$!
}
stop_watcher() {
    [ -n "$WATCH_PID" ] && kill "$WATCH_PID" 2>/dev/null || true
    WATCH_PID=""
}
trap stop_watcher EXIT INT TERM
watcher_hit() {
    [ -s "$WATCH_FLAG" ]
}

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
REPO=${REPO:-$(cd "$SCRIPT_DIR/../.." && pwd)}
KEY=$(python3 - <<'PY'
import json
import os
from pathlib import Path
key = os.environ.get("FUSION_ENGINE_KEY", "")
if not key:
    settings = json.loads((Path.home() / ".fusion-mlx/settings.json").read_text())
    key = settings.get("api_key") or (settings.get("auth") or {}).get("api_key") or ""
if not key:
    raise SystemExit("fusion-mlx engine key is missing")
print(key)
PY
)
MODEL=${MODEL:-Qwen3.8-27B-4bit-mtp}
WATCH_EXCLUDE_PATTERN="model=$MODEL"
HOST_BINARY="$REPO/dist/fusion-code"
A20_OUTPUT=${A20_OUTPUT:-$REPO/benchmarks/tb2/jobs}
MIRROR_ROOT=${TB2_MIRROR_ROOT:-/tmp/tb2-a20}
TB2_SOURCE_PATH=${TB2_SOURCE_PATH:-/tmp/tb2-inspect}
TB2_SOURCE_REVISION=${TB2_SOURCE_REVISION:-2fd12b88aafdd04a52c298e3940bcb189f9766d6}
SHELL_DIR=${TB2_SHELL_DIR:-/tmp/tb2-shell}
ENGINE_URL=${ENGINE_URL:-http://localhost:11434}
# Comma-separated subset override (spike-style single task debugging).
TASKS=${TASKS:-code-from-image,count-dataset-tokens,dna-insert,financial-document-processor,gcode-to-text,kv-store-grpc,merge-diff-arc-agi-task,polyglot-c-py,pytorch-model-cli,raman-fitting,regex-log,reshard-c4-data,sqlite-db-truncate,sqlite-with-gcov,cancel-async-tasks,dna-assembly,llm-inference-batching-scheduler,protein-assembly,torch-pipeline-parallelism,torch-tensor-parallelism}
VERIFIER_ENV_ARGS=()
VERIFIER_BASH_ENV=${TB2_VERIFIER_BASH_ENV:-$A20_OUTPUT/verifier-bash-env.sh}
mkdir -p "$(dirname "$VERIFIER_BASH_ENV")"
VERIFIER_BASH_ENV_DIR=$(cd "$(dirname "$VERIFIER_BASH_ENV")" && pwd)
export TB2_VERIFIER_BASH_ENV="$VERIFIER_BASH_ENV_DIR/$(basename "$VERIFIER_BASH_ENV")"
if [ ! -f "$TB2_VERIFIER_BASH_ENV" ]; then
    cp "$SCRIPT_DIR/verifier-bash-env.sh" "$TB2_VERIFIER_BASH_ENV"
fi
sh -n "$TB2_VERIFIER_BASH_ENV"
VERIFIER_ENV_ARGS+=(--verifier-env "BASH_ENV=/tmp/fusion-code-verifier-bash-env.sh")
if [ -n "${TB2_VERIFIER_UBUNTU_MIRROR:-}" ]; then
    VERIFIER_ENV_ARGS+=(--verifier-env "TB2_VERIFIER_UBUNTU_MIRROR=$TB2_VERIFIER_UBUNTU_MIRROR")
fi
for VERIFIER_ENV_NAME in UV_PYTHON_INSTALL_MIRROR UV_DEFAULT_INDEX; do
    VERIFIER_ENV_VALUE=$(printenv "TB2_VERIFIER_${VERIFIER_ENV_NAME}" || true)
    if [ -n "$VERIFIER_ENV_VALUE" ]; then
        VERIFIER_ENV_ARGS+=(--verifier-env "${VERIFIER_ENV_NAME}=${VERIFIER_ENV_VALUE}")
    fi
done
echo "[a20] verifier Bash environment: $TB2_VERIFIER_BASH_ENV"
echo "[a20] verifier dependency mirrors configured: ${VERIFIER_ENV_ARGS[*]}"

echo "[a20] building host fusion-code binary"
cd "$REPO" && bun run ./scripts/build.ts --compile
# macOS ad-hoc signature race: exec right after copy can hit SIGKILL while the
# kernel verifies a half-flushed signature (also seen when a concurrent build
# rewrites the binary between trials). Force re-sign + settle before exec.
if command -v codesign >/dev/null 2>&1; then
    codesign --force --sign - "$HOST_BINARY" >/dev/null 2>&1 || true
fi
sleep 2
"$HOST_BINARY" --version

if [ ! -d "$TB2_SOURCE_PATH/.git" ]; then
    git clone --filter=blob:none \
        https://github.com/laude-institute/terminal-bench-2 "$TB2_SOURCE_PATH"
fi
git -C "$TB2_SOURCE_PATH" fetch --depth 1 origin "$TB2_SOURCE_REVISION"
git -C "$TB2_SOURCE_PATH" checkout --detach "$TB2_SOURCE_REVISION"
SOURCE_ACTUAL=$(git -C "$TB2_SOURCE_PATH" rev-parse HEAD)
[ "$SOURCE_ACTUAL" = "$TB2_SOURCE_REVISION" ] || {
    echo "[a20] source revision mismatch: $SOURCE_ACTUAL"
    exit 1
}
echo "[a20] TB2 source revision: $SOURCE_ACTUAL"
export FUSION_CODE_TB2_SOURCE_REVISION="$SOURCE_ACTUAL"
export FUSION_CODE_TB2_MODEL="$MODEL"

echo "[a20] task list: $TASKS" | tr ',' '\n' | sed 's/^/  /'
start_watcher
echo "[a20] foreign-traffic watcher armed (baseline=$WATCH_START)"
FAIL=0
IFS=',' read -ra LIST <<< "$TASKS"
for TASK in "${LIST[@]}"; do
    TASKDIR="$MIRROR_ROOT/$TASK/task"
    REPO_PATH=$(python3 - "$TASK" <<'PY'
import sys, re, os
from pathlib import Path
task = sys.argv[1]
dockerfile = Path(os.environ['TB2_SOURCE_PATH']) / task / 'environment' / 'Dockerfile'
text = dockerfile.read_text(errors='replace') if dockerfile.exists() else ''
matches = re.findall(r'^WORKDIR\s+(\S+)', text, re.MULTILINE)
print(matches[-1] if matches else '/app')
PY
)
    IMAGE=$(python3 - "$TASK" <<'PY'
import sys, re, os
from pathlib import Path
toml = Path(os.environ['TB2_SOURCE_PATH']) / sys.argv[1] / 'task.toml'
m = re.search(r'docker_image\s*=\s*"([^"]+)"', toml.read_text(errors='replace'))
print(m.group(1) if m else '')
PY
)
    echo "[a20] === $TASK (image=$IMAGE repo=$REPO_PATH) ==="
    if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
        T0=$(date +%s)
        if ! docker pull "docker.1ms.run/$IMAGE" >/dev/null 2>&1; then
            echo "[a20] $TASK: image pull FAILED, skipping"; FAIL=$((FAIL+1)); continue
        fi
        docker tag "docker.1ms.run/$IMAGE" "$IMAGE"
        echo "[a20] $TASK: image pull took $(( $(date +%s) - T0 ))s (recorded separately)"
    fi
    rm -rf "$MIRROR_ROOT/$TASK" && mkdir -p "$MIRROR_ROOT/$TASK/mirror" "$TASKDIR"
    cp -r "$TB2_SOURCE_PATH/$TASK/." "$TASKDIR/"
    # Census finding: every TB2 task sets allow_internet=true (task level);
    # the frozen A20 tasks are fully local, so the agent never needs
    # egress. Default stays PUBLIC for official-TB2 parity; set
    # NETWORK_POLICY=offline to stage no-network (harbor egress-control
    # sidecar, untested on OrbStack — validate before trusting).
    if [ "${NETWORK_POLICY:-public}" = "offline" ]; then
        sed -i '' 's/^allow_internet = true$/network_mode = "no-network"/' "$TASKDIR/task.toml"
        grep -q 'network_mode = "no-network"' "$TASKDIR/task.toml" || {
            echo "[a20] $TASK: failed to stage no-network policy, skipping"; FAIL=$((FAIL+1)); continue
        }
    fi
    CID=$(docker create "$IMAGE")
    docker cp "$CID:$REPO_PATH/." "$MIRROR_ROOT/$TASK/mirror/" || {
        echo "[a20] $TASK: docker cp of $REPO_PATH failed (repo path guess wrong?), skipping"
        docker rm "$CID" >/dev/null 2>&1 || true; FAIL=$((FAIL+1)); continue
    }
    docker rm "$CID" >/dev/null

    export FUSION_CODE_TB2_MIRROR_DIR="$MIRROR_ROOT/$TASK/mirror"
    export FUSION_CODE_TB2_SHELL_DIR="$SHELL_DIR"
    export FUSION_CODE_TB2_REPO_PATH="$REPO_PATH"
    export FUSION_CODE_TB2_ENGINE_URL="$ENGINE_URL"
    export FUSION_CODE_TB2_ENGINE_KEY="$KEY"
    export FUSION_CODE_TB2_MODEL="$MODEL"
    # Eval-gate arm (#389): set FUSION_CODE_TB2_ADAPTER to a LoRA adapter
    # dir to route chat requests through the engine's (model, adapter)
    # instance. Unset = base model (default arm, unchanged behavior).
    if [ -n "${FUSION_CODE_TB2_ADAPTER:-}" ]; then
        export FUSION_CODE_TB2_ADAPTER
    fi
    export FUSION_CODE_TB2_HOST_BINARY="$HOST_BINARY"
    export PYTHONPATH="$REPO/benchmarks/tb2"
    MOUNTS=$(python3 -c "
import json, os
mirror = os.environ['FUSION_CODE_TB2_MIRROR_DIR']
shell = os.environ['FUSION_CODE_TB2_SHELL_DIR']
repo = os.environ['FUSION_CODE_TB2_REPO_PATH']
print(json.dumps([
    {'type': 'bind', 'source': mirror, 'target': mirror},
    {'type': 'bind', 'source': mirror, 'target': repo},
    {'type': 'bind', 'source': shell, 'target': shell},
    {'type': 'bind', 'source': os.environ['TB2_VERIFIER_BASH_ENV'], 'target': '/tmp/fusion-code-verifier-bash-env.sh', 'read_only': True},
]))
")
    T0=$(date +%s)
    # Crash reports 2026-12-03 12:22/13:42: harbor-spawned fusion-code dies with
    # CODESIGNING "Taskgated Invalid Signature" when a concurrent build rewrites
    # the binary between trials. Re-sign before every trial launch.
    codesign --force --sign - "$HOST_BINARY" >/dev/null 2>&1
    if harbor run -p "$TASKDIR" \
        --agent fusion_code_agent_external:FusionCodeExternal \
        --mounts "$MOUNTS" --n-concurrent 1 \
        --jobs-dir "$A20_OUTPUT" \
        "${VERIFIER_ENV_ARGS[@]}" \
        --verifier-timeout-multiplier 2; then
        echo "[a20] $TASK: trial done in $(( $(date +%s) - T0 ))s (agent wall)"
    else
        echo "[a20] $TASK: harbor run FAILED"; FAIL=$((FAIL+1))
    fi
    if watcher_hit; then
        N=$(wc -l < "$WATCH_FLAG" | tr -d ' ')
        FOREIGN_TOTAL=$((FOREIGN_TOTAL + N))
        if [ "$STRICT" = "1" ]; then
            echo "[a20][WATCHER] FOREIGN ENGINE REQUEST DETECTED — baseline contaminated, aborting:"
            head -c 300 "$WATCH_FLAG"; echo
            echo "[a20] results of this run are VOID (attempt-1 pattern: foreign churn starves the 27B)"
            exit 9
        fi
        echo "[a20][WATCHER] $N foreign request(s) during $TASK (pin active: eviction-immune; wall may degrade — flag this task's row if it timed out)"
        : > "$WATCH_FLAG"
    fi
done

echo "[a20] complete: $(( ${#LIST[@]} - FAIL ))/${#LIST[@]} trials ran (failures: $FAIL)"
if [ "$FOREIGN_TOTAL" -gt 0 ]; then
    echo "[a20] foreign requests observed during run: $FOREIGN_TOTAL (pin mode: informational only)"
fi
echo "[a20] collect scores: harbor view jobs  (jobs land in $A20_OUTPUT)"
