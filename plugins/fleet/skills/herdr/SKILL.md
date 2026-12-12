---
name: herdr
description: 'The fleet rules for Herdr (CLI reference: `herdr --skill`) for where agents and commands run. Load whenever you are inside Herdr (HERDR_ENV=1) and about to start another agent (research, review, a worker, any side task), run a command in another pane, or open a tab, pane, workspace or worktree — and whenever the user mentions Herdr panes, tabs or workspaces.'
---

> The fleet rules for Herdr. The CLI reference is not copied here: run `herdr --skill`, which prints
> the skill for the installed version, so it never drifts.

# Herdr

## Where things run (fleet rules — these override anything below)

Inside Herdr (`test "${HERDR_ENV:-}" = 1`):

- **Every side or parallel agent is a visible, named Herdr tab** in the current workspace —
  research, review, a worker, any one-off side task. Never a hidden `Agent`-tool subagent: the human
  must be able to see and read it. Spawn it as in the `coordinate` skill §5 (`herdr tab create
--label <name> --no-focus`, then `herdr pane run <pane-id> "claude --name <name> … '<first prompt>'"` and
  `herdr agent rename <pane-id> <name>` with the literal pane id it printed (the input guard denies a
  `$p` target), then `SendMessage`). A
  hook denies the `Agent` tool inside Herdr; `FLEET_ALLOW_SUBAGENTS=1` in the session's env lifts it.
  Exception: read-only lookup helpers (`Explore`, `web-fetch`, `claude-code-guide`) may run as subagents in the foreground: they don't edit and end with the turn (not `run_in_background`).
- **Workers never spawn agents** (no `Agent` tool, no `herdr tab create` / `agent start`). A worker
  that needs parallel help asks its coordinator with `SendMessage`; the coordinator opens the tab.
- Outside Herdr, the `Agent` tool is fine: give it a kebab-case `name` and a one-line `description`.
- **Coordinator names match the sidebar.** A tree's coordinator is named after its branch, the same
  as its workspace label (`feat-search`; `herdr-wt` does this). A main checkout's coordinator is
  its root workspace label lowercased, spaces and `_` as `-` (`MY_REPO` → `my-repo`).
  The tab label, Herdr name and Claude session name are that one word. Helper agents keep short
  task names.

| Need                                     | Where                                                                                                                                                                                 |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Side or parallel agent                   | New named **tab**, same workspace (`coordinate` §5)                                                                                                                                   |
| Ordinary command, dev server, test watch | Sibling **pane** (`pane split --current --no-focus`, below)                                                                                                                           |
| Handoff successor                        | Sibling **pane** (`handoff` §3)                                                                                                                                                       |
| New branch work                          | **Worktree** via `/tree new <x>` (own workspace) — never by hand, never in a repo with `FLEET_REPO_MODE=autosync` (those work in place on their main branch and never commit by hand) |

## Fleet notes on top of the CLI

- **Check first:** `test "${HERDR_ENV:-}" = 1`. If it fails, say you are not inside Herdr and stop.
- **CLI reference:** `herdr --skill` (current, for the installed version), then `herdr <group>` with no
  subcommand for a group's syntax (`agent`, `pane`, `tab`, `workspace`, `worktree`, `integration`…).
  Never run bare `herdr` (it opens the TUI). Read IDs from the JSON replies, never from examples.
- **Never type into the focused pane.** A fleet hook refuses `herdr agent prompt` / `send-keys` and
  `pane send-text` / `send-keys` / `run` aimed at the focused pane: that is the human's half-written
  prompt. Message agents with `SendMessage` (Claude to Claude) or `fleet-msg send` (every other pairing).
  Typing into a fresh pane you just created (`--no-focus`) is fine.
- Use `--no-focus` for background work and `--current` (or an explicit ID) for targets. Close only
  what you opened. Never `herdr server stop` or kill the Herdr process.
