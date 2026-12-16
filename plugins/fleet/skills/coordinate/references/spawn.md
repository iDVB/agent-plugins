# Spawn an agent (coordinate §5 in full)

Read on demand from the `coordinate` skill. `${CLAUDE_PLUGIN_ROOT}` is the **fleet** plugin root (three folders
above this file).

## Inside Herdr

**One name everywhere:** the tab label, the Herdr agent name and the Claude session name (`--name`,
which `SendMessage` addresses) are the same `<name>`. Put your own session name in every prompt
(you start with `--name` too; the `ListAgents` header shows it otherwise).

One worker per explicit call: do **not** loop (a zsh `for` / `set --` loop doesn't word-split and
silently passes a bad agent name). The first prompt is Claude's positional argument, so nothing is
typed into the pane:

```bash
herdr tab create --workspace "$HERDR_WORKSPACE_ID" --cwd "$PWD" --label <name> --no-focus | jq -r '.result.root_pane.pane_id'
# → prints the new pane id, e.g. w4S:p4. Use that literal id below (separate calls).
herdr pane run <pane-id> "<fleet>/bin/loadout exec <loadout> --role worker --coordinator coordinator@<your place> -- claude --name <name> --model <model-id> --autocompact 200000 'Start: read <shared brief>, then .fleet/briefs/<name>.md, and do that brief. Your loadout: <loadout>. Report to the coordinator with SendMessage to <your session name> (else fleet-msg send coordinator), never herdr prompt.'"
herdr pane report-metadata <pane-id> --source fleet-loadout --token loadout=<loadout>   # the tab bar's $loadout
herdr agent get <pane-id> | jq -r '.result.agent.agent_status'   # working within ~10 s; fleet names it <name> (display only)
```

`<fleet>` is the plugin root as an absolute path: the pane's shell doesn't have the plugin's `bin/` on `PATH`.

## Loadouts

