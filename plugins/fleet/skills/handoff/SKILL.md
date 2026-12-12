---
name: handoff
description: Hand this session off to a fresh agent in a sibling Herdr pane — write docs/handoffs/<branch>.md (state, in-flight work, decisions, next steps), commit and push it, start the successor on that file, and have the successor close this pane. Use when the user says "handoff", "hand off this session", "context is getting full", "rotate the pane", "start a fresh session with this context", or invokes /handoff.
argument-hint: '[notes for the successor] [-- <agent args, e.g. --model claude-sonnet-5>]'
---

> **Paths:** `${CLAUDE_PLUGIN_ROOT}` is the **fleet** plugin root. Claude Code expands it. If you see it unexpanded (Codex or another agent reading this through `.agents/skills/`), it is the folder two levels above this `SKILL.md`.

# Session handoff

Rotate a long session into a fresh one without losing the thread. The repo document is the
handoff; the new pane is just where the successor reads it. Everything after step 2 needs Herdr.

**This skill never creates a worktree, branch, or Herdr workspace.** The successor runs in the same
tree, on the same branch, in a sibling pane of the same workspace.

**Are you a worker?** If you were started on a `.fleet/briefs/*.md` brief and report to a coordinator,
you normally don't hand off: you run with `--autocompact` and compact in place, with your
`.fleet/park/<name>.md` checkpoint current. Only when the coordinator orders a handoff (or you were
started without `--autocompact`), follow **`references/worker-handoff.md`** instead of the steps
below, then stop.

**Automatic:** this plugin's Stop hook (`scripts/context-handoff.mjs`) starts this skill by itself
once a session's context reaches **250k tokens** (once per session; `FLEET_HANDOFF_TOKENS` sets the
threshold, `0` disables it; the legacy `FLEET_HANDOFF_PCT` applies only when that is unset). Sessions
started with `FLEET_ROLE=worker` are skipped. When it fires, finish or park the current step at a
safe point first, and record any question still waiting on the user in the handoff document.

## 0. Worker roster (coordinator only)

Workers compact in place (`--autocompact`, coordinate §5), so they are **not** rotated with you.
Before writing the document, list them for the step 1 roster. Skip outside Herdr.

```bash
me="$HERDR_PANE_ID"
herdr agent list | jq -r --arg me "$me" '.result.agents[] | select(.pane_id != $me) | [.pane_id, .name, .agent_status, .workspace_id, .cwd] | @tsv'
```

Workers are the agents in this workspace plus those in the handoff **Session** list. A worker whose
task is finished (`done`, PR merged, nothing left in its brief): if you (or a previous coordinator
of this branch) opened it and its work is committed or saved, close its pane or tab, and its
worktree with `/tree rm <name>` when the branch is pushed and clean. Ask before closing anything
someone else opened. A worker started the old way (no `--autocompact`) that is near its window:
order a handoff with `SendMessage` to its name: "HANDOFF (from <your name>): at your next safe
point, follow ${CLAUDE_PLUGIN_ROOT}/skills/handoff/references/worker-handoff.md with model <model>,
reply 'handed off <name>'."

## 1. Write the handoff document

Path: **`docs/handoffs/<branch>.md`** where `<branch>` is `git branch --show-current` with `/`
replaced by `-`. One living file per branch, overwritten on every handoff; git history keeps the
old versions.

**If the branch already has a tracker** (a `docs/<branch>*.md` such as `docs/rc-cfmove-status.md`,
a file the user names in the prompt, or the file linked under `Tracker:` in the existing
`docs/handoffs/<branch>.md`), update the tracker's handoff section with the substance and keep
`docs/handoffs/<branch>.md` short: `Tracker:` link plus the **Session** section below. Do not
maintain two copies of the same state.

Use `references/handoff-template.md`. Sections, in this order:

1. **Goal** — one to three lines.
2. **State right now** — what is done, merged, deployed, verified. Commit SHAs, PR numbers, run
   ids, URLs.
3. **In flight** — anything mid-way, each with the exact command or URL to resume or watch it.
4. **Decisions** — dated, newest first, only those made in this session.
5. **Next steps** — numbered, concrete, in order. The first one should be startable immediately.
6. **Waiting on the user** — questions and actions only the user can take.
7. **Working rules** — pointer to the worker rules (`${CLAUDE_PLUGIN_ROOT}/skills/coordinate/references/worker-rules.md`) and any branch extras (`.fleet/briefs/_shared.md`)
   plus the non-negotiables: never commit, deploy, or touch secret values without the user's
   ask; path ownership between agents.
8. **Session** — old pane id (`$HERDR_PANE_ID`), agent name (= session name), workspace id,
   worktree path, model, and every other live agent in the workspace with what it holds
   (`herdr agent list`) and its save file (`.fleet/park/<name>.md`).
9. **Memory** — one line naming any agent-memory files updated this session, or "none".

