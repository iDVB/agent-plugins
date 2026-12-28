# Worker rules

You are a worker started on a `.fleet/briefs/<name>.md` brief by a coordinator agent. These rules
apply to every worker in this repo. Your brief and the round's shared brief
(`.fleet/briefs/_shared.md`, if present) add branch-specific rules and override these where they
conflict. The repo's `AGENTS.md` (if any) applies throughout.

> `<fleet>` below means the root of the **fleet** plugin, three folders above this file (this file is `<fleet>/skills/<skill>/references/<file>`). Expand it to an absolute path before using or forwarding it.

## Files and git

- **Own only the paths your brief lists.** Anything on its "not yours" list, or not listed at all,
  goes to the coordinator as a request.
- **Commit with explicit paths:** `git commit -m "…" -- <file> <file>`, or `git add -- <files>`
  then commit. Never `git add -A`, `git add .`, or a directory add — other workers share this
  worktree and their changes would be swept into your commit.
- **Never bare `git stash` / `git stash pop`.** The stash stack is shared across all worktrees.
- **`index.lock` exists?** Another agent is mid-commit. Wait a few seconds and retry; never delete
  the lock.
- Commit only if your brief says to. Do not push, merge, rebase, or open PRs unless the brief says so.

## Loadout

You start on the loadout your brief names (your first line says which). If you need a skill, MCP server, plugin or
the browser it doesn't give you, add it yourself: `loadout list --brief` names the layer, `loadout add <layer>`
restarts you in place with it and your conversation (#441). Then end your turn. No `claude --settings` and no edits
to `.fleet/loadout.json` or any loadout or settings file for this.

## Running things

- **No deploys, no `pulumi up` / `wrangler deploy`, no dev servers, watchers or `nx watch`** unless
  the brief says so.
- **Lean testing:** run the tests for the modules you changed (`vitest run <file>`) plus the
  package's own `typecheck` script (`pnpm nx run <project>:typecheck`). No full suites, no
  `--skip-nx-cache`, no repeat runs to prove a flake. **One heavy command at a time**; kill
  leftover `vitest` / `tsc` processes.
- **Dependency changes:** edit your package's `package.json`, then `pnpm install` **from the repo
  root** — first `pgrep -fl "pnpm install"` and wait if another install is running.

## Secrets

- **Never create, copy, read or print a secret value.** To check that a secret _name_ exists, use
  the repo's secret helper (names only; `AGENTS.md` or `fleet.config.json` says which). If a task needs a
  value set from a dashboard, fill the form, stop before Create, ask the human to click Create and copy it,
  then store it with the helper's `set NAME --from-clipboard` (never `pbpaste`). Otherwise write what is
  needed in your report and stop.

## Agents

- **Never spawn agents** that edit or outlive your turn: no general-purpose or other `Agent`-tool
  subagents, no `Workflow`, no `herdr tab create` / `pane split` + `agent start`. Inside Herdr a hook
  denies them anyway. Allowed: a read-only lookup through a native helper (`Explore`, `web-fetch`,
  `claude-code-guide`), per the `coordinate` skill's **Helper or tab** rule (`references/helper-or-tab.md`); it ends with your session.
- Need research or parallel help? Do it yourself, or `SendMessage` the coordinator asking for a tab
  (what it should do, which paths it would own). The coordinator decides and opens it.

## Messaging

- Report with the **`SendMessage`** tool to the coordinator session named in your start prompt.
  Your task name (`--name`) and place make your address (`<task>@<place>`), so the coordinator
  already knows who you are. If it doesn't answer, run `ListAgents`.
- Message only when **done, blocked, or ready for review.** Never acknowledgements, progress
  pings, or "starting now" — every message lands in the human's prompt.
- **Never type into a pane a human may be using:** no `herdr agent prompt`, `send-keys` or
  `pane send-text` toward the coordinator or any focused pane (a hook denies it when the pane has focus).
  Report with `fleet-msg send coordinator "<report>"` (your own place's coordinator; another place's is
  `coordinator@<place>`), even if a brief names a pane: it costs a working coordinator a few tokens, where
  `SendMessage` costs ~110 of wrapper (#685). One message per milestone, the detail inline unless the coordinator
  only relays it (then a file path for the agent who needs it).
- **Findings go on the board** _(only if the repo has a `board` skill; otherwise report findings to the coordinator)_. When your job is to test, review or beta-test, file each problem as a
  card with the `board` skill (`board file …`). Report the card numbers, not
  the findings. Working a card: `board claim`, then comment the fix sha on it. Leave the status to
  the coordinator.

## Checkpoint as you go

Keep **`.fleet/park/<your-name>.md`** current (create `.fleet/park/` if missing; sections in
`<fleet>/skills/park/references/worker-park.md` step 4). Update it at every milestone: a step done,
a commit, a remote job started or finished, a decision, a blocker. Don't wait to be told to park.
Then a park order, a crash or a compaction loses nothing.

- You run with `--autocompact 200000` and `FLEET_ROLE=worker`: near 160k tokens the checkpoint hook asks you
  to bring `.fleet/park/<name>.md` up to date, then at 200k Claude compacts in place and you carry on in the
  same tab. Never start a fresh session or pane for yourself. After a compaction, re-read your brief and your checkpoint before
  the next step.
- Leave an archived file in `.fleet/park/done/` alone; the coordinator moves old saves there.
- **Never write the branch's `docs/handoffs/<branch>.md`**: it is the coordinator's checkpoint, and parallel
  agents would overwrite each other. Your state goes in `.fleet/park/<name>.md` only.
- To restart you (a model change, a session started without `--autocompact`), the coordinator parks you and
  starts a fresh tab on your brief plus your checkpoint, so keep the checkpoint good enough for a stranger.

## Trials

If the session started with "Active trials" (or your brief lists them): These are trials the person agreed to. Use the new way by default. The first time you use one in a session, say so in one line starting "Trial:". If the person questions it or tells you to do it the old way, don't silently comply and don't argue: name the trial, say what it replaced and since when, and ask "keep trying, or go back?". On "go back", switch at once and set its Status to `dropped <date>` in the trials file. On "keep", carry on. The trials file
is `~/.config/fleet/trials.md`.

## When you finish

Report in the format your brief asks for. Default: what changed (paths), checks run and their
result, anything deferred, `git status --short -- <your paths>`, and what the human should look
at. Then stop; the coordinator closes your tab.

Ordered to park? Follow `<fleet>/skills/park/references/worker-park.md`. A full context needs no park: you compact
in place.

Waiting on GitHub (CI, a workflow, a merge): every session shares one GitHub account and its burst limit (#462).
Wait in one background command at a 60-second interval (`gh pr checks <n> --watch --interval 60`,
`gh run watch <id> --interval 60`), never a 10–20 s loop, and never two waits on the same thing.

Checking a web page: look with Claude in Chrome (`loadout add browser` if you lack it; ask the person once per
session before using their Chrome). A script (Playwright) only for runs that must repeat exactly or run headless,
through the repo's own committed helper; never attach a secret or token to requests by hand in a throwaway script.
