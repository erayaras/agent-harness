#!/bin/bash
# Wrapper for policy-trigger.mjs (SessionStart, SubagentStart, PreToolUse). Finds node without the
# user's shell profile, passes stdin and stdout through and always exits 0 with nothing on stderr,
# so a missing node or an internal error never blocks a tool.
exec 2>/dev/null
node_bin=/opt/homebrew/bin/node
[ -x "$node_bin" ] || node_bin=$(command -v node) || exit 0
"$node_bin" "$(dirname "$0")/policy-trigger.mjs"
exit 0
