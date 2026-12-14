# /tree subcommands in full

Read on demand from the `tree` skill.

> `${CLAUDE_PLUGIN_ROOT}` is the **fleet** plugin root (three folders above this file); Claude Code expands it, other agents expand it by hand.

```bash
wt="${CLAUDE_PLUGIN_ROOT}/bin/herdr-wt"
```

## Subcommands

No subcommand (or anything unrecognised): print the `argument-hint` usage (in the skill's frontmatter) and the three
examples below, then stop.

### `new <name>`

1. **No name given?** Ask for one (short, kebab-case, names the work). Do not invent it.
   **Branch:** `<name>` becomes `<prefix><name>` (`branchPrefix`, default `feat-`). A full branch name
   (`feat-x`, `rc-x`) is used as-is, folder `<repo>-x`. With no `<prefix><name>`, one existing branch with
   another prefix (`rc-<name>`, local or on origin) is reused; several are refused (pass the full name). A branch
   already checked out in a worktree reuses that worktree.
2. Map the arguments and run:

   | `/tree` flag | `herdr-wt`                                                  |
   | ------------ | ----------------------------------------------------------- |
   | `--base REF` | `--base REF`                                                |
   | `--kind K`   | `--kind K`                                                  |
   | `--install`  | `--install`                                                 |
   | `--no-agent` | `--no-agent`                                                |
   | `--loadout L`| `--loadout L` (binds the tree; its agent starts on L)       |
   | `--no-plugins`| `--no-plugins` (skip the base plugin install)              |
   | `--model ID` | `-- --model ID` (Claude) or `-- -m ID` (Codex), always last |

   ```bash
   "$wt" <name> [--base REF] [--kind K] [--install] [--no-agent] [--loadout L] [-- --model <full model id>]
   ```

   `--loadout L` writes `.fleet/loadout.json` (`{"use": "L"}`) in the new tree, starts its Claude agent through the
   compiled loadout and shows `loadout=L` in the Herdr tab. Pick L as in coordinate `references/spawn.md` § Loadouts (`loadout list
   --brief`, smallest that fits, add-ons like `+browser`). A bound tree keeps its loadout for every later start.
   Without `--loadout` (and no binding) the tree's first Claude agent starts on `coordinator`; the tree stays unbound,
   so the agents it starts are on `base`.

   Before the agent starts, a Claude tree gets the account's base plugins (base `floor` + user `always`) installed
   at local scope from the tree's folder, only from marketplaces in the repo's `guard.pluginMarketplaces` (others are
   skipped with a line). Plugins already there at the marketplace's version are left alone. A failed install is
   reported in the output and the tree is still created: pass that line on in your report.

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

Before running it: `git -C <worktree> status --short` and `git log --oneline <branch> --not
--remotes` (`<branch>` = the one the tree is on; `rm` deletes that local branch). If the tree is dirty or has unpushed commits, show that and ask before passing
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
/tree new checkout-ui --loadout base+browser
/tree rm media-fix
```

Engine details and the optional popup key: `${CLAUDE_PLUGIN_ROOT}/README.md`.
