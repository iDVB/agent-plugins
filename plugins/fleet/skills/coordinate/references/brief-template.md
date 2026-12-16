# Brief template

Save as `.fleet/briefs/<name>.md` (gitignored). `<name>` = the tab, Herdr agent and Claude session name, kebab-case,
2–3 words naming the work. Replace `<fleet>` with the plugin's absolute root (the coordinator has it as `${CLAUDE_PLUGIN_ROOT}`). Keep it to what this worker needs; shared rules live in
`worker-rules.md` and the round's `.fleet/briefs/_shared.md`.

```markdown
# Brief: <name> — <one-line task>

You are `<name>`, working in `<absolute worktree path>` on branch `<branch>`.
Coordinator: Claude session `<coordinator session name>`.
Loadout: `<loadout>[+add-on]` (missing a skill, MCP or plugin? `loadout add <layer>` restarts you with it).
Follow `<fleet>/skills/coordinate/references/worker-rules.md`
<and `.fleet/briefs/_shared.md` for this round>.
Do not spawn agents or subagents; ask the coordinator for another tab if you need parallel help.

## Read first
1. <plan or design doc, with section>
2. <reference code to copy the shape from>

## Goal
<what "done" looks like, in two to five lines>

## Exclusive paths (yours)
- `<glob>`
- `<glob>`

## Not yours
- `<path>` — owned by `<other worker>`; ask the coordinator for changes
- Shared schema/types, migrations, generated files (e.g. `importMap.js`) — coordinator
- <anything else nearby that is tempting to touch>

## Steps
1. <…>
2. <…>

## Checks
- `vitest run <changed test files>`
- `pnpm nx run <project>:typecheck`
- <lint, build, only if needed>

## Checkpoint
Keep `.fleet/park/<name>.md` current at every milestone (`worker-rules.md` § Checkpoint as you go).

## Commit
<"Commit with explicit paths when checks pass" | "Do not commit; leave changes uncommitted">

## Report (SendMessage to the coordinator; if it is not in ListAgents: `fleet-msg send <coordinator's Herdr name> "..."`. Never herdr prompt into its pane)
- Five lines max: what changed, checks and results, anything deferred
- `git status --short -- <your paths>`
- Open questions, or "none"

## Human check afterwards
- <what the human should look at: a URL, a page, a doc section, a command to run>
```
