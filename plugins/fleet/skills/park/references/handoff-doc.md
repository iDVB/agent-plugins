# The handoff doc (`docs/handoffs/<branch>.md`)

The branch's living state file. The coordinator (any session not on a brief) checkpoints to it before each
compaction and re-reads it after; `/park` writes the **Parked fleet** table in it and `/unpark` reads it back.
Agents on a brief keep `.fleet/park/<name>.md` instead and never write this file.

> `${CLAUDE_PLUGIN_ROOT}` is the **fleet** plugin root (three folders above this file); Claude Code expands it, other agents expand it by hand.

## 1. Write it

Path: **`docs/handoffs/<branch>.md`** where `<branch>` is `git branch --show-current` with `/`
replaced by `-`. One living file per branch, overwritten each time; git history keeps the
old versions.

**If the branch already has a tracker** (a `docs/<branch>*.md` such as `docs/rc-cfmove-status.md`,
a file the user names in the prompt, or the file linked under `Tracker:` in the existing
`docs/handoffs/<branch>.md`), update the tracker's handoff section with the substance and keep
`docs/handoffs/<branch>.md` short: `Tracker:` link plus the **Session** section below. Do not
maintain two copies of the same state.

Use [`handoff-template.md`](handoff-template.md). Sections, in this order:

1. **Goal** — one to three lines.
2. **State right now** — what is done, merged, deployed, verified. Commit SHAs, PR numbers, run
   ids, URLs.
3. **In flight** — anything mid-way, each with the exact command or URL to resume or watch it.
4. **Decisions** — dated, newest first.
5. **Next steps** — numbered, concrete, in order. The first one should be startable immediately.
6. **Waiting on the user** — questions and actions only the user can take.
7. **Working rules** — pointer to the worker rules (`${CLAUDE_PLUGIN_ROOT}/skills/coordinate/references/worker-rules.md`) and any branch extras (`.fleet/briefs/_shared.md`)
   plus the non-negotiables: never commit, deploy, or touch secret values without the user's
   ask; path ownership between agents.
8. **Session** — pane id (`$HERDR_PANE_ID`), agent name (= session name), workspace id,
   worktree path, model, and every other live agent in the workspace with what it holds
   (`herdr agent list`) and its save file (`.fleet/park/<name>.md`).
9. **Memory** — one line naming any agent-memory files updated this session, or "none".

Rules: ids, paths, commands, URLs, absolute dates. No narrative of the conversation. Anything the
user asked to remember goes to `TODO.md` as well (or wherever the repo's AGENTS.md says).

## 2. Commit and push (docs only)

**Skip this step when `FLEET_REPO_MODE=autosync`** (or the repo's configured alias for it): that repo's own sync job
commits and pushes, and agents never commit there by hand. Leave the file written.

```bash
git add docs/handoffs/<branch>.md <tracker if edited> TODO.md
git commit -m "docs(<branch>): <what> <YYYY-MM-DD HH:MM>"
git fetch origin <branch>
git push origin <branch>          # only when local is ahead of origin, not diverged
```

If the branch has diverged, commit but do not push, and say so. Check the repo's CI first: push only if docs-only
pushes trigger no deploy on this branch (see the workflow path filters).
