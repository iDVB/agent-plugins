---
name: loadout
description: Start hand-started Claude sessions on the fleet loadout through a portable claude() shell function. Use for /fleet:loadout setup, off or status.
disable-model-invocation: true
argument-hint: 'setup | off | status'
---

# loadout

`L` below is `node <fleet>/scripts/loadout.mjs` (`<fleet>` = two folders above this file; expand it to an absolute
path). All of it is the person's own shell rc, so nothing is written without their yes in this chat.

- **status** (also the default): run `L setup status` and relay it.
- **setup**:
  1. Run `L setup status`, then `L setup write` (no `--yes`: it only shows the change). Show the person the shell,
     the rc file and the exact block it would add, and say what it replaces (an older fleet `claude()` line) if any.
  2. Ask: "Add this to <rc>?" On yes run `L setup write --yes`; else stop. Running it twice changes nothing.
  3. Tell them to open a new shell (or `source <rc>`). `command claude` starts one plain session; setting
     `FLEET_LAUNCHER=off` skips it for a whole shell.
- **off**: run `L setup off`, show what it would remove, and on yes run `L setup off --yes`.

Another shell than `$SHELL`: add `--shell zsh|bash|fish`. Another rc file: `--rc <file>`.

How it works: `write` copies `bin/fleet-claude.mjs` to `~/.local/share/fleet/` (a path no plugin update moves) and
adds a `claude()` function that runs it. At each call it finds fleet (the checkout when run inside one, else the
newest installed `fleet@…`) and runs `loadout exec -- claude "$@"`. If fleet is missing or the loadout fails before
launch, it starts plain `claude` with a one-line warning. Subcommands (`claude mcp …`, `--version`) pass straight
through.

A `claude` function defined before the block (an account shim) is kept as `__fleet_claude_prev`; fleet launches
through it, adding only the loadout's env and args, so the shim still picks the account (#285). `loadout doctor`
names the config dir and its user layer (one per account, #292). A shim's own `--settings` file belongs in the
account's `extraSettings` (README § Loadouts). Codex and Antigravity: not covered yet (README § Harness support).

If a guard refuses the write, don't try another spelling: give the person the `L setup write --yes` command with its
absolute path to run themselves.
