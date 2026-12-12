---
name: tree
description: Create, list, remove or sweep branch worktrees, each with its own Herdr workspace and agent. Use for /tree, "create a new tree", "new worktree", "spin up a branch workspace", "remove the worktree", "sweep the worktrees", "which trees can go".
disable-model-invocation: true
argument-hint: 'new <name> [--base REF] [--kind claude|codex] [--model ID] [--install] [--no-agent] [--loadout L] | rm <name> [--force] [--keep-branch] | ls | sweep [repo ...] [--fetch]'
---

# Worktrees (`/tree`)

Always run **`${CLAUDE_PLUGIN_ROOT}/bin/herdr-wt`** (`<name> [flags] [-- --model ID]`, `rm <name> --yes`, `ls`) or
`node ${CLAUDE_PLUGIN_ROOT}/scripts/tree-sweep.mjs` for `sweep`; never redo their steps by hand. Flags, the report
after `new`, sweep columns: [`references/commands.md`](references/commands.md).

- **Never branch in the main checkout; a branch's follow-up work reuses its tree.** Not in autosync repos.
- `new` without a name: ask for one. `--base origin/main` for unrelated work; `--install` only to build or test;
  `--loadout L` binds the tree to a loadout.
- **`rm`:** check `git status --short` and unpushed commits first; ask before `--force`. Only trees you made or the
  person named.
- **`sweep` is read-only**: show it, ask before removing any row.
