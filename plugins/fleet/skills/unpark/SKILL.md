---
name: unpark
description: Resume a fleet parked with /park — read the Parked fleet table in docs/handoffs/<branch>.md, check remote jobs, restart each worker in a fresh Herdr pane on its original brief plus its .fleet/park save file, and pick the coordinator back up. Use when the user says "unpark", "resume the fleet", "wake the agents", "pick up where we left off" after a park, or invokes /unpark.
argument-hint: "[only <name,name>] [skip <name,name>]"
---

> **Paths:** `${CLAUDE_PLUGIN_ROOT}` is the **fleet** plugin root. Claude Code expands it. If you see it unexpanded (Codex or another agent reading this through `.agents/skills/`), it is the folder two levels above this `SKILL.md`.

# Unpark the fleet

You are the coordinator (fresh session or the same pane). Requires Herdr (`HERDR_ENV=1`).

## 1. Read state

1. `docs/handoffs/<branch>.md` (title starts `# Parked —`) and the tracker it links. Take the
   coordinator role and **Next steps** from there.
2. The **Parked fleet** table. Skip rows with status `finished`, and apply `only` / `skip`.
3. For each remaining row, confirm the save file exists in its worktree. A missing save file means
   the worker restarts from its brief alone; say so.
4. Run each **remote jobs** check command. Note results; a finished job changes that worker's first
   step.
5. `git fetch origin && git status -sb` in each worktree. If `origin/<branch>` moved overnight,
   stop and tell the user before starting workers.

Show the user the plan (who restarts, on what model, remote job results) in one short message, then
continue without waiting unless step 5 stopped you. Laptop limit: at most 3–4 live workers; if the
table has more, start the ones on the critical path of **Next steps** and list the rest as queued.

## 2. Restart workers

**First check for restored workers.** After a Herdr server restart, Herdr may restore a worker's tab
and resume its Claude session (`herdr agent get <name>` shows it `idle` with an `agent_session`).
Reuse it: send the resume order with `SendMessage` to `<name>` (its session name) and skip creating a
tab. Only start a new tab for workers that are not there.

Per worker, a **new tab in its workspace** (never a split of the coordinator's tab), started as in
coordinate §5: one name everywhere, first prompt as the positional argument, compacting in place:

```bash
p=$(herdr tab create --workspace <ws> --cwd <worktree> --label <name> --no-focus | jq -r '.result.root_pane.pane_id')
herdr pane run "$p" "FLEET_ROLE=worker claude --name <name> --model <model> --autocompact 200000 'Resume: read ${CLAUDE_PLUGIN_ROOT}/skills/coordinate/references/worker-rules.md, .fleet/briefs/_shared.md if present, <brief>, then .fleet/park/<name>.md. Continue from Resume here. Report to the coordinator with SendMessage to <coordinator session name>, never herdr prompt.'"
herdr agent rename "$p" <name>
```

For a worker in another workspace, pass that workspace id. If the name is taken by a stale agent, check it is not live
work before renaming it away. The `herdr agent start` fallback (it times out, then rename) is in
coordinate §5.

Verify each shows `working` within ~10 s (`herdr agent get <name>`; `unknown` until Herdr detects
it). Every later message to a running worker goes through `SendMessage`. Leave the save file in
place: it stays the worker's checkpoint, which it keeps current from here on (`worker-rules.md`
§ Checkpoint as you go). Archive it to `.fleet/park/done/<name>-<YYYYMMDD>.md` only when the worker's
task is finished, or before a new brief reuses the name.

## 3. Report

One short message: panes and names started, anything queued or restarted without a save file,
remote job results, and the coordinator's first next step. Then carry on with that step.
