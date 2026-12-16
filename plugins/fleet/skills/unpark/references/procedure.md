# Unpark procedure (steps 1–3 in full)

Read on demand from the `unpark` skill.

> `${CLAUDE_PLUGIN_ROOT}` is the **fleet** plugin root (three folders above this file); Claude Code expands it, other agents expand it by hand.

You are the coordinator (fresh session or the same pane). Requires Herdr (`HERDR_ENV=1`). The coordinator comes back
through the launcher: a plain `claude -c` (its conversation) or `claude` (fresh) in the workspace takes the free
coordinator seat with its loadout and name; `claude -l coordinator -c` works too. Never a tree `use` for it.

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
herdr pane run "$p" "<fleet>/bin/loadout exec <loadout> --role worker --coordinator <coordinator session name> -- claude --name <name> --model <model> --autocompact 200000 'Resume: read ${CLAUDE_PLUGIN_ROOT}/skills/coordinate/references/worker-rules.md, .fleet/briefs/_shared.md if present, <brief>, then .fleet/park/<name>.md. Continue from Resume here. Report to the coordinator with SendMessage to <coordinator session name>, never herdr prompt.'"
herdr pane report-metadata "$p" --source fleet-loadout --token loadout=<loadout>
herdr agent rename "$p" <name>
```

`<loadout>` is the row's **loadout** column; `<fleet>` is `${CLAUDE_PLUGIN_ROOT}` written out as an absolute path.
A blank column (or a table without one) starts plain: `FLEET_ROLE=worker claude --name <name> …` and no
`report-metadata`. Restart on the row's loadout; if the worker needs more, it runs `loadout add <layer>` once it is running.

**`resume: session` rows** (mid-task, small): same tab, but bring back its own conversation, so nothing it was
holding is lost. Keep the `loadout exec … --` prefix and replace `claude --name <name>` with `claude --resume <name> --name <name>` and the first prompt
with `'You were parked mid-task. Re-read .fleet/park/<name>.md (Resume here), check git status, then continue.
Report with SendMessage to <coordinator session name>.'`. If it doesn't come up `working` (no session by that
name), close it and start it `fresh` as above. `fresh` rows (or no resume column) start as above.
**Plugins updated since the park?** Start every row `fresh` (#378): `claude --resume` goes through the same resume path
as `claude -c` and is not sure to load the new plugin copy; the save file carries the mid-task state.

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
