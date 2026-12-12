---
name: tree
description: Create, list or remove a branch worktree with its own Herdr workspace — `/tree new <name>` gives ../<repo>-<name> on <prefix><name> (`branchPrefix` in fleet.config.json, default feat-) in a workspace of that name with an agent; `/tree rm <name>`; `/tree ls`; `/tree sweep` (one read-only table of every worktree with a remove/keep/decide suggestion). Use whenever you are told to "create a new tree", "new worktree", "spin up a branch workspace", "remove the worktree", "sweep the worktrees", "which trees can go", or the user invokes /tree.
argument-hint: "new <name> [--base REF] [--kind claude|codex] [--model ID] [--install] [--no-agent] | rm <name> [--force] [--keep-branch] | ls | sweep [repo ...] [--fetch]"
---

> **Paths:** `${CLAUDE_PLUGIN_ROOT}` is the **fleet** plugin root. Claude Code expands it. If you see it unexpanded (Codex or another agent reading this through `.agents/skills/`), it is the folder two levels above this `SKILL.md`.

# Worktrees (`/tree`)

The engine is the committed script **`bin/herdr-wt` (in this plugin)** — deterministic and idempotent.
Always run it; never re-create its git or Herdr steps by hand. `new` and `rm` need Herdr
(`test "${HERDR_ENV:-}" = 1`); `ls` works anywhere Herdr's server is running.

```bash
wt="${CLAUDE_PLUGIN_ROOT}/bin/herdr-wt"
```

## Rules

- **Branch prefix.** The branch is `<prefix><name>`: `branchPrefix` from the repo's `fleet.config.json` (else `platform.config.json`),
  else `feat-`. Below, `<prefix>` means that value.
- **Not in `FLEET_REPO_MODE=autosync` repos.** Repos that auto-commit their main branch (env set in
  their `.claude/settings.json`) never get worktrees; `herdr-wt` refuses. Work in place there.
- **Never branch in the main checkout.** Every new branch gets its own tree.
- **Follow-up work on `<prefix><x>` reuses its tree** — `/tree new <x>` again reuses the branch,
  directory and open workspace. Never a new name for the same branch.
- **`--base` defaults to the branch checked out where you run it.** Pass `--base origin/main` for
  work not built on the current branch (run `git fetch origin` first so it is current).
- **`pnpm install` is opt-in** (`--install`). Add it only when the task will typecheck, test or
  build in that tree; docs and agent-config work don't need it.

## Subcommands

No subcommand (or anything unrecognised): print the `argument-hint` usage above and the three
examples below, then stop.

### `new <name>`

1. **No name given?** Ask for one (short, kebab-case, names the work). Do not invent it.
2. Map the arguments and run:

   | `/tree` flag | `herdr-wt` |
   | --- | --- |
   | `--base REF` | `--base REF` |
   | `--kind K` | `--kind K` |
   | `--install` | `--install` |
   | `--no-agent` | `--no-agent` |
   | `--model ID` | `-- --model ID` (Claude) or `-- -m ID` (Codex), always last |

   ```bash
   "$wt" <name> [--base REF] [--kind K] [--install] [--no-agent] [-- --model <full model id>]
   ```

   Use full model ids (`claude-opus-5-5`, `claude-sonnet-5`); some accounts reject the bare
   `sonnet` alias. The script prints progress on stderr and the worktree path on stdout. It focuses
   the new workspace. With `--install` it waits for the install (up to 15 min) — run it with a long
   timeout.
3. **Report** the worktree path, branch, workspace id and root pane id:

   ```bash
   herdr worktree list --cwd "$(git rev-parse --show-toplevel)" | jq -r --arg p "<worktree path>" \
     '.result.worktrees[] | select(.path==$p) | .open_workspace_id'
   herdr pane list --workspace <ws id> | jq -r '.result.panes[] | [.pane_id, (.agent // "shell")] | @tsv'
   ```

   Mention that a fresh tree shows Claude's workspace-trust dialog once; the human accepts it in
   that pane (committed hooks and MCP approvals are ignored until then).

   If the repo's AGENTS.md names a per-worktree setup step (secret-manager login and the like), tell the human to
   run it in the new tree. Don't run a login for them.

### `rm <name> [--force] [--keep-branch]`

```bash
"$wt" rm <name> [--force] [--keep-branch] --yes
```

Before running it: `git -C <worktree> status --short` and `git log --oneline <prefix><name> --not
--remotes`. If the tree is dirty or has unpushed commits, show that and ask before passing
`--force` or removing. Only remove trees you (or your coordinator) created, or ones the user
named. The remote branch is never touched.

### `ls`

```bash
"$wt" ls
```

### `sweep [repo ...] [--fetch] [--base REF]`

One table of every worktree with a suggestion. **Read-only**: it never removes anything.

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/tree-sweep.mjs" [repo ...] [--fetch] [--base REF] [--json] [--no-herdr]
```

- **Repos:** the paths given, else this repo plus `sweep.repos` in its `fleet.config.json` (paths relative to
  the repo root, e.g. `{ "sweep": { "repos": ["../other-repo"] } }`).
- **Columns:** tree, branch, dirty files, commits ahead of the base (`origin/main`, else `origin/HEAD`, else
  `main`), merged (`yes`, `squash` = every commit has a patch-equal twin in the base, `no`), last commit date,
  Herdr workspace, agents in the tree with their status, suggestion. Without Herdr the Herdr columns are `-`.
- **No network** unless `--fetch` (`git fetch origin` per repo first). Pass `--fetch` when the base may be stale.
- **Suggestions:** `remove` = clean and merged with no workspace or agent, a stale entry whose folder is gone, or
  a merged tree in a temp folder; `keep` = the main checkout or an agent in it; `decide` = everything else
  (dirty, unmerged commits, workspace still open).

Show the table as printed, then list the `remove` rows and ask before removing any of them with `/tree rm`
(stale entries: `git worktree prune`). Trees in another repo that has its own coordinator go through that
coordinator; don't remove them from here.

## Examples

```
/tree new media-fix --base origin/main --model claude-sonnet-5
/tree new cms-types --install
/tree rm media-fix
```

Engine details and the optional popup key: `${CLAUDE_PLUGIN_ROOT}/README.md`.
