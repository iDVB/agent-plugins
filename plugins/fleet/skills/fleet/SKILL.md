---
name: fleet
description: 'Agent fleet: coordinate or fan out agents, Herdr tabs/panes, new or removed worktrees ("new tree"), park/unpark, the board, usage footer, loadouts ("which loadout is loaded": /fleet:loadout now). Load before any of these.'
---

# Fleet

Pick the row, then **read that file and follow it** (`${CLAUDE_PLUGIN_ROOT}` = the fleet plugin root, two folders
above this file). The person can also type the command. A skill the session line says is off in this repo: skip its
row and use the repo's own.

| Request | Command | Read |
| --- | --- | --- |
| Coordinate, fan out, spawn or brief agents | `/coordinate` | `${CLAUDE_PLUGIN_ROOT}/skills/coordinate/SKILL.md` |
| Inside Herdr: start an agent, run a command in another pane, open a tab/pane/workspace | — | `${CLAUDE_PLUGIN_ROOT}/skills/herdr/SKILL.md` |
| New, list, remove or sweep worktrees | `/tree` | `${CLAUDE_PLUGIN_ROOT}/skills/tree/SKILL.md` |
| Park the fleet for the night / resume it | `/park` `/unpark` | `${CLAUDE_PLUGIN_ROOT}/skills/{park,unpark}/SKILL.md` |
| The project board, cards, `/board watch` | `/board` | `${CLAUDE_PLUGIN_ROOT}/skills/board/SKILL.md` |
| Which loadout this session loaded, what can be added; the `claude()` launcher | `/fleet:loadout` | `${CLAUDE_PLUGIN_ROOT}/skills/loadout/SKILL.md` |
| Usage footer: set up, read, fix, remove | `/usage` | `${CLAUDE_PLUGIN_ROOT}/skills/usage/SKILL.md` |
| Context diet: split this repo's skills, MCPs and plugins into loadouts (once per repo) | `/diet` | `${CLAUDE_PLUGIN_ROOT}/skills/diet/SKILL.md` |
