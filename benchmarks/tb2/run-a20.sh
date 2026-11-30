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

# Engine-window watcher: abort the whole run if any foreign model receives
# a request while the baseline is in flight (A20 attempt-1 was voided by
# overnight churn — other sessions' compaction jobs hit Qwen3-32B and the
# pool swapped models, starving the 27B). Bench-internal traffic = the
# 27B target + its Qwen3.5-4B spec-decode suffix only.
LOGFILE=${FUSION_MLX_LOG:-$HOME/.fusion-mlx/logs/server.log}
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

REPO=${REPO:-/Users/dahai/fusion/.worktrees/fc-textrec}
KEY=$(python3 -c "import json;print(json.load(open('$HOME/.fusion-mlx/settings.json'))['auth']['api_key'])")
MODEL=${MODEL:-Qwen3.8-27B-4bit-mtp}
MIRROR_ROOT=/tmp/tb2-a20
SHELL_DIR=/tmp/tb2-shell
ENGINE_URL=${ENGINE_URL:-http://localhost:11434}
# Comma-separated subset override (spike-style single task debugging).
TASKS=${TASKS:-code-from-image,count-dataset-tokens,dna-insert,financial-document-processor,gcode-to-text,kv-store-grpc,merge-diff-arc-agi-task,polyglot-c-py,pytorch-model-cli,raman-fitting,regex-log,reshard-c4-data,sqlite-db-truncate,sqlite-with-gcov,cancel-async-tasks,dna-assembly,llm-inference-batching-scheduler,protein-assembly,torch-pipeline-parallelism,torch-tensor-parallelism}

echo "[a20] building host fusion-code binary"
cd "$REPO" && bun run ./scripts/build.ts --compile
mkdir -p "$HOME/.local/bin" && cp ./dist/fusion-code "$HOME/.local/bin/fusion-code"
"$HOME/.local/bin/fusion-code" --version

if [ ! -d /tmp/tb2-inspect/fix-git ]; then
    git clone --depth 1 --filter=blob:none \
        https://github.com/laude-institute/terminal-bench-2 /tmp/tb2-inspect
fi

echo "[a20] task list: $TASKS" | tr ',' '\n' | sed 's/^/  /'
start_watcher
echo "[a20] foreign-traffic watcher armed (baseline=$WATCH_START)"
FAIL=0
IFS=',' read -ra LIST <<< "$TASKS"
for TASK in "${LIST[@]}"; do
    TASKDIR="$MIRROR_ROOT/$TASK/task"
    REPO_PATH=$(python3 - "$TASK" <<'PY'
import sys, re
from pathlib import Path
task = sys.argv[1]
dockerfile = Path('/tmp/tb2-inspect') / task / 'environment' / 'Dockerfile'
text = dockerfile.read_text(errors='replace') if dockerfile.exists() else ''
matches = re.findall(r'^WORKDIR\s+(\S+)', text, re.MULTILINE)
print(matches[-1] if matches else '/app')
PY
)
    IMAGE=$(python3 - "$TASK" <<'PY'
import sys, re
from pathlib import Path
toml = Path('/tmp/tb2-inspect') / sys.argv[1] / 'task.toml'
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
    cp -r "/tmp/tb2-inspect/$TASK/." "$TASKDIR/"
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
    export FUSION_CODE_TB2_HOST_BINARY="$HOME/.local/bin/fusion-code"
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
]))
")
    T0=$(date +%s)
    if harbor run -p "$TASKDIR" \
        --agent fusion_code_agent_external:FusionCodeExternal \
        --mounts "$MOUNTS" --n-concurrent 1; then
        echo "[a20] $TASK: trial done in $(( $(date +%s) - T0 ))s (agent wall)"
    else
        echo "[a20] $TASK: harbor run FAILED"; FAIL=$((FAIL+1))
    fi
    if watcher_hit; then
        echo "[a20][WATCHER] FOREIGN ENGINE REQUEST DETECTED — baseline contaminated, aborting:"
        head -c 300 "$WATCH_FLAG"; echo
        echo "[a20] results of this run are VOID (attempt-1 pattern: foreign churn starves the 27B)"
        exit 9
    fi
done

echo "[a20] complete: $(( ${#LIST[@]} - FAIL ))/${#LIST[@]} trials ran (failures: $FAIL)"
echo "[a20] collect scores: harbor view jobs  (jobs land in $REPO/benchmarks/tb2/jobs/)"
