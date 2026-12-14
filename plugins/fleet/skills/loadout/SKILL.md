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

How it works, the `launcher here:` and install-version lines, launch notes and `FLEET_LAUNCH_NOTES=off`:
`references/launcher.md`.

**After a plugin update:** start a fresh session, not `claude -c`/`--resume` (it may keep the old copy, #378).

**Rollout rule:** a new account or repo is switched on in one tree first and checked in one real session there before
the launcher covers more trees or `launch: "all"`. Say so before a first setup on a new account or repo.

If a guard refuses the write, don't try another spelling: give the person the `L setup write --yes` command with its
absolute path to run themselves.
