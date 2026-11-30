#!/usr/bin/env bash
# TB2 spike S1 runner, EXTERNAL mode (fusion-code#390). TB2 task images are
# linux/amd64 and the Bun binary crashes under qemu emulation, so the agent
# loop runs on the host (darwin-arm64) and shell commands are proxied into
# the task container via FUSION_CODE_SHELL_PREFIX (docker exec). The repo
# dir is mirrored: docker cp out of the image, then bind-mounted back at
# both the host path and the container path so shell and file tools agree.
# Preconditions, all verified in the preflight
# (docs/research/tb2-anchor-design.md §3):
#   - harbor CLI installed (uv tool install harbor)
#   - docker running; task image already pulled via docker.1ms.run + retag
#   - engine auth reachable from containers (not needed for the host agent
#     itself, which talks to localhost:11434 directly)
#   - bench-integrity gate: engine holds ONLY bench-relevant models,
#     machine load < 8 (see watcher rule)
set -euo pipefail

REPO=${REPO:-/Users/dahai/fusion/.worktrees/fc-textrec}
KEY=$(python3 -c "import json;print(json.load(open('$HOME/.fusion-mlx/settings.json'))['auth']['api_key'])")
MODEL=${MODEL:-Qwen3.8-27B-4bit-mtp}
TASK=${TASK:-fix-git}
IMAGE=${IMAGE:-alexgshaw/fix-git:20251031}
REPO_PATH=${REPO_PATH:-/app/personal-site}
MIRROR=/tmp/tb2-s1/mirror
SHELL_DIR=/tmp/tb2-shell
ENGINE_URL=${ENGINE_URL:-http://localhost:11434}

echo "[s1] building host fusion-code binary (darwin native, no emulation)"
cd "$REPO" && bun run ./scripts/build.ts --compile
HOST_BIN=./dist/fusion-code
mkdir -p "$HOME/.local/bin" && cp "$HOST_BIN" "$HOME/.local/bin/fusion-code"
"$HOME/.local/bin/fusion-code" --version

echo "[s1] mirroring $REPO_PATH out of image $IMAGE"
rm -rf "$MIRROR" && mkdir -p "$MIRROR" "$SHELL_DIR"
CID=$(docker create "$IMAGE")
trap 'docker rm -f "$CID" >/dev/null 2>&1 || true' EXIT
docker cp "$CID:$REPO_PATH/." "$MIRROR/"
docker rm "$CID" >/dev/null
ls "$MIRROR" | head -5
trap - EXIT

echo "[s1] staging task dir"
TASKDIR=/tmp/tb2-s1/$TASK
if [ ! -d /tmp/tb2-inspect/$TASK ]; then
    git clone --depth 1 --filter=blob:none --sparse \
        https://github.com/laude-institute/terminal-bench-2 /tmp/tb2-inspect
    git -C /tmp/tb2-inspect sparse-checkout set "$TASK"
fi
rm -rf "$TASKDIR" && mkdir -p /tmp/tb2-s1
cp -r "/tmp/tb2-inspect/$TASK" "$TASKDIR"

echo "[s1] running harbor (external agent): task=$TASK"
cd "$REPO/benchmarks/tb2"
export FUSION_CODE_TB2_MIRROR_DIR="$MIRROR"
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
# Single 27B engine: concurrency MUST stay 1.
exec harbor run -p "$TASKDIR" \
    --agent fusion_code_agent_external:FusionCodeExternal \
    --mounts "$MOUNTS" \
    --n-concurrent 1 "$@"