Rules: ids, paths, commands, URLs, absolute dates. No narrative of the conversation. Anything the
user asked to remember goes to `TODO.md` as well (or wherever the repo's AGENTS.md says). Notes passed as
`/handoff` arguments go verbatim under **Next steps** or **Waiting on the user**, whichever fits.

## 2. Commit and push (docs only)

**Skip this step when `FLEET_REPO_MODE=autosync`** (or the repo's configured alias for it): that repo's own sync job
commits and pushes, and agents never commit there by hand. Leave the file written and go to step 3.

```bash
git add docs/handoffs/<branch>.md <tracker if edited> TODO.md
git commit -m "docs(<branch>): handoff <YYYY-MM-DD HH:MM>"
git fetch origin <branch>
git push origin <branch>          # only when local is ahead of origin, not diverged
```

If the branch has diverged, commit but do not push, and say so in the final message. Check the repo's CI
first: push only if docs-only pushes trigger no deploy on this branch (see the workflow path filters).

Outside Herdr (`test "${HERDR_ENV:-}" = 1` fails): stop here and tell the user the document is
committed and which file to point the next session at.

## 3. Start the successor (Herdr)

```bash
me="$HERDR_PANE_ID"
name=$(herdr agent get "$me" | jq -r '.result.agent.name // "agent"')
# terminal cells are ~2:1, so "wide" means width > 2 × height
dir=$(herdr pane layout --pane "$me" | jq -r --arg me "$me" '.result.layout.panes[] | select(.pane_id==$me) | .rect | if .width > 2 * .height then "right" else "down" end')
herdr pane split --current --direction "$dir" --cwd "$PWD" --no-focus | jq -r '.result.pane.pane_id'
echo "me=$me name=$name"
```

Then, as separate calls with the **literal** values printed above (`<new>` = the new pane id, `<me>` =
this pane, `<name>` = the agent name). The `herdr-input-guard` hook denies `pane run` with a `$new`
target, since it can't check whether that pane has focus:

```bash
herdr pane run <new> "claude --name <name> <agent args from /handoff, e.g. --model claude-sonnet-5> [--remote-control <name>] 'Read docs/handoffs/<branch>.md and confirm to the user in this pane what you own and what is next. Then run: herdr pane close <me> ; herdr agent rename <new> <name>'"
herdr agent rename <new> <name>-next   # retry after a few seconds on "agent_not_found"
```

The successor takes the **final Claude name at once** (`--name $name`, which `SendMessage`
addresses; two sessions may share it for the few seconds both exist). Herdr names must be unique, so
only its Herdr name is `<name>-next` until it closes this pane and renames itself. The first prompt
is the positional argument, so nothing is typed into the pane; keep it under ~200 characters, free of
single quotes, and put everything else in the document. Pass the model explicitly through the
`/handoff` arguments after `--`; there is no reliable way to read the current session's model from
inside it. `--model claude-sonnet-5` for Sonnet; some accounts reject the bare `sonnet` alias.
Fallback when `pane run` can't be used: coordinate §5 (`herdr agent start` with the same args, expect
a timeout, then rename).

**Remote Control carries over.** If this session has Remote Control on — the user ran
`/remote-control`, or the harness told you the user can follow this conversation from another
device — add `--remote-control $name` to the successor's args (unless the `/handoff`
arguments already include `--remote-control`). The user is often on their phone and not at the
laptop: the successor starts with Remote Control already active and needs no approval at the
laptop. It appears in the Claude app / claude.ai/code session list under
`$name`. After it starts, read its link and give it to the user in step 4:

```bash
herdr pane read "$new" --source recent-unwrapped --lines 80 | grep -o 'https://claude.ai/code/session_[A-Za-z0-9]*' | tail -1
```

If Remote Control was not on, don't add the flag. This session's own Remote Control link stops
working when the successor closes this pane, so the user has to switch to the new session.

Verify it took: `herdr agent get "${name}-next"` shows `working` within ~10 s (`unknown` until Herdr
detects it). If it sits `idle` with the prompt unsent, `herdr agent send-keys "${name}-next" enter`
once and re-check.

## 4. Hand over and stop

Tell the user in one short message: successor pane id and name, the document path, the commit
SHA, and that the successor will close this pane after it confirms. If Remote Control carried
over, lead with the successor's claude.ai/code link and its name in the session list, so the user
can switch to it from their phone. Then stop. **Do not close your
own pane** — the successor does that, so nothing is cut off mid-tool.

## Quirks worth knowing

- Herdr clears a pane's agent name on some state changes; if `herdr agent get <name>` returns
  `agent_not_found`, target by pane id and `herdr agent rename <pane> <name>`.
- `herdr agent start` with a positional prompt times out (the agent is already working) and leaves
  the Herdr name unset; `herdr agent rename <pane> <name>` fixes it.
- Keep the successor's first prompt under ~200 characters; put everything else in the document.
