#!/bin/bash
# Memory soak wrapper: runs the soak harness under /usr/bin/time -l and
# parses peak RSS into the machine-readable SOAK line used by CI.
# Usage: ./scripts/memory-soak.sh [extra memory-soak.ts args]
set -euo pipefail
cd "$(dirname "$0")/.."

TIMEOUT_S=${SOAK_TIMEOUT_S:-1800}

/usr/bin/time -l bun run scripts/memory-soak.ts "$@" > /tmp/fc-soak-stdout.$$ 2> /tmp/fc-soak-stderr.$$ &
TIME_PID=$!

SECS=0
until kill -0 "$TIME_PID" 2>/dev/null; do
    SECS=$((SECS + 1))
    if [ "$SECS" -ge "$TIMEOUT_S" ]; then
        echo "SOAK timeout after ${TIMEOUT_S}s" >&2
        kill -9 "$TIME_PID" 2>/dev/null || true
        exit 1
    fi
    sleep 1
done
wait "$TIME_PID" || EXIT=$?
EXIT=${EXIT:-0}

MAX_RSS=$(grep -E 'maximum resident' /tmp/fc-soak-stderr.$$ | tail -1 | grep -Eo '[0-9]+' | head -1)

cat /tmp/fc-soak-stdout.$$
rm -f /tmp/fc-soak-stdout.$$ /tmp/fc-soak-stderr.$$

if [ -n "$MAX_RSS" ]; then
    echo "SOAK maxRSS_bytes=${MAX_RSS}"
else
    echo "SOAK maxRSS_bytes=unparsed (no 'maximum resident' line)" >&2
    exit 1
fi
exit "$EXIT"
