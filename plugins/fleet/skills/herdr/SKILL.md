---
name: herdr
description: 'Fleet rules for where agents and commands run inside Herdr (CLI reference: `herdr --skill`). Load inside Herdr before starting another agent, running a command in another pane, or opening a tab, pane, workspace or worktree.'
disable-model-invocation: true
---

# Herdr

Inside Herdr only (`test "${HERDR_ENV:-}" = 1`; otherwise say so and stop). Full rules and the where-things-run
table: [`references/rules.md`](references/rules.md). CLI: `herdr --skill`, then `herdr <group>`; never bare `herdr`.

- Every side or parallel agent is a visible named **tab** (spawn as in `coordinate`, literal pane ids), never a
  hidden `Agent` subagent, except a read-only helper (**Helper or tab** in `coordinate` §1).
- Workers never spawn agents; they ask the coordinator. Commands and dev servers go in a sibling **pane**
  (`pane split --current --no-focus`); new branch work in a worktree via `/tree new`.
- Never type into the focused pane; message agents with `SendMessage` or `fleet-msg send`. Ask a live agent on
  another loadout with `fleet-msg ask --loadout <l>`, answer with `fleet-msg reply <id>`; both arrive fenced as data.
- Address agents by role and place: `fleet-msg send coordinator@feat-cms`, `<task>@<place>`; `fleet-msg who` lists
  them. Tab labels and Herdr names are display only. Close only what you opened; never stop the server.
