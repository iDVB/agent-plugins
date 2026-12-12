#!/bin/sh
# SessionStart self-test for secret-guard.
#
# Claude Code FAILS OPEN when a hook crashes, emits non-JSON, or cannot be executed at
# all (verified 2026-09-17 against 2.1.274: in all three cases the command ran normally
# and nothing was reported). A silently broken guard is worse than no guard, because
# everyone believes they are protected.
#
# So this runs at session start, in POSIX sh with no node dependency of its own, proves
# the guard actually denies a canary, and shouts into the session context if it does not.
# stdout from a SessionStart hook is added to Claude's context, so the model is told too.

# `--harness codex` (hooks/codex.json): Codex has no ask, so the ask canary must be denied there.
HARNESS=claude
[ "$1" = "--harness" ] && [ "$2" = "codex" ] && HARNESS=codex

DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
HOOK="$DIR/pretooluse.mjs"
RUNNER="$DIR/run-filtered.mjs"
CANARY='{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"doppler secrets --project global --config dev"}}'
# agent guard (lib/agent-guard.mjs): an agent never writes Actions secrets (deny), and a workflow
# dispatch waits for the human's yes (ask; no gh lookup for a dispatch, so no network here)
CANARY_AGENT='{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"gh secret set CANARY --body x"}}'
CANARY_ASK='{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"gh workflow run canary.yml"}}'

fail() {
  printf '%s\n' "================ SECRET-GUARD IS NOT WORKING ================"
  printf '%s\n' "$1"
  printf '%s\n' ""
  printf '%s\n' "Claude Code fails OPEN when a hook cannot run, so secret redaction and the"
  printf '%s\n' "blocks on value-printing commands are NOT in effect in this session."
  printf '%s\n' ""
  printf '%s\n' "Until it is fixed: do not run any command that could print a credential"
  printf '%s\n' "(doppler secrets, doppler configure, aws secretsmanager get-secret-value,"
  printf '%s\n' "gh auth token, env dumps, curl -v against an authenticated endpoint), do not merge or"
  printf '%s\n' "approve PRs or dispatch workflows without the user's explicit yes in chat, and do not"
  printf '%s\n' "touch repo settings or prod (Doppler prd, prod account/stacks)."
  printf '%s\n' "Tell the user immediately. Do not disable the hook to make this message stop."
  printf '%s\n' "============================================================"
  exit 0
}

command -v node >/dev/null 2>&1 || fail "node is not on PATH, so the guard's hooks cannot execute at all."
[ -f "$HOOK" ] || fail "Missing $HOOK"
[ -f "$RUNNER" ] || fail "Missing $RUNNER"

OUT=$(printf '%s' "$CANARY" | node "$HOOK" --harness "$HARNESS" 2>/dev/null) || fail "The PreToolUse hook exited non-zero on a canary payload."

case "$OUT" in
  *'"permissionDecision":"deny"'*) : ;;
  *) fail "The guard did NOT deny a canary \`doppler secrets\` command. Response was: ${OUT:-<empty>}" ;;
esac

OUT=$(printf '%s' "$CANARY_AGENT" | node "$HOOK" --harness "$HARNESS" 2>/dev/null) || fail "The PreToolUse hook exited non-zero on the agent-guard canary."
case "$OUT" in
  *'"permissionDecision":"deny"'*'agent-guard'*) : ;;
  *) fail "The agent guard did NOT deny a canary \`gh secret set\` command (settings/prod/credential blocks are off). Response was: ${OUT:-<empty>}" ;;
esac

OUT=$(printf '%s' "$CANARY_ASK" | node "$HOOK" --harness "$HARNESS" 2>/dev/null) || fail "The PreToolUse hook exited non-zero on the ask canary."
WANT=ask
[ "$HARNESS" = codex ] && WANT=deny
case "$OUT" in
  *"\"permissionDecision\":\"$WANT\""*'agent-guard'*) : ;;
  *) fail "The agent guard did NOT ask before a canary \`gh workflow run\` (merges, approvals and workflow dispatches would run without your yes). Response was: ${OUT:-<empty>}" ;;
esac

# Silent on success: a passing self-test should cost nothing in context.
exit 0
