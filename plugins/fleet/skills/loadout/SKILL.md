---
name: loadout
description: Which loadout this session loaded and what can be added (/fleet:loadout now), and the portable claude() launcher (setup, off, status).
disable-model-invocation: true
argument-hint: 'now | setup | off | status'
---

# loadout

`L` below is `node <fleet>/scripts/loadout.mjs` (`<fleet>` = two folders above this file; expand it to an absolute
path). All of it is the person's own shell rc, so nothing is written without their yes in this chat.

- **now** (also the default, no argument): run `L now` and show its output as it is, nothing added. It prints this
  session's loadout and how it was chosen (or that the session was not started through the launcher, and the fix),
  role, agent name, coordinator, add-ons, what it turns on and off, what can stack on it, the start command, and any
  edit since launch. **Never read the environment for this** (no `env`, `printenv` or `echo $FLEET_…`) and never guess
  from the tools you see: run the command. Codex: the same `L now`.
- **status**: run `L setup status` and relay it.
- **setup** (a teammate's one step; safe to rerun):
  1. Inside a repo with a `fleet.config.json`: run `L setup team` (no `--yes`: it only shows the plan: launcher,
     fleet/guard/extras at user scope, the footer, the repo's plugins). Elsewhere: `L setup status`, then
     `L setup write`, and show the rc file and the exact block it would add.
  2. Ask: "Do this?" On yes run the same command with `--yes`; else stop.
  3. Tell them to open a new shell and start a fresh `claude`; updates then arrive on their own (every 6 hours,
     `FLEET_AUTO_UPDATE=off` stops it). `command claude` skips the launcher once, `FLEET_LAUNCHER=off` per shell.
- **off**: run `L setup off`, show what it would remove, and on yes run `L setup off --yes`.

Another shell than `$SHELL`: add `--shell zsh|bash|fish`. Another rc file: `--rc <file>`.

How it works, launch flags, launch notes: `references/launcher.md`.

**After a plugin update:** start a fresh session, not `claude -c`/`--resume` (it may keep the old copy, #378).

**Rollout rule:** switch a new repo on (its `fleet.config.json`) in one tree and check one real session there before
merging it for every tree.

A refused write: give the person the command (absolute path) to run themselves; never another spelling.
