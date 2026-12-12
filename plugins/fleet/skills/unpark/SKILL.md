---
name: unpark
description: Resume a fleet parked with /park: bring each agent back (its own session if parked mid-task, else fresh on its brief and save file), then pick the coordinator back up. Use on /unpark, "resume the fleet" or "wake the agents".
disable-model-invocation: true
argument-hint: "[only <name,name>] [skip <name,name>]"
---

# Unpark the fleet

You are the coordinator; requires Herdr (`HERDR_ENV=1`). **Read [`references/procedure.md`](references/procedure.md)
and follow it** (read the Parked fleet table → restart agents on their recorded loadout → report).

- Skip `finished` rows; apply `only` / `skip`. If `origin/<branch>` moved overnight, stop and tell the user first.
- Reuse a worker Herdr already restored (`idle` with an `agent_session`): `SendMessage` it, no new tab.
- `resume: session` rows come back with `claude --resume <name>` (their own conversation); `fresh` rows start
  new on their brief + `.fleet/park/<name>.md`. Each in its own tab, one name everywhere.
- At most 3–4 live workers; queue the rest. Leave save files in place (they stay the checkpoints).
