#!/bin/bash
# Memory soak wrapper: runs the soak harness under /usr/bin/time and parses
# peak RSS into the machine-readable SOAK line used by CI.
# Handles both BSD time (macOS: -l, maxRSS in bytes) and GNU time
# (Linux: -v, "Maximum resident set size (kbytes)").
# Usage: ./scripts/memory-soak.sh [extra memory-soak.ts args]
set -uo pipefail
cd "$(dirname "$0")/.."

TIMEOUT_S=${SOAK_TIMEOUT_S:-1800}
STDERR_FILE=$(mktemp)

# BSD time: -l. GNU time: -v. Probe the flag once.
TIME_FLAG="-l"
if ! /usr/bin/time -l true 2>/dev/null; then
    TIME_FLAG="-v"
fi

/usr/bin/time $TIME_FLAG bun run scripts/memory-soak.ts "$@" > /tmp/fc-soak-stdout.$$ 2> "$STDERR_FILE" &
TIME_PID=$!

SECS=0
while kill -0 "$TIME_PID" 2>/dev/null; do
    SECS=$((SECS + 1))
    if [ "$SECS" -ge "$TIMEOUT_S" ]; then
        echo "SOAK timeout after ${TIMEOUT_S}s" >&2
        kill -9 "$TIME_PID" 2>/dev/null
        rm -f "$STDERR_FILE" /tmp/fc-soak-stdout.$$
        exit 1
    fi
    sleep 1
done
wait "$TIME_PID"
EXIT=$?

MAX_RSS=""
# GNU time: "Maximum resident set size (kbytes): 224116" — convert to bytes.
GNU_KB=$(grep -E 'Maximum resident set size' "$STDERR_FILE" | tail -1 | grep -Eo '[0-9]+' | head -1)
if [ -n "$GNU_KB" ]; then
    MAX_RSS=$((GNU_KB * 1024))
else
    # BSD time: "   224116736  maximum resident set size" (bytes).
    MAX_RSS=$(grep -E 'maximum resident' "$STDERR_FILE" | tail -1 | grep -Eo '[0-9]+' | head -1)
fi

cat /tmp/fc-soak-stdout.$$
rm -f "$STDERR_FILE" /tmp/fc-soak-stdout.$$

if [ -n "$MAX_RSS" ]; then
    echo "SOAK maxRSS_bytes=${MAX_RSS}"
else
    echo "SOAK maxRSS_bytes=unparsed (no maximum resident line)" >&2
    exit 1
fi
exit "$EXIT"