You stay on the bare `coordinator` loadout; each agent starts on the smallest loadout its task needs. Each Herdr
workspace has one coordinator seat (the README's launcher section): you hold it, and a plain `claude` or `claude -c` in
any of its panes brings you back with your loadout and name once your session has ended; other tabs get the default.
`claude -l coordinator -c` also works (`claude -l coordinator` for a fresh session). Never a tree
`use` for it: a tree `use` applies to every tab in that tree, so your agents would start as coordinators too.

- **Catalog:** `loadout list --brief` (one line each, ≤0.3k tokens). `loadout show <l> --why` for the detail,
  `loadout doctor` when a name doesn't resolve.
- **Choose:** the smallest loadout that covers the brief; stack add-ons for extras rather than picking a wider
  one: front-end testing `+browser` (claude-in-chrome), a security review `+security`. Write it in the brief
  (`Loadout: dev+browser`) so park and unpark can restart the agent on it.
- **Any loadout:** start an agent on whatever loadout its task needs; there is no spawn list (#440).
- **Missing a capability (#441):** loadouts are a context budget, not a permission boundary. Any agent, you
  included, finds the layer with `loadout list --brief` (each line says `when` to use it) and runs
  `loadout add <layer>`: inside Herdr the session ends its turn, exits and comes back in the same pane with the
  same name on `<current>+<layer>`, its conversation kept (`--resume <session id>`). Never refuse the task or ask
  the person to do it because a loadout lacks the tool. Nobody edits a loadout file for this.
- **`exec`** compiles the loadout into one inline `--settings` (nothing written) and starts claude with
  `FLEET_LOADOUT`, `FLEET_ROLE`, `FLEET_AGENT_NAME`, `FLEET_COORDINATOR` set, so the agent's first line names its
  loadout and coordinator. `--role worker` replaces the old `FLEET_ROLE=worker` prefix. It refuses `--settings`,
  `--mcp-config`, `--chrome` and `--bare` from you: change the loadout instead.
- **A worker in its own tree:** `herdr-wt <name> --loadout <l>` binds the tree and starts its agent on it.
- **Codex and Antigravity** get the env only (the loadout isn't applied there yet): give them the brief's
  capabilities in text.

**Literal pane ids, one step per call.** The `herdr-input-guard` hook denies `pane run` / `agent prompt` /
`send-keys` / `send-text` whose target is a shell variable or `$(…)`, because it can't check whether that
pane has focus. Create the tab, read the id it prints, then pass that id as written.

- **`--role worker` and `--autocompact 200000`:** every session compacts in place at 200k tokens, the
  coordinator too (README § Context). `FLEET_ROLE=worker` (set by `--role worker`) points the checkpoint hook at the agent's
  `.fleet/park/<name>.md` instead of the branch's handoff document; `--autocompact` covers a machine
  without `autoCompactWindow` set.
- Going through the shell keeps any account shim or `claude` wrapper on `PATH`. The prompt sits in
  single quotes, so keep single quotes out of it (write session names bare or in double quotes).
- **Fallback** when `pane run` can't be used: `herdr agent start <name> --kind claude --pane "$p"
--timeout 20000 -- $(loadout compile <loadout> --role worker --name <name> --coordinator coordinator@<place> --format shell)
--name <name> --model <model-id> --autocompact 200000 '<first prompt>'` (keep the `$(loadout compile …)` substitution). It **times out** (it waits for an idle prompt
  and the agent is already working) and leaves the Herdr name unset. Treat it as started when
  `herdr agent list` shows a `working` agent on `$p`, then `herdr agent rename "$p" <name>`. Last
  resort for an agent that takes no positional prompt: `herdr agent prompt <name> "<prompt>" --wait`
  into the fresh pane.
- A worker in another worktree: `--workspace <its ws id> --cwd <its worktree>`.

## Workers from other vendors

Herdr can host any supported kind (`herdr agent` lists them: `codex`, `gemini`, `cursor`, `opencode`, …). Pass the
vendor's own flags after `--`, e.g. `herdr agent start <name> --kind codex --pane "$p" -- -m <model>`. Non-Claude
workers don't load this plugin, so the brief carries everything they need: absolute paths (expand `<fleet>` /
`${CLAUDE_PLUGIN_ROOT}`) to `worker-rules.md`, the shared brief and the park procedures. Those are plain
Markdown and any agent can follow them. Codex also loads these skills from the installed fleet plugin.
A non-Claude worker can't use `SendMessage`: tell it to finish by writing `.fleet/reports/<name>.md`, then poll for
that file (`until [ -f … ]; do sleep 30; done` as a tracked background task) instead of waiting for a message.

## Messaging

- **Never type into a running agent's pane.** Every message after the start goes through
  `SendMessage`; never `prompt` / `send-keys` / `pane send-text` into the coordinator's pane or any
  pane a human may be typing in. The `herdr-input-guard` hook denies those commands when the target
  pane has focus, unless it is still a bare shell with an empty prompt line (the first `pane run` into a
  new tab the human is only looking at). Briefs say "report with SendMessage to <session name>", never "or a herdr prompt"
  and never a pane id to type into.
- **Messaging rule.** A Claude agent messaging a Claude agent on the same account uses `SendMessage`
  with the Claude session name `ListAgents` shows. Every other
  pairing, or a session `ListAgents` doesn't show (another Claude account, Codex), uses
  `fleet-msg send <address> "<text>"`: `<task>@<place>` for an agent, `coordinator@<place>` for a coordinator, a pane
  or session id (README § Agent addresses; `fleet-msg who` lists them). Never `herdr agent prompt`. The receiver runs nothing: the
  message arrives as a new turn, or between tool calls if it is busy, and its first line says how to
  reply. A Codex agent's `fleet-msg send` needs approval to leave its sandbox (the sandbox blocks the
  Herdr and Claude sockets), so the person sees one prompt per send; for a Codex worker also have it
  write `.fleet/reports/<name>.md`.

## Outside Herdr

`Agent` tool with a kebab-case `name`, a one-line `description`, and a prompt that says "read
`.fleet/briefs/<name>.md` and do that brief".

## Subagents inside Herdr

Workers are **visible Herdr tabs**, one per worker, named for the work — not hidden `Agent`-tool subagents; the
human must be able to see and read each one. This holds for **every** side agent, not only a planned fan-out: a
one-off research or review agent is a tab too. One exception: read-only lookup helpers (`Explore`, `web-fetch`,
`claude-code-guide`) may run as subagents: they don't edit and end with the session. A PreToolUse
hook in this plugin denies every other `Agent` call inside Herdr
(`FLEET_ALLOW_SUBAGENTS=1` lifts it; Claude Security's own agents pass).
