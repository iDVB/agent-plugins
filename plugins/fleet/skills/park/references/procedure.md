# Park procedure (steps 1–6 in full)

Read on demand from the `park` skill.

> `${CLAUDE_PLUGIN_ROOT}` is the **fleet** plugin root (three folders above this file); Claude Code expands it, other agents expand it by hand.

## 1. Roster

```bash
me="$HERDR_PANE_ID"
coord=$(herdr agent get "$me" | jq -r '.result.agent.name')
ws=$(herdr agent get "$me" | jq -r '.result.agent.workspace_id')
herdr agent list | jq -r --arg me "$me" '.result.agents[] | select(.pane_id != $me) | [.name, .pane_id, .workspace_id, .agent_status, .cwd] | @tsv'
```

Keep agents in `$ws` plus those named in the handoff doc's Session list (or all, with `all`). For each,
note name, pane id, workspace, worktree (`cwd`), brief file (`.fleet/briefs/<name>*.md`), and model
(from the brief, the Session list, or your own spawn command; `claude-sonnet-5` if it was a Sonnet
worker). Print the roster to the user before sending anything.

## 2. Send the park order (all workers at once)

Save files are **`<worktree>/.fleet/park/<name>.md`** (`.fleet/` is gitignored; worker state stays
local to this machine). They are the workers' live checkpoints: **don't archive them** here.

- **`idle` worker with a checkpoint** (its file exists; it saves at every milestone, and stopping
  idle is one): it is already parked. No order and no grace window; mark it `parked` and go to step 4.
- **`working` worker, or `idle` without a checkpoint:** send the order. Keep it short:

```bash
SendMessage to=<name> message="PARK (from $coord, reply via SendMessage to <coordinator session name>): stop at the next safe point<, or finish your current step if it completes within <N> min>. Bring .fleet/park/<name>.md up to date per ${CLAUDE_PLUGIN_ROOT}/skills/park/references/worker-park.md, reply 'parked <name>', and stop."
```

**Never type into a pane a human may be using.** Send orders with the `SendMessage` tool to the
worker's name (its session name; coordinate §5). `herdr agent prompt` only as a fallback for a worker
whose pane is **not** focused (`herdr agent get <name> | jq .result.agent.focused` is `false`), and
never toward the coordinator.

The procedure path is absolute (the coordinator's worktree) because a worker on another branch may
not have the park skill in its own tree.

- A `blocked` worker (permission prompt or question) rejects the prompt with `agent_blocked`: read
  its screen (`herdr agent read <name> --lines 40`), answer or decline the prompt so it can move,
  then send the park order. If you cannot tell what it is asking, `herdr agent send-keys <name>
esc` and send the order.
- Record the send time. The deadline is send time + grace + 5 min (updating the save file).

## 3. Collect

Replies arrive as cross-session messages (`parked <name>`), not as typed input. Between replies, check every few
minutes rather than sleeping:

```bash
ls -la <worktree>/.fleet/park/
herdr agent get <name> | jq -r '.result.agent.agent_status'
```

An ordered worker is **parked** when its save file's mtime is after the send time and the worker is
`idle`. Past the deadline, interrupt it:

```bash
herdr agent send-keys <name> esc          # interrupts the turn, keeps the session
```

Its checkpoint from the last milestone still stands: mark it **parked (checkpoint <mtime>)** and say
what it was doing after that, from `herdr agent read <name> --source recent --lines 200`. Only if it
has no save file at all (dead, stuck, started without one), write one yourself from that screen, its
brief and `git status --short <its paths>`, and mark it **force-saved**.

Long remote jobs (Cloudflare Workflows, CI runs, uploads) keep running after the agent stops; the
save file must carry their ids and the command to check them. Local processes the agent started
die with its pane.

## 4. Close worker panes

Only after its save file is verified:

```bash
herdr pane close <pane_id>
```

A worker that holds a PR or worktree for a different branch (its own `docs/handoffs/<branch>.md`)
gets its pane closed too; the worktree and Herdr workspace stay. Do not run `/tree rm`.

## 5. Save the coordinator

Follow [`handoff-doc.md`](handoff-doc.md) step 1 (tracker handoff section + `docs/handoffs/<branch>.md`),
with these additions to the handoff doc:

- Title line `# Parked — <branch> — <YYYY-MM-DD HH:MM TZ>`.
- A **Parked fleet** table, one row per worker, which `/unpark` reads:

  | name      | model           | loadout      | workspace | worktree   | brief                      | save file                | status                                                | resume            | remote jobs             |
  | --------- | --------------- | ------------ | --------- | ---------- | -------------------------- | ------------------------ | ----------------------------------------------------- | ----------------- | ----------------------- |
  | api-tests | claude-sonnet-5 | base+browser | w1H       | /…/app-api | .fleet/briefs/api-tests.md | .fleet/park/api-tests.md | parked / parked (checkpoint) / force-saved / finished | session / fresh   | CI run `cloudflare` #42 |

  **loadout** (what `/unpark` restarts it on): the brief's `Loadout:` line, else `use` in the worktree's
  `.fleet/loadout.json`, else blank (a plain `claude` start):
  ```bash
  l=$(grep -m1 '^Loadout:' <brief> | sed -nE 's/^Loadout: `?([+a-z0-9-]+).*/\1/p')
  [ -n "$l" ] || l=$(jq -r '.use // empty' <worktree>/.fleet/loadout.json 2>/dev/null)
  ```

  **resume** (how `/unpark` brings it back): `session` for a Claude agent that was `working` when parked (mid-task)
  and holds under 100k tokens of context; `fresh` otherwise (idle at a checkpoint, a bigger session, not Claude).
  Read the size before closing its pane:
  `${CLAUDE_PLUGIN_ROOT}/bin/session-tokens "$(herdr agent get <name> | jq -r '.result.agent.agent_session.value')"`
  (no number → `fresh`).

  `finished` = the worker completed its task and has nothing to resume; unpark skips it. Archive its
  save file to `.fleet/park/done/<name>-<YYYYMMDD>.md`.

- Under **In flight**, each remote job with its watch command.
- `git status --short` of the worktree, grouped by owning worker, so uncommitted work is accounted for.
- Under **Session**, the coordinator's own name and model for `/unpark`, and its restart command:
  `claude -c` in any pane of its workspace (the seat brings back its loadout and name), or `claude -l coordinator -c`
  (`claude -l coordinator` for a fresh session). Never a tree `use` to
  bring it back as coordinator: that applies to every tab in the tree.

Then commit and push docs only, as in [`handoff-doc.md`](handoff-doc.md) step 2 (`docs(<branch>): park <YYYY-MM-DD HH:MM>`);
skip the commit in a `FLEET_REPO_MODE=autosync` repo, as that step says.
Worker save files under `.fleet/` are not committed.

## 6. Report and stop

One short message to the user: the roster table with statuses, anything force-saved and why, remote
jobs still running, the commit SHA, and "resume with `/unpark`".

Then end your own session (#223), unless the user passed `keep`: run `${CLAUDE_PLUGIN_ROOT}/bin/session-end` as the
last command of the turn and say nothing after it. It stops your agent CLI five seconds later, so the report shows
first; the pane's shell stays, so the workspace never empties, and `/unpark` (or `claude --resume <name>`) picks the
session up. With `keep`, stop and leave the session open.
