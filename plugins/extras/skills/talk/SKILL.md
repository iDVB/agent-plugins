---
name: talk
description: Give this agent a voice — speak short spoken replies through the local voice server (Kokoro on the Mac, macOS `say` fallback) while the person talks back by dictation. Use when the user says "talk to me", "voice on", "speak your replies", "conversation mode", or invokes /talk. `/talk off` stops it.
---

> **Paths:** `${CLAUDE_PLUGIN_ROOT}` is the **extras** plugin root. Claude Code expands it. If you see it unexpanded (Codex or another agent reading this through `.agents/skills/`), it is the folder two levels above this `SKILL.md`.

# Talk — spoken replies from the agent

The person dictates their messages (Superwhisper or similar). You keep replying in text as usual **and** speak a short version through the plugin voice scripts. Full reference: `${CLAUDE_PLUGIN_ROOT}/scripts/voice/README.md`.

**Only the session the person is talking to speaks** — a coordinator, or a solo session. Workers never call `speak.mjs`, even if talk is on in their coordinator's session, and a coordinator never passes `/talk` to a worker; report to the coordinator, who decides what is worth saying aloud.

**Each worktree has its own voice.** The server gives a worktree a voice the first time it speaks and keeps it (`~/.config/fleet-voice/prefs.json`), so the person can tell coordinators in different worktrees apart. One server serves every worktree and plays one line at a time. Change this worktree's voice with `speak.mjs --set-voice <id>`; speed is shared (`--set-speed`).

## `/talk` (on)

1. Check the server: `node ${CLAUDE_PLUGIN_ROOT}/scripts/voice/speak.mjs --status`.
2. If it is not running, start it where the person can see it:
   - **Herdr (`HERDR_ENV=1`):** one console tab named `voice` per workspace. Reuse it if `herdr pane list --workspace "$HERDR_WORKSPACE_ID"` already shows one; otherwise:
     ```bash
     p=$(herdr tab create --workspace "$HERDR_WORKSPACE_ID" --cwd "$PWD" --label voice --no-focus | jq -r '.result.root_pane.pane_id')
     herdr pane run "$p" "node ${CLAUDE_PLUGIN_ROOT}/scripts/voice/server.mjs 2>&1 | { mkdir -p .fleet; tee .fleet/voice.log; }"
     herdr pane wait-output "$p" --match "voice server on" --timeout 60000
     ```
   - **No Herdr:** ask the person to run `node ${CLAUDE_PLUGIN_ROOT}/scripts/voice/server.mjs` in a terminal of their own.
   - If the log says `kokoro-js not installed`, the server falls back to `say`. Offer `node ${CLAUDE_PLUGIN_ROOT}/scripts/voice/setup.mjs` (one-time, ~500 MB in `~/.cache/fleet-voice`).
3. Say a one-line hello through it so the person hears it works.

From then on, until `/talk off`:

- **Every reply gets one `speak` call** with 1–3 conversational sentences: the answer, the decision you need, or what you're about to do. Call it **before** long tool work (`"Let me look at the entries view."`) and again with the result.
- `node ${CLAUDE_PLUGIN_ROOT}/scripts/voice/speak.mjs "…"` queues after current speech; `--now "…"` cuts off this session's speech (other sessions' lines keep playing).
- **Write for the ear.** No markdown, code, file paths, URLs, hashes, or tables in spoken text — say "the entries view", not `EntriesView.tsx`. Numbers and names are fine. The written reply carries the detail; the spoken line points at it ("details are on screen").
- If the person says "stop" or "quiet", run `speak.mjs --stop`.
- The plugin's `UserPromptSubmit` hook (`scripts/voice/stop-hook.mjs`, installed automatically with the plugin) silences this session's speech when the person sends it a new message, so you never need to stop old speech yourself before replying. Messages to other sessions and background-task notices do not cut you off.

## `/talk off`

Run `node ${CLAUDE_PLUGIN_ROOT}/scripts/voice/speak.mjs --stop` and stop calling `speak`. Leave the server tab running unless the person asks to close it (`herdr pane close <pane>`, or Ctrl+C in the tab).
