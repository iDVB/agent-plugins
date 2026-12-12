---
name: park
description: Park the whole agent fleet for the night — workers already keep a checkpoint save file current, so the coordinator closes idle ones at once, tells working ones to stop at a safe point (optional grace window) and update their checkpoint, force-saves stragglers, closes worker panes, records the roster in docs/handoffs/<branch>.md, commits and pushes it. Use when the user says "park", "park everything", "shut down for the night", "pause all agents", "save progress and stop", or invokes /park. Resume with /unpark.
argument-hint: "[grace minutes, default 0] [all] [notes for tomorrow]"
---

> **Paths:** `${CLAUDE_PLUGIN_ROOT}` is the **fleet** plugin root. Claude Code expands it. If you see it unexpanded (Codex or another agent reading this through `.agents/skills/`), it is the folder two levels above this `SKILL.md`.

# Park the fleet

You are the coordinator. Stop every worker you are responsible for without losing its progress,
then save your own state, so `/unpark` can bring the same fleet back tomorrow. Requires Herdr
(`HERDR_ENV=1`); outside it, only do step 5.

**Never** commit or push worker code, deploy, merge, or touch secret values while parking. Worker
changes stay uncommitted in the tree, exactly as the worker left them.

Every worker keeps **`<worktree>/.fleet/park/<name>.md`** current at each milestone
(`coordinate/references/worker-rules.md` § Checkpoint as you go), so parking only has to stop it at a
safe point. Arguments: a number is a grace window in minutes for a working agent to finish its
current step (default **0**: stop at the next safe point). `all` parks every live agent
in every Herdr workspace; otherwise the fleet is the current workspace plus agents named in the
**Session** section of `docs/handoffs/<branch>.md`. Remaining text goes verbatim into **Next steps**.

## 1. Roster

```bash
me="$HERDR_PANE_ID"
coord=$(herdr agent get "$me" | jq -r '.result.agent.name')
ws=$(herdr agent get "$me" | jq -r '.result.agent.workspace_id')
herdr agent list | jq -r --arg me "$me" '.result.agents[] | select(.pane_id != $me) | [.name, .pane_id, .workspace_id, .agent_status, .cwd] | @tsv'
```

Keep agents in `$ws` plus those named in the handoff Session list (or all, with `all`). For each,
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

Follow `${CLAUDE_PLUGIN_ROOT}/skills/handoff/SKILL.md` step 1 (tracker handoff section + `docs/handoffs/<branch>.md`),
with these additions to the handoff doc:

- Title line `# Parked — <branch> — <YYYY-MM-DD HH:MM TZ>`.
- A **Parked fleet** table, one row per worker, which `/unpark` reads:

  | name | model | workspace | worktree | brief | save file | status | remote jobs |
  | --- | --- | --- | --- | --- | --- | --- | --- |
  | api-tests | claude-sonnet-5 | w1H | /…/app-api | .fleet/briefs/api-tests.md | .fleet/park/api-tests.md | parked / parked (checkpoint) / force-saved / finished | CI run `cloudflare` #42 |

  `finished` = the worker completed its task and has nothing to resume; unpark skips it. Archive its
  save file to `.fleet/park/done/<name>-<YYYYMMDD>.md`.
- Under **In flight**, each remote job with its watch command.
- `git status --short` of the worktree, grouped by owning worker, so uncommitted work is accounted for.
- Under **Session**, the coordinator's own name and model for `/unpark`.

Then commit and push docs only, as in handoff step 2 (`docs(<branch>): park <YYYY-MM-DD HH:MM>`);
skip the commit in a `FLEET_REPO_MODE=autosync` repo, as handoff step 2 says.
Worker save files under `.fleet/` are not committed.

## 6. Report and stop

One short message to the user: the roster table with statuses, anything force-saved and why, remote
jobs still running, the commit SHA, and "resume with `/unpark`". Then stop. Leave your own pane
open; the user closes it (or it is reused by `/unpark`).
