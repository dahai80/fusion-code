#!/usr/bin/env bash
# TB2 spike S1 runner (fusion-code#390). Preconditions, all verified in the
# preflight (docs/research/tb2-anchor-design.md §3):
#   - harbor CLI installed (uv tool install harbor)
#   - docker running; engine auth reachable from containers
#     (/v1/models in-container: 200 with key, 401 without)
#   - bench-integrity gate: engine holds ONLY bench-relevant models,
#     machine load < 8 (see watcher rule)
# Serves the freshly built fusion-code binary over a host-static port,
# then runs harbor on ONE task (fix-git) with the custom fusion-code agent.
set -euo pipefail

REPO=${REPO:-/Users/dahai/fusion/.worktrees/fc-textrec}
KEY=$(python3 -c "import json;print(json.load(open('$HOME/.fusion-mlx/settings.json'))['auth']['api_key'])")
MODEL=${MODEL:-Qwen3.8-27B-4bit-mtp}
TASK=${TASK:-fix-git}
SERVE_PORT=${SERVE_PORT:-18765}
ENGINE_URL=${ENGINE_URL:-http://host.docker.internal:11434}

echo "[s1] building fusion-code binary"
cd "$REPO" && bun run build
mkdir -p /tmp/tb2-serve && cp ./fusion-code /tmp/tb2-serve/fusion-code

echo "[s1] serving binary on :$SERVE_PORT"
cd /tmp/tb2-serve
python3 -m http.server "$SERVE_PORT" --bind 127.0.0.1 &
SERVE_PID=$!
trap 'kill $SERVE_PID 2>/dev/null || true' EXIT
sleep 1

echo "[s1] sanity: binary URL reachable from a container"
docker run --rm curlimages/curl:latest -s -o /dev/null \
    -w "binary fetch: %{http_code} (%{size_download} bytes)\n" \
    "http://host.docker.internal:$SERVE_PORT/fusion-code"

echo "[s1] running harbor: task=$TASK agent=fusion-code model=$MODEL"
cd "$REPO/benchmarks/tb2"
export FUSION_CODE_TB2_BINARY_URL="http://host.docker.internal:$SERVE_PORT/fusion-code"
export FUSION_CODE_TB2_ENGINE_URL="$ENGINE_URL"
export FUSION_CODE_TB2_ENGINE_KEY="$KEY"
export FUSION_CODE_TB2_MODEL="$MODEL"
export PYTHONPATH="$REPO/benchmarks/tb2"
# Single 27B engine: concurrency MUST stay 1.
exec harbor run --dataset terminal-bench@2.0 --agent fusion-code \
    --model "local/$MODEL" --n-concurrent 1 --task "$TASK" "$@"
