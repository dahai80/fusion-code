#!/bin/sh
# Reference PreToolUse architecture gate hook (fusion-code issue #590).
#
# Blocks Write/Edit/NotebookEdit until the current session has recorded the
# architecture checklist confirmations. Gate content is user-configurable:
# edit the CHECKLIST items below (or point them at your own convention doc).
#
# Install in .fusion-code/settings.json:
#   "hooks": {
#     "PreToolUse": [
#       { "matcher": "Write|Edit|NotebookEdit",
#         "hooks": [ { "type": "command", "command": "sh .fusion-code/hooks/arch-gate.sh" } ] }
#     ]
#   }
#
# Contract:
# - Reads the hook payload (JSON) on stdin: session_id, tool_name, tool_input.
# - Exit 2 (or JSON permissionDecision "deny") blocks the tool call; stderr is
#   surfaced to the agent as the deny reason.
# - Exit 0 allows. Any other exit / crash denies by default
#   (preToolUseHookFailClosed defaults to true).
#
# Confirmations are recorded per session in
# .fusion-code/arch-gate/<session_id>.confirmed — the agent (or you) creates
# this file after actually answering the checklist, one "id: ok" line per item.

set -u

PAYLOAD=$(cat)

TOOL_NAME=$(printf '%s' "$PAYLOAD" | sed -n 's/.*"tool_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)
SESSION_ID=$(printf '%s' "$PAYLOAD" | sed -n 's/.*"session_id"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)

# Only gate file-mutating tools; everything else passes through untouched.
case "$TOOL_NAME" in
    Write|Edit|NotebookEdit) ;;
    *) exit 0 ;;
esac

PROJECT_DIR=${FUSION_PROJECT_DIR:-$(pwd)}
GATE_DIR="$PROJECT_DIR/.fusion-code/arch-gate"
MARKER="$GATE_DIR/$SESSION_ID.confirmed"

# User-configurable gate content: id|description. Add or replace freely.
CHECKLIST="
L0-L4|Code is placed in the correct architecture layer (L0 platform through L4 application).
reuse|Existing shared components were checked before writing anything new (no wheel reinvention).
thin-glue|New code is thin glue in an allowed category, not a parallel framework.
capability-gap|If this fills a capability gap, the gap protocol (issue/PR reference) was followed.
"

fail() {
    echo "Architecture gate: not confirmed for this session. Before writing code, answer each item and write one 'id: ok' line per item to:" >&2
    echo "  $MARKER" >&2
    echo "" >&2
    echo "Checklist:" >&2
    printf '%s\n' "$CHECKLIST" | while IFS='|' read -r id desc; do
        [ -n "$id" ] || continue
        echo "  [$id] $desc" >&2
    done
    exit 2
}

if [ ! -f "$MARKER" ]; then
    fail
fi

CONFIRMED=$(printf '%s\n' "$CHECKLIST" | while IFS='|' read -r id desc; do
    [ -n "$id" ] || continue
    grep -q "^$id:[[:space:]]*ok$" "$MARKER" || echo "$id"
done)
if [ -n "$CONFIRMED" ]; then
    for id in $CONFIRMED; do
        echo "Architecture gate: checklist item '$id' not confirmed in $MARKER (expected line '$id: ok')." >&2
    done
    exit 2
fi

exit 0
