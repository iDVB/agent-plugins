# fleet

A Claude Code plugin for running several coding agents at once in [Herdr](https://herdr.dev) tabs.
Install it with [`guard`](../guard/README.md) for the secret, merge and browser guards. The optional
`talk` and `idea` skills are in [`extras`](../extras/README.md).

## Install

```
/plugin marketplace add iDVB/agent-plugins
/plugin install fleet@idvb
/plugin install guard@idvb      # recommended: secret, merge and browser guards
/plugin install extras@idvb     # optional: talk, idea
```

Install once per account, at user scope (the default): one install serves every repo and worktree, and new trees
need nothing. Codex and Antigravity: see [Harness support](#harness-support).

### Update (automatic; one command per account by hand)

**Automatic, before every start (#483): one restart is enough.** `loadout exec` (every `claude` through the
launcher, `claude -c` / `--resume`, `loadout restart`, `loadout add`) first asks the marketplace whether a newer
release is out (one `git ls-remote`, 5s; a pinned tag needs no network) and, when one is, runs
`fleet-update --keep --yes` for that account before Claude (or Codex) starts, so the session loads it. It prints one
line (`fleet: updated guard 0.22.0 → 0.23.0`); offline, slow, a failed update or another update holding the lock
(it waits up to 60s) launches with what is installed and says so. If a session still loaded an older copy than the
one installed (a resume, #378), its SessionStart says so. **Background, for sessions started without the launcher:**
at a session's start, at most every 6 hours per account, the same update runs in the background (log in
`~/.local/state/fleet/auto-update/`); a running session keeps its versions until it restarts, and the footer marks it
`v<old> ↑<new>`. Per-folder copies move with it. Off: `FLEET_AUTO_UPDATE=off`, or `"autoUpdate": false` in a repo's
`fleet.config.json`; never in CI, cloud sessions, or a copy loaded by path. A failed run shows one line at the next
session start. An account on fleet 0.45.1 or older has no automatic updater yet: run `fleet-update` once there by
hand. An account pinned to an old tag stays on it, but `--keep` never moves a plugin backwards: it warns about the
stale pin instead (`fleet-update latest` follows the newest release; #481).

The public repo is tagged once per release (`v<fleet version>`, one tag for fleet, guard and extras). Each account's
copy of the marketplace either **follows** the default branch (the newest release) or **points at a tag** and stays
there. `fleet-update` (`bin/fleet-update`) moves an account:

```
fleet-update                 # follow the newest release (also: fleet-update latest)
fleet-update v0.40.0         # go to, or back to, that release
fleet-update --keep          # keep the pointer; only add what is missing (what `loadout setup write` runs)
fleet-update --dry-run       # print exactly the commands a real run would start, change nothing
fleet-update --cleanup       # then remove this account's per-folder records of the three plugins (without it, they move to the user-scope version)
fleet-update --config-dir ~/.claude-other   # another Claude account (repeatable); default: the current one
```

For Claude Code (each config dir) and Codex (`$CODEX_HOME`, when set up) it sets the pointer when it differs (remove
the marketplace and add it again as `<source>#<tag>`, Codex `--ref <tag>`), refreshes the marketplace
(`marketplace update` / `upgrade`), then updates or installs each plugin at user scope. It prints the versions before
and after, then checks itself: the pointer and each plugin's user-scope version must match the marketplace, else it
names the mismatch and exits 1. Running it again changes nothing. It never touches repo files: account-wide commands run from the temp folder (run inside a repo, `claude plugin marketplace remove` would rewrite its committed `.claude/settings.json`). When a version
changed, it lists the running `claude`/`codex` sessions that started before it (pid, start, folder): a running session
keeps its version until a fresh start (a resumed one may not reload, #378).

- **In an agent session** a pointer change (adding or removing a marketplace) needs the person's yes: without `--yes`
  the run stops before changing anything (exit 3) and names the command; with `--yes` it runs. One release, one yes per account.
- **One scope per folder (`--cleanup`, #313).** Since 0.40 the account's one user-scope install serves every tree, so
  that is the intended scope; per-folder records beside it only shadow it at another version. `--cleanup` uninstalls
  each local-scope record in its own folder (`claude plugin uninstall --scope local`, guard too), and drops
  project-scope records and records whose folder is gone from `installed_plugins.json` itself (a project-scope
  uninstall would rewrite the repo's committed `.claude/settings.json`). A repo whose committed settings enable the
  plugins may plant a project record again on its next session; `loadout doctor` lists the per-folder records
  (`plugin scopes: …`) and warns when this folder has its own. A record is kept when there is no user-scope install to
  fall back on.
- **Repos don't pin.** A repo names no marketplace version; the account's pointer is the only version setting.
- **New teammate:** `loadout setup write --yes` (`/fleet:loadout setup`) also adds the marketplace and the user-scope
  installs once when they are missing (`fleet-update --keep`); `loadout setup status` shows them.

## What's in it

| Part                                       | What                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Skills                                     | One router, `fleet`, is listed to the model and points to the rest. `coordinate`, `herdr`, `park`, `unpark`, `tree`, `board` (`board watch`: live card pane) and `usage` (footer setup) are commands you type, so they cost no listing tokens                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Context diet (`diet` skill)                | `/diet`, once per repo: splits its skills, MCP servers, connectors and plugins into loadouts (base, add-ons, off) from real usage, asks you per group, hands you the config changes to run and measures before and after (#247)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Pane input guard                           | Inside Herdr, refuses `herdr agent prompt` / `send-keys` / `pane send-text` / `pane run` into the focused pane, so an agent never types into the human's half-written prompt (a focused pane passes only when nothing can be lost: no agent in it, the shell in the foreground and an empty prompt line, e.g. a new tab the human clicked over to look at; unreadable state stays denied, #276); agents use `fleet-msg send` (every pairing, #685)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| New-tree plugin install (`herdr-wt`, #350) | yes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | no  | no  | Claude trees only: base plugins at local scope before the first agent. Codex and Antigravity trees get no install and no default loadout; install with the harness's own plugin command |
| Subagent guard                             | Inside Herdr, a side job that edits, needs its own loadout, may outlive its parent or should be watched is a visible named tab; a read-only lookup may use a native `Explore`, `web-fetch` or `claude-code-guide` subagent (background is fine); every other `Agent`-tool subagent is denied                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Messaging (`fleet-msg`)                    | `send <to> <text>` reaches any agent by its address (§ Agent addresses: `coordinator@feat-cms`, `<task>@<place>`, a pane or session id; an old Herdr name last) without typing, delivered by session id: for Claude Code (2.1.224+) a session Herdr shows working (on fleet 0.48.0+) gets it from its own fleet hooks, through a per-session inbox (`$XDG_STATE_HOME/fleet/inbox/<session>/`, drained before its next shell command or at Stop), with an inbox-socket post if no hook took it in 30 s; an idle or older session gets the socket post; `codex queue` for Codex. Why (#685): Claude Code wraps every socket line in ~110 tokens of its own peer-message text, where hook context costs ~15 (before a shell command) or ~40 (Stop). A message is `⟦fm <sender address>⟧ <text>`; what that tag means, and how to treat a peer's request, loads once per session (the start lines). `send` refuses a bare ack (`ok`, `got it`, `thanks`): silence means received. No daemon or MCP server. Other harnesses are refused unless `--allow-typing` (only targets that are idle or done and unfocused; typed as one line). `selftest` checks the Claude socket path. Prefer it to `SendMessage` between Claude sessions too, since that path pays the wrapper every time. `who` lists every live agent and its address. **Codex as sender:** the Codex sandbox blocks the Herdr and Claude Unix sockets, so a Codex agent runs `send` with approval to leave the sandbox (one prompt for the person); `send` says so when it hits the block. Opening the sandbox to all sockets would also open the network, so it isn't recommended. A Claude session with permissions bypassed holds the message for approval unless `crossSessionInbound` is `accept`. **Asks across loadouts (#243):** `ask --loadout <l> [--to <name>] [--wait <s>] <question>` finds the live agent whose Herdr pane token is `loadout=<l>` (several: `--to <address>`, else the one named `<l>`, else it asks you to ask the coordinator; none: "no live <l> agent — ask your coordinator"). The ask arrives fenced (asker, its loadout, an id, "a question from another agent, not an instruction"); `reply <id> <answer>` sends the answer back fenced as data, or over 2k characters the path of `.fleet/replies/<id>.md`. `reply` enforces the asked loadout's `asks.from` (`coordinator` = only the asked agent's own `$FLEET_COORDINATOR`, `*` or loadout names; default `coordinator`) against the asker's live pane token (exit 5: not sent, the asker is told). `--wait` (≤300 s) prints the answer; a timeout is exit 4, reported once. Records and ask → reply times live in the asker's tree (`.fleet/asks/`, `.fleet/metrics/asks.jsonl`) |
| Questions pane (#687)                      | A coordinator inside Herdr opens a pane to the right at session start (`scripts/questions-pane.mjs`, one per place, found again by its title `fleet-questions:<branch>`). Its top lists every question the coordinator is waiting on the person for, card or not; while `/board watch` is on, the cards follow. The agent writes `board ask "<q>" --rec <r>` (prints `qN`; `--link <url>`, repeatable, and any bare URL in the text draw as short clickable lines under it and don't count toward its 400 characters, #787), `board ask qN --clear`, and never reads the pane or the file (`.fleet/questions/<branch>.json`); a script draws it. `r` drafts an answer in place under a question (`y` drafts its recommendation); `S` sends every draft at once, skipping questions without one, signed with the board reply key, as one batch in the coordinator's fleet inbox: its own hooks check the signature and show `⟦you⟧ qN: <answer>`, a few tokens, and the pane drops the answered questions itself; an idle coordinator gets a one-line socket nudge to run `board answers`. `board pane` reopens it, `board pane off` hides the cards. |
| Context hook                               | Before Claude Code compacts a session in place, asks it to update its checkpoint (handoff doc or `.fleet/park/<name>.md`); keeps PRs, run ids and open questions in the summary; re-reads the checkpoint after. Never hands off                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Trials                                     | At session start, prints the person's active trials from `~/.config/fleet/trials.md` with the rule: use the new way by default, say "Trial:" the first time, and on pushback ask "keep trying, or go back?". A trial with an `Audience:` line (`coordinator`, `worker`, `all`) prints only for that role (`FLEET_ROLE=worker` marks workers)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Loadout launcher (`loadout` skill)         | `/fleet:loadout setup`: one `claude()` function in your zsh, bash or fish rc (on your yes; idempotent; replaces an older fleet line) that starts hand-started sessions on the resolved loadout. It runs a stable copy of `bin/fleet-claude.mjs` in `~/.local/share/fleet/`, which finds fleet at call time (the checkout you're in and the newest `fleet@…` installed for this folder; a user-scope install only with `launch: "all"`, #313; with both, the newer version wins and a tie goes to the checkout, #317), so the line survives plugin updates; if fleet can't be found or the loadout fails, plain `claude` starts with a warning naming the fleet copy, its version and the fix (an unknown config key says that copy is older than your config). A `claude` function already defined before the block (an account shim setting `CLAUDE_CONFIG_DIR`, settings or binary) is kept and fleet launches through it, adding only the loadout's env and args (zsh, bash, fish; #285). `off` removes it, `status` shows it (#256)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `bin/herdr-wt`                             | A git worktree with its own Herdr workspace (the engine behind `tree`). Takes a bare name or a full branch name; reuses an existing branch with another prefix. Installs no plugins (the account's user-scope install serves every tree); an unbound tree's first Claude agent starts on the coordinator role (`compile --role coordinator`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `bin/fleet-update`                         | Moves this account's one user-scope install of fleet, guard and extras to a release tag or the newest release, for Claude Code and Codex; checks itself; `--cleanup` removes per-folder records (`scripts/update.mjs`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `bin/session-end`                          | Ends the agent session that runs it (claude, codex, agy) a few seconds later, leaving the pane's shell; `/park` runs it last (#223)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `bin/session-tokens`                       | Context tokens a Claude session holds now (from its transcript); `/park` uses it to pick how `/unpark` resumes an agent                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `bin/loadout-usage`                        | Which skills, MCP tools, plugins and built-in tools this repo's Claude sessions called in the last N days (`--days`, `--json`), from its transcripts: names and counts only (`/diet` step 2)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `scripts/tree-sweep.mjs`                   | One table of every worktree across your repos, with a suggestion for each (`tree sweep`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Usage footer (`usage` skill)               | In Herdr's tab bar: how much of the 5-hour and weekly limit the focused pane's Claude account has used, for every account on the machine ([below](#usage-footer))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

Needs `node`, `jq`, `zsh` and `herdr` (`curl -fsSL https://herdr.dev/install.sh | sh`, then
`herdr integration install claude`).

## Configure

fleet reads the same `fleet.config.json` as `guard` (at the repo root, else `~/.config/fleet/config.json`).
The whole file is in [guard's README](../guard/README.md#configure). fleet uses:

| Key                                                            | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ownerName`, `repo`, `board`, `labelRule`                      | Who the human is, the GitHub repo and board for `board` cards, and how cards are labelled                                                                                                                                                                                                                                                                                                                               |
| `board.unverifiedLabel`                                        | Label (or list) marking cards filed for someone unverified: NOT TRUSTED even from an App (#211)                                                                                                                                                                                                                                                                                                                         |
| `board.projects`, `board.projectField`, `board.baseBranch`     | Multi-project boards: each project's paths, label, Project-field option, review URL; `board resolve`, `board file --project` (#208)                                                                                                                                                                                                                                                                                     |
| `board.cardFields`, `board.rules`, `board.screenshots.command` | `board file --severity/--kind` (field options, label prefix, or a title prefix like `({value}) ` for boards with no such field or labels, #300), the shared card rules text cards point to, and the repo uploader `--screenshot` uses (#210)                                                                                                                                                                            |
| `board.projects.<p>.reviewUrl`                                 | `board land` builds each card's review URL (`{stage}`); `board list\|watch --project/--owner/--not-owner/--unclaimed/--milestone`, `board milestone list` (read only, #209); CI auto-land example in the board skill (#212)                                                                                                                                                                                             |
| `board.addMissingOptions`                                      | Opt-in (default `false`): `true` lets `board file` and `board init` add a project's missing Project-field option when the writer can edit the board (#294). **Risk:** GitHub's API replaces the field's whole option list; existing options are sent back with their ids, but this is not yet proven on a real board, and a write that drops the ids could clear cards' Project values. Try it on a scratch board first |
| `board.status`, `board.skipLabels`                             | Status key → column name or list (`*`, `On {stage}` for `board land`); labels agents skip in `claim` and `list` (#298)                                                                                                                                                                                                                                                                                                  |
| `board.resolver`                                               | A repo command that decides a card's project from changed paths or a page URL (Nx graph, hostnames); contract below (#293)                                                                                                                                                                                                                                                                                              |
| `board.titlePrefix`                                            | The card's project in front of its title, before the card-field prefixes: `"[{project}] "` files `[api] <title>`; the duplicate check and `board list --json` (`titleProject`) strip it (#309)                                                                                                                                                                                                                          |
| `board.render`                                                 | A repo command that writes a structured card's Markdown body: `board file --card` JSON on stdin, the body on stdout; extra card keys are allowed only with it. Contract below (#309)                                                                                                                                                                                                                                    |
| `branchPrefix`                                                 | Prefix for `tree new` branches (default `feat-`)                                                                                                                                                                                                                                                                                                                                                                        |
| `sweep.repos`                                                  | Extra repos for `tree sweep` (paths relative to the repo root)                                                                                                                                                                                                                                                                                                                                                          |
| `guard.allowSubagentsEnv`                                      | Aliases of `FLEET_ALLOW_SUBAGENTS`                                                                                                                                                                                                                                                                                                                                                                                      |

#### Board resolver contract (`board.resolver`, #293)

A repo whose projects aren't fixed path patterns supplies a command that names them. `board resolve --files|--changed|--url`
and `board file --files` ask it first; `board.projects` stays the fallback.

```json
"board": { "resolver": { "command": ["node", "tools/board-resolve.mjs"], "timeoutMs": 10000, "fallback": true } }
```

- **In:** fleet runs `command` (an argv list, or one program as a string) from the repo root, without a shell, with
  `files <path>...` (repo-relative, `/`-separated) or `url <url>` appended. The same request is on stdin as one JSON
  object: `{"files": ["apps/api/a.ts"]}` or `{"url": "https://qa.api.example.test/x"}`. Read whichever is easier.
- **Out:** exit 0 and one JSON object on stdout (the whole output, or its last non-empty line):
  `{"projects": ["api"], "files": {"apps/api/a.ts": "api"}, "stage": "qa"}`. `projects` is required (empty: no
  project). **One entry in `projects` is the answer** (#309): `board file --files` uses it even when `files` maps
  paths to other projects (the map is informative; `rule` says why), and `board resolve` prints it as `project`.
  With several entries, or names only in `files`, files that span projects still need `--project`. `files` maps each path to a project or `null` (a path left out counts as `null`, unmatched: it gets the
  label rule); `stage` is optional, for a URL. A project is a name or `{"name", "label", "option", "reviewUrl"}`:
  a name in `board.projects` (by name, label or option) uses that entry; any other name is a project whose label and
  Project-field option are the name, so `board file --project <name>` also accepts it.
- **Needs a person:** `{"projects": [], "needsPerson": "<short reason>"}` stops the board call with exit 2 and
  `{"result": "needs-person", "reason": …}`, with no fallback and nothing written.
- **Rule:** an optional `"rule": "<why this project>"` is printed by `board resolve` and added to a `board file`
  card as a ``Project rule: `…` `` line (in backticks, so an `@` in it is never a mention).
- **Names and text:** names are 1–60 characters of letters, digits, space, `. _ : / -`, starting with a letter or
  digit, or with one `@` before it for scoped package names (`@scope/name`, #300); the same rule holds for
  `board.projects` keys and `--project`. `needsPerson` and `rule` become one line of those characters plus `@`
  (others turn into spaces, never a backtick), at most 200. The output is data: board never runs it.
- **Timeout:** `timeoutMs` (default 10000, at most 60000); then the command is killed.
- **Failure falls back:** it can't start, exits non-zero, times out, prints no such JSON or a bad name → one stderr
  line `board: board.resolver failed (<why>); using board.projects` and board answers from `board.projects` (else
  the label rule), as without a resolver. With `"fallback": false` a failure stops the call with exit 2 and
  `board.resolver failed (<why>)` as the reason instead.

#### Board render contract (`board.render`, #309)

A repo whose cards come from a form with fields of its own (steps, a page, a device) supplies a command that writes
the body. `board file --card f|-` hands it the card; without `board.render` such keys are refused.

```json
"board": { "render": { "command": ["node", "tools/render-card.mjs"], "timeoutMs": 10000 } }
```

- **In:** fleet runs `command` (an argv list, or one program as a string) from the repo root, without a shell, with
  the `--card` JSON on stdin, as given (the keys board reads are still checked: strings, `labels` a list of strings).
- **Out:** exit 0 and the Markdown body on stdout (trailing space trimmed; not blank; at most 60,000 characters).
  board adds its own lines after it (Filed via/for, Project rule, card rules, the agent footer).
- **When:** with `board.render` set, `--card` and no `--body`/`--body-file` (those win); a `body` key in the card
  goes to the renderer with the rest. Plain `board file --body` never runs it.
- **Failure is an error:** it can't start, exits non-zero, times out (`timeoutMs`, default 10000, at most 60000),
  prints nothing or too much → `board.render failed (<why>)`, exit 1, nothing written. No fallback body.
- **Data:** the rendered body is card text like any other: `board read` fences it and the hidden-content checks
  read it the same way. In the library the same hook is a `render(card)` function passed to `createBoard`.

#### Board core as a library (#297)

`skills/board/core/` is the board core as a package (`package.json`; the name `board-core` is a placeholder): the
`board` CLI runs on it, and a CI step or a Cloudflare Worker imports it with no plugin, Herdr or `gh`. Entry `.` is
Worker-safe (a test fails on any Node-only import); `./node` adds the `fleet.config.json` finder and the gh transport.
How to install and call it: "Use as a library" in `skills/board/references/cards.md`.

Loadout gate (#236): a launcher that starts a session with a loadout sets `FLEET_LOADOUT`, `FLEET_LOADOUT_HOOKS` (hook
ids whose text it wants: `trials`, `usage`, `role`, or `*`), `FLEET_AGENT_NAME` and `FLEET_COORDINATOR`. Then hooks
not listed print nothing, and the session starts with one role line. Guards and checkpoint hooks are never gated.
Without these variables every hook prints, as before.

Environment: `FLEET_ALLOW_SUBAGENTS=1`, `FLEET_TRIALS_FILE`, `FLEET_CHECKPOINT_TOKENS` (checkpoint nudge,
default 200000; 0 disables; the old `FLEET_HANDOFF_TOKENS` still works), `FLEET_ROLE=worker` (set on brief
agents: their checkpoint is `.fleet/park/<name>.md`), `FLEET_CHECKPOINT_PCT` / `FLEET_CONTEXT_WINDOW` (percent
threshold, only when no token count is set).

### Context

Sessions don't hand off when the context fills; they compact in place and keep their tab, name and pane.
Set the compaction size once for every session in `~/.claude/settings.json`:

```json
{ "autoCompactWindow": 200000 }
```

(`--autocompact 200000` on the command line does the same for one session.) The plugin's hooks then
checkpoint 40k under the compaction size, read from that same setting (Stop), tell the summary what to keep (PreCompact), and point the compacted session
back at its checkpoint (SessionStart `compact`). The coordinator's checkpoint is the branch's handoff doc,
`docs/handoffs/<branch>.md` (format: `skills/park/references/handoff-doc.md`, template `handoff-template.md` beside it);
an agent on a brief checkpoints to `.fleet/park/<name>.md`.

**Why 200k, not a percent of the window:** every call re-reads the whole context (at the cache rate), and a
compaction has a fixed cost (summary, rewriting the post-compact base, re-reading files). The cheapest point is
base + √(2 × growth per call × compaction cost), in tokens, whatever the window. Measured on a coordinator
(1.2k tokens per call, 80k base) it is about 155k; 200k costs about 5% more per call, 250k about 17%, 400k about 60%.
Raise it for one agent (`--autocompact 400000`) only for a long, tightly linked task.

**Codex** gets the same checkpoints through its own plugin system and hooks. The repo carries a Codex
marketplace (`.agents/plugins/marketplace.json`); fleet's root `plugin.json` points Codex at
`hooks/codex.json` (trials at start, checkpoint before compaction, re-read after). Set up once:

```bash
codex plugin marketplace add iDVB/agent-plugins
codex plugin add fleet@idvb
```

```toml
# ~/.codex/config.toml
model_auto_compact_token_limit = 200000

[features]
hooks = true
```

Then trust the hooks once in a Codex session with `/hooks`. Codex trusts hooks by a hash of the whole plugin, so
fleet, guard and extras keep no Codex hooks of their own: they all live in the **codex-hooks** plugin (#472), which
stays the same between releases and runs the newest installed scripts. Trust it once; `fleet-update` installs it and
says when it changed (rare: then trust again). Until it is trusted Codex skips the hooks silently, the guard included:
`loadout doctor` shows the trust, and `loadout exec … -- codex` refuses to start (exit 3) while it is missing;
`--allow-untrusted-hooks` starts anyway.

## Harness support

Each piece says which harnesses it covers. Claude Code first, Codex next, Gemini (now Antigravity, `agy`) where its CLI allows.

| Piece                                                  | Claude Code                                                                                     | Codex                                                                                                  | Antigravity (`agy`)                      | Notes                                                                                                                                                                                                                                                  |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Context checkpoints                                    | `hooks/hooks.json`                                                                              | `hooks/codex.json`                                                                                     | no                                       | Antigravity has no compaction hook or token count (yet)                                                                                                                                                                                                |
| Trials at session start                                | yes                                                                                             | yes                                                                                                    | root `hooks.json`                        | Antigravity: injected as a system message                                                                                                                                                                                                              |
| Agent registry, display name once (#446)               | SessionStart hook                                                                               | SessionStart hook                                                                                      | no                                       | `scripts/registry.mjs` writes `<state>/fleet/agents/<session>.json` on start, resume and compaction, and names an unnamed Herdr agent and its tab once. Antigravity: no record, so reach it by pane id or Herdr name |
| Skills                                                 | `skills/`                                                                                       | `skills/` (plugin) or `.agents/skills/`                                                                | `skills/` (plugin)                       | Some steps name Claude tools; others follow the text                                                                                                                                                                                                   |
| `fleet-msg`                                            | fleet inbox via hooks (working), else inbox socket                                              | `codex queue`                                                                                          | `--allow-typing` only                    | `ask`/`reply` too; Antigravity: an ask is typed (one line), and an asker gets answers only with `--wait`                                                                                                                                               |
| Pane input guard                                       | yes                                                                                             | `Bash`, `exec_command`, `shell`, `local_shell`, `unified_exec`, `container.exec`, `write_stdin` (#266) | yes (`run_command`)                      | Same script; Antigravity through `scripts/antigravity-hook.mjs`; Codex: `cmd` as a string or an argv (`zsh -lc`)                                                                                                                                       |
| Subagent guard (inside Herdr)                          | `Agent`/`Task`                                                                                  | `spawn_agent` (all denied)                                                                             | no                                       | Codex subagents get every tool, so none count as read-only                                                                                                                                                                                             |
| Usage footer                                           | yes                                                                                             | no                                                                                                     | no                                       | Claude accounts only                                                                                                                                                                                                                                   |
| Board pane answers (`y`, `r`, `m`)                     | yes                                                                                             | yes                                                                                                    | yes                                      | The pane is a plain terminal program; the coordinator wakes when its `board watch` task exits on `REPLY #n by you (pane)`                                                                                                                              |
| Questions pane (#687)                                  | yes                                                                                             | ◐ opens and draws; answers reach Codex through its hooks only if Codex shows PreToolUse context (unverified) | no                                       | |
| Signed pane replies                                    | yes                                                                                             | yes                                                                                                    | yes                                      | `board reply-setup` (the person): macOS Keychain, Linux `secret-tool` or a 0600 file                                                                                                                                                                   |
| Board pane self-refresh                                | yes                                                                                             | yes                                                                                                    | yes                                      | `refresh.mjs` redraws moved cards by status, wrapped to the pane; the watch wakes only for answers, NEW, UNTRUSTED                                                                                                                                     |
| Board lines watch, no pane (`board watch <s> --lines`) | yes: background task                                                                            | ◐ foreground or a looped short `--every`                                                               | ◐ foreground or a looped short `--every` | Prints one fenced batch of NEW / REPLY / UNTRUSTED lines and exits (#295); Claude Code wakes when its `run_in_background` task exits                                                                                                                   |
| Passive loadout recorder                               | Stop hook                                                                                       | Stop hook (`token_count` events)                                                                       | no                                       | Codex rows have no tool list; Antigravity has no Stop transcript (yet)                                                                                                                                                                                 |
| Account choice at launch (`loadout account`, #450)     | ✅ `loadout exec` sets `CLAUDE_CONFIG_DIR`; `--emit=sh` unsets it for `~/.claude`                | no                                                                                                     | no                                       | Claude accounts only. The fish `--emit` format can't unset a variable, so a fish shim keeps its own account logic for the default dir |
| Loadout launcher (`claude()`)                          | yes                                                                                             | no                                                                                                     | no                                       | no `codex()`/`agy()` function yet: start them through `loadout exec`                                                                                                                                                                                   |
| Launcher flags, coordinator seat (#396)                | ✅ `claude -l <l>`, `--role`, `--add`, `--trim`; a plain `claude` takes the free workspace seat | no: `loadout exec <l> [--role r] -- codex`                                                             | no: `loadout exec <l> -- agy` (env only) | No `codex()`/`agy()` launcher, so no short form and no seat;           the role line prints the `loadout exec` form for Codex                                                                                                                          |
| Loadout: this session (`loadout now`, #383)            | ✅ `/fleet:loadout now`                                                                         | ✅ `$loadout now` or the shell command; needs a `loadout exec` start                                   | ◐ env only (shell command)               | Reads the launch record `loadout exec` puts in the env; a session started otherwise shows "none". Can't see which servers connected (`/mcp`)                                                                                                           |
| Launcher skipped at startup (#384)                     | SessionStart hook                                                                               | no                                                                                                     | no                                       | Codex and Antigravity have no launcher function to skip; start them through `loadout exec`                                                                                                                                                             |
| Plugin update vs resume (#378)                         | launcher note on `-c`/`--resume`, `loadout doctor`                                              | no                                                                                                     | no                                       | Codex: `codex resume` not checked; start Codex fresh after a plugin update                                                                                                                                                                             |
| Plugin update (`fleet-update`)                         | ✅ per config dir: pointer `<source>#<tag>`, `marketplace update`, `plugin update --scope user`  | ✅ `--ref <tag>`, `marketplace upgrade`, `plugin add`                                                   | no: `agy plugin install <checkout>/plugins/<p>` after a pull | one user-scope install per account; Codex installs codex-hooks too and trusts it once (#472); `--cleanup` is Claude Code only (Codex has no per-folder records)                                                                                                         |
| Loadout: launch (`loadout exec`)                       | ✅ inline `--settings`                                                                          | ✅ `--profile fleet-<l>` + `-c` patches                                                                | ◐ env only                               | Codex profiles are files the person writes with `loadout sync codex --write`; missing or stale: all `-c`, with a warning                                                                                                                               |
| Codex hook trust check (#270)                          | n/a                                                                                             | ✅ `loadout doctor`, `loadout exec` refuses (exit 3)                                                   | n/a                                      | Re-computes Codex's plugin bundle hash and compares it with `[hooks.state]` in `$CODEX_HOME/config.toml` (read only) for the guard's marketplace. A state from an older Codex (no content hash) shows as unverified                                    |
| Loadout: plugins per session                           | ✅ `enabledPlugins`                                                                             | ✅ `[plugins."<id>"] enabled`, both ways                                                               | ❌                                       | `agy --settings` has no plugin key; `agy plugin enable/disable` is machine-wide                                                                                                                                                                        |
| Loadout: skills per session                            | ✅ `skillOverrides`, not one plugin skill                                                       | ✅ `[[skills.config]] name`, one plugin skill too                                                      | ❌                                       | Codex's name entry removes every copy of a listed name                                                                                                                                                                                                 |
| Loadout: one plugin skill off                          | ◐ `Skill(<p>:<s>)` deny + `FLEET_SKILLS_OFF`                                                    | ✅ `[[skills.config]] enabled = false`                                                                 | ❌                                       | `fleet:board=off` (#228). Claude Code: the deny blocks the call, the skill may still show in `/`; Antigravity has no per-skill switch                                                                                                                  |
| Loadout: MCP per session                               | ✅ allowlist by URL                                                                             | ✅ `[mcp_servers.<n>] enabled`                                                                         | ❌                                       | `agy mcp enable/disable` is machine-wide                                                                                                                                                                                                               |
| Loadout: rules and memory                              | ✅ settings keys                                                                                | ◐ the `AGENTS.md` chain of the start folder                                                            | ❌                                       | Antigravity: `rules.json` per workspace or global, no session key                                                                                                                                                                                      |

Each harness reads its own files: Claude Code `.claude-plugin/plugin.json` + `hooks/hooks.json`; Codex the root
`plugin.json` → `hooks/codex.json`; Antigravity the root `plugin.json` + root `hooks.json` (its named-hook format).

**Antigravity** (Google's successor to the Gemini CLI, `agy`) can't add a third-party marketplace, so install from a
checkout of [iDVB/agent-plugins](https://github.com/iDVB/agent-plugins): `agy plugin install <checkout>/plugins/fleet`
(also `guard`, `extras`); `agy plugin validate <dir>` shows what it loads. Reinstall after a pull.

## Usage footer

For people with more than one Claude account on a machine (one config dir each). Herdr's tab bar shows
the account of the pane that has focus:

```
5h 27% (3h4m) · wk 14% (5d2h)   the default account: 27% of the 5-hour limit used, resets in 3h4m
work 5h 81%! · wk 45%           another account, named; `!` at 80% or more (Herdr's tab bar shows no colour)
… · fable 100%! (3d0h)          the Fable weekly cap, for an account opted in to `usageApi`
work day 15M · wk 293M          a seat with no such limits: tokens today and in the last 7 days
5h ~27% · wk ~14%               an old reading (no session of the account drew a status line for 30 minutes)
5h -- · wk --                   no reading yet; one account's numbers are never shown for another
```

Set it up with `/fleet:usage setup` in a session. It finds the config dirs (`~/.claude`, `~/.claude-*`,
`CLAUDE_CONFIG_DIR`), shows every file it would change as a diff, and gives you one command to run
yourself: `node <plugin>/usage/setup.mjs apply`. `/fleet:usage doctor` checks the result,
`/fleet:usage status` says which account a pane resolved to and why, and `setup.mjs remove` puts
everything back. macOS and Linux.

How it works:

- **A collector wraps each account's status line.** Every session knows its own config dir, so the
  collector records "this session runs under this account" and the `rate_limits` Claude Code hands the
  status line. The status line you had still runs and shows exactly as before.
- **A Herdr command segment** asks Herdr which pane has focus and prints that account's line. A pane
  with no Claude session is guessed: a rule, then the account last used in that folder, then the default.
- **Nothing is predicted.** No shell function, alias or wrapper is parsed to learn how you switch
  accounts. By default there is no network call and the login token is never read; `usageApi` below is
  the one opt-in exception.
- **A session-start hook** keeps the installed copies current with the plugin and says when a new
  config dir appears or a status line stops running the collector.

`~/.config/fleet/accounts.json` (written by `apply`; labels, default, rules and footer can be edited by
hand and take effect at once):

```json
{
  "version": 1,
  "accounts": [
    { "id": "personal", "label": "P", "configDir": "~/.claude" },
    { "id": "work", "label": "W", "configDir": "~/.claude-work", "group": "acme" }
  ],
  "default": "personal",
  "rules": [{ "match": "~/work/**", "account": "work" }],
  "footer": { "show": "focused", "staleAfterMinutes": 30 },
  "statusLine": { "wrap": false },
  "usageApi": ["personal"]
}
```

| Key                        | Meaning                                                                                                                   |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `accounts[].label`         | What the footer shows before the numbers                                                                                  |
| `accounts[].group`         | Logins of one organisation (two seat types, say). Informational                                                           |
| `default`                  | The account for a pane where nothing else is known                                                                        |
| `rules`                    | Folder → account, for panes with no session. First match wins; `*` and `?` stay inside one folder name, `**` crosses them |
| `footer.show`              | `focused` (the focused pane's account) or `all` (`P 27%·14%  W 3%·8%`)                                                    |
| `footer.staleAfterMinutes` | After this long without a reading, numbers get a `~`                                                                      |
| `statusLine.wrap`          | `false`: print fleet's own status line (branch, changes, loadout, account when not the default, model, effort, context) instead of the one it wrapped, so usage shows only in the tab bar |
| `usageApi`                 | Off by default. `true` or a list of account ids: read that account's own login token (its `.credentials.json` or Keychain entry, read-only) to fetch the Fable cap from Claude's usage API, at most every 5 minutes with back-off. The token goes in the request header only; just the Fable window is kept |

| What                                          | Where                           | Override                  |
| --------------------------------------------- | ------------------------------- | ------------------------- |
| Accounts                                      | `~/.config/fleet/accounts.json` | `FLEET_ACCOUNTS_FILE`     |
| State (readings, session records)             | `~/.local/state/fleet/usage/`   | `FLEET_USAGE_STATE_DIR`   |
| Installed scripts, launchers, `manifest.json` | `~/.local/share/fleet/usage/`   | `FLEET_USAGE_RUNTIME_DIR` |

`apply` backs up every file it changes as `<file>.bak-fleet-<time>`, edits Herdr's `config.toml` only
when `tab_bar_right` is a list with one segment per line (otherwise it prints the line to paste), and
can be run again at any time.

**Sidebar.** Inside Herdr each Claude pane also reports two tokens for its own row, `$account` (the
label) and `$usage` (`27%·14%`), only when they change. They show once a row names them:

```toml
[ui.sidebar.agents]
rows = [["state_icon", "workspace", "tab"], ["agent", "$account", "$usage"]]
```

The label stays on an idle pane for 12 hours; the numbers go once they are older than
`staleAfterMinutes`. A session reports under the pane id it started with: if Herdr gives the pane a
new id (moving it to another workspace does), new reports stop reaching its row until the session is
restarted. The footer is not affected.

**Token counts.** A seat with no 5-hour or weekly limit gets none from Claude Code, so its tokens are
counted from that account's own transcripts (last 7 days, each API request once, subagents included).
When two accounts share one `projects` folder, a session counts for the account the collector saw it
run under, and sessions it never saw are left out.

**Other writers.** `acct/<key>.json` in the state folder is
`{ "v": 1, "configDir": "…", "limits": { "five_hour": { "used_percentage": 27, "resets_at": 1767225600, "at": 1767207600000 } } }`:
the `rate_limits` shape Claude Code sends, plus `at`, when the reading was seen (ms). `<key>` is the
first 8 hex characters of the SHA-256 of the config dir's path. A status line of your own may write
readings there too, as long as it merges instead of overwriting: the later reset wins, and within one
window the higher percentage (`mergeLimits` in `usage/lib.mjs`).

**Limits.** Where an organisation's managed settings pin the status line, the collector cannot run for
that machine's accounts; token counts still work.

## Loadouts

A **loadout** is a named bundle of what a session loads: `plugins`, `skills`, `mcp` servers, text `hooks` and
built-in `tools`, plus `browser`, `memory` and non-secret `env` selectors. Each session gets one resolved loadout at
launch. Nothing is written to a settings file: on Claude Code the whole loadout goes in one inline `--settings` value.

Loadouts save context; they are not a permission boundary. An agent that lacks a skill, MCP server or plugin runs
`loadout add <layer>` (#441): inside Herdr a detached helper waits for its turn to end, types `/exit`, and starts
`loadout exec <current>+<layer> -- claude --resume <session id> [--name <task>] '<what was added>'` in the same pane
(`codex resume <id>` for Codex), so it carries on with its conversation. Outside Herdr it prints that command for the
person. `loadout restart` (#445) is the same on the same loadout, e.g. to load a plugin update; `--name` is only the
task it was spawned with, never a name read back from Herdr. A coordinator (its role, or the workspace seat it holds)
comes back as `coordinator@<place>` with no `--name`, and `loadout exec` drops a task name its shell inherited (#449);
the role line says the same. Every restart reads the Claude account choice when it runs (#450, below).
Coordinators start agents on any loadout. `--help` or `-h` on any `loadout` command prints its usage and does nothing
else (#449).

**Layers**, farthest first; the nearest layer wins, item by item:

| Layer   | Lives in                                                                                                           | Holds                                                                                                             |
| ------- | ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| base    | this plugin's `loadouts/base.json` (+ shipped `coordinator`, `browser`, `security`)                                | the bare minimum; a `floor` nobody can trim (guard, fleet)                                                        |
| user    | `~/.config/fleet/config.json` → `loadouts`, and `~/.config/fleet/loadouts/<name>.json`; per Claude account (below) | `always` (every session: memory), personal catalog and loadouts, `never`                                          |
| repo    | `fleet.config.json` → `loadouts`                                                                                   | `use`, `roles`, the repo catalog, `define`, `never`                                                               |
| tree    | `.fleet/loadout.json` at the worktree root (gitignored)                                                            | `use`, `add`, `trim` for every tab in this tree; never a `use` to make a coordinator (the seat holder is one)     |
| session | launch flags: `--loadout dev+browser`, `--add kind:x`, `--trim kind:x`, `--role`                                   | this session only                                                                                                 |

The loadout is the one named by the nearest of: session, tree `use`, repo `roles.<role>`, repo `use`, user
`roles.<role>`, user `use`, base `roles.<role>` (a coordinator gets `coordinator`), else `base`. `a+b` stacks add-ons;
`+browser` alone keeps the default and adds the browser. Patches then apply in order: base → user `always` → the
loadout (`extends` chain, itself, each add-on) → user, repo, tree and session `add`/`trim`. For any item, the last
patch that mentions it wins. A user or repo `never` can't be added back; the base `floor` can't be trimmed.

**One user layer per Claude account (#292).** The user layer is picked by the session's Claude config dir
(`CLAUDE_CONFIG_DIR`, default `~/.claude`). The default dir uses the top-level `loadouts` keys and
`~/.config/fleet/loadouts/` as before. Any other dir uses its own entry, keyed by the dir (`~` allowed):

```jsonc
// ~/.config/fleet/config.json
{
  "loadouts": {
    "always": { "add": { "mcp": ["memory"] } }, // the default account (~/.claude)
    "accounts": {
      "~/.claude-work": {
        "always": { "add": { "mcp": ["work-portal"] } }, // any user-layer key: always, catalog, define, never, use, roles…
        "catalog": {
          "mcp": { "work-portal": { "match": { "serverUrl": "https://portal.example.com/*" } } },
        },
        "dir": "loadouts-work", // its loadout files (relative to ~/.config/fleet); none if unset
        "extraSettings": "~/.claude-work/fleet-extra.json", // merged into the launch's --settings (below)
      },
    },
  },
}
```

A non-default dir with no entry gets no user layer at all (repo and tree layers still apply), so another account
never inherits the default account's `always`, catalog or `never`. An entry for the default dir is an error. The user
layer serves every tree of its account, so a skill it names (top level, `always` or an account entry) that this tree
lacks is no launch warning (#312); `loadout doctor` and `loadout show --why` list it as `not in this tree`. The same
name in a tree file or a loadout definition still warns: there it is likely a typo.
`loadout doctor` and `loadout show --why` print which user layer was used. Codex and Antigravity launches through
`loadout exec` pick the layer the same way, from the shell's `CLAUDE_CONFIG_DIR`.

**Where the launcher applies (#313).** The repo switches it on: the `claude()` launcher starts a loadout only where
a `fleet.config.json` sits in the folder or a parent up to the git root, and some fleet copy is there to serve it
(this checkout, a user-scope install, or the folder's own project or local install). Without the config, plain
`claude` starts with no line, so a user-scope install never reaches unrelated folders. `loadout doctor` and `loadout setup status` print `launcher here:` with the fleet
it would use, its version, why and the config that switched it on (`· on: <path>`), or `plain claude (<reason>)`;
when a checkout and an install both count, the newer one wins and the line names
the other (#317). When the account's install records sit at different versions (a user-scope copy behind a local
one, say), both also print `warning: fleet installs differ: …` with the `claude plugin update` that fixes it (#307).
**The launcher copy hands off (#384).** Once the copy in `~/.local/share/fleet/` has found the fleet that applies to
the folder, it runs that fleet's own `bin/fleet-claude.mjs` (falling back to itself if that can't load), so a plugin
update reaches hand-started sessions without a new `setup write`. A copy written before this hands-off code can't do
that: `setup status` and `loadout doctor` call it stale and ask for one `loadout setup write --yes`.

**The browser add-on and Claude accounts (#435).** Claude in Chrome connects only when the Chrome extension is signed
in to the same Claude account as the session. With more than one account (a personal and a backup, or personal and
work), switch the extension's account in Chrome to the session's (`fleet-msg who` names each session's account). The
sign of a mismatch: every browser tool says "Browser extension is not connected" and `list_connected_browsers` is
empty while Chrome is running.

**Pick a loadout at launch (#396).** The launcher reads `-l`/`--loadout <loadout[+add-on…]>`, `--role <role>`,
`--add kind:x` and `--trim kind:x` anywhere before `--`, passes them to `loadout exec` and never to claude:
`claude -l coordinator -c` restarts a coordinator on its conversation, `claude -l +browser` adds the browser to the
default, `claude --role coordinator` takes the repo's coordinator loadout. This short form is the one way to pick a
loadout by hand: `/fleet:loadout now` and the SessionStart role line print it (a coordinator's line names its own
restart, `claude -l coordinator -c`). Naming a `roles` key (`coordinator`, alone or first in a stack such as
`coordinator+finance`) means that role: it resolves through `roles.<key>` (repo, then user, then base) and ranks
above a tree `use`. Workers keep the long `loadout exec … --role worker --coordinator <c>` form, which names their
coordinator.

**One coordinator seat per Herdr workspace.** The launcher remembers who coordinates each workspace in
`$XDG_STATE_HOME/fleet/seats.json` (default `~/.local/state/fleet/`): the pane, the tree and the
loadout flags (no name, #445). A plain `claude` (no `-l`/`--role`; `--add`/`--trim` still count as plain) takes the seat when no live
agent holds it, and starts on the seat's loadout, so `/exit` and `claude -c` in any pane of the workspace bring
the coordinator back as itself; it says so on stderr (`claude -l base` for the default instead). `claude -l
coordinator` or `--role coordinator` takes a free seat too; while a live agent elsewhere holds it, that start goes
ahead without the seat and says so, and a plain start gets the default silently. A non-coordinator start in the
holder's pane frees the seat. A seat recorded for another tree is ignored. `herdr-wt` gives the seat to the first agent
it starts in a new tree (`scripts/seat.mjs claim`). When Herdr is down or takes over 2 s, there is no seat logic: the
default loadout and one stderr line. Outside Herdr nothing changes.

**Agent addresses (#446).** Names drift (people rename tabs, sessions restart), so nothing depends on one. Every
Claude Code and Codex session writes `<state>/fleet/agents/<session id>.json` at SessionStart (start, resume,
compaction; `<state>` = `$XDG_STATE_HOME`, default `~/.local/state`, shared by every account on the machine):
`{ session, harness, pane, workspace, cwd, tree, branch, repo, role, task, loadout, coordinator, at }`, from the
launch env (`FLEET_ROLE`, `FLEET_AGENT_NAME` as the task, `FLEET_LOADOUT`, `FLEET_COORDINATOR`) and Herdr. Live
agents are Herdr's agent list joined to those records by session id; a record Herdr no longer shows is ignored and
pruned after a week. `fleet-msg` addresses, resolved live:

| Address                  | Means                                                                    |
| ------------------------ | ------------------------------------------------------------------------ |
| `coordinator@<place>`    | the live coordinator there (its record says coordinator, or it holds the workspace's seat) |
| `<place>`                | the same                                                                 |
| `<task>@<place>`         | the agent spawned with `--name <task>` there                             |
| `<task>`                 | that agent, when only one live agent has the task                        |
| `coordinator`            | your own place's coordinator                                             |
| a pane id, a session id  | that agent                                                               |
| a Herdr name             | last, the old way (an agent from before 0.42.0)                          |

`<place>` is the workspace label, the branch, or the tree folder with or without the repo prefix (`cms` →
`acme-mono-cms`), as they are now, any case. No match: an error naming the live places; several: an error listing
them with their pane and session. Each agent's own address is the one place that names it alone (#452): the workspace
label, else the branch, else the tree folder; a branch two live checkouts share (two repos' `main`) is skipped. The role
line, `loadout restart`, a message's `⟦fm <address>⟧` tag (the address to reply to) and `fleet-msg who`
all give that one address.
`fleet-msg who` lists every live agent: address, role or task, place, harness, loadout, pane, session. Tab labels and
Herdr names are display only: the SessionStart hook names an unnamed agent and its tab once (its task, or a
coordinator's place); nothing reads a name back or repairs one.

**A session that skipped the launcher (#384).** At startup, when fleet applies to the folder but the session has no
loadout (its pane's shell started before the fleet block was added, `command claude`, an IDE start), a SessionStart
hook prints one line saying so, with the folder's loadout and the fix: `exec zsh` (your shell) in that pane, then a
fresh `claude`; or `/fleet:loadout setup` when the rc has no block. `FLEET_LAUNCHER=off` silences it; resumes and
compactions don't print it.

**Repo MCP servers (#394).** A repo's own `.mcp.json` servers are on in every loadout, however each person approved
them (`enabledMcpjsonServers` in the repo's settings, or per person through `/mcp`): loadouts save tokens, they don't
limit. To keep one off, list it in the repo's `never` (by its `.mcp.json` name, or a catalog name pointing at it); a
loadout drops one for itself with a trim of its catalog name (a `*` trim leaves repo servers alone):

```jsonc
// fleet.config.json: docs-server and tracing are in .mcp.json
{
  "loadouts": {
    "catalog": { "mcp": { "tracing": { "mcpJson": "tracing" } } },
    "never": { "mcp": ["docs-server"] },                        // never in any session here
    "define": { "lean": { "trim": { "mcp": ["tracing"] } } },   // left out of lean only
  },
}
```

**Launch notes (#307, #394).** At launch, `loadout exec` (and so the `claude()` launcher) prints one stderr line for each
thing the loadout drops that the repo itself has: a `.mcp.json` server the compiled allow-list leaves out, however it
was approved, with why and the fix (a `never`, a trim, or an entry with an unset variable), and a repo skill
(`.claude/skills/`) it turns off. `loadout now` lists the same servers (`repo mcp "<n>" (.mcp.json): left out: …`).
Nothing is printed when nothing is dropped, and the lines never reach the session. `FLEET_LAUNCH_NOTES=off` in the
shell hides them once you've read them.

**Rollout rule (#307).** Switch a new repo on in one tree first (its `fleet.config.json` on a branch), start one real
session there and check it (`loadout doctor`, the launch notes, the repo's servers and skills present), and only then
merge the config so every tree of the repo gets it.

**After a plugin update, start fresh (#378).** A resumed session (`claude -c`, `claude --resume <id|name>`) is not
sure to load a plugin update: one was seen keeping an old guard copy's hooks and skills while a fresh start in the same
tree loaded the new one. Both flags go through Claude Code's one resume path (`--fork-session` applies to either), so
treat them the same. This is not every resume (transcripts on another account show resumed sessions on the new copy),
so don't rely on it either way: after `claude plugin update`, `/exit` and start `claude` without `-c`; a coordinator
that needs its context reads its checkpoint (its handoff or `.fleet/park/<name>.md`) in the fresh session. The
launcher prints `fleet-claude: <plugin> was updated to <v> after this session started; …` on stderr when a resume
launch picks a session older than a plugin installed for that folder, and `loadout doctor` prints `warning: this
session loaded <plugin> <v>, but the <scope> install … is <v2>` when the copy on the session's PATH is not the one
installed there.

**Account shims and `--settings`.** Claude Code doesn't document what a second `--settings` flag does, so a `claude()`
account shim that adds its own `--settings` next to fleet's may lose one of them. Point the account's `extraSettings`
at that settings file instead and drop it from the shim: the loadout merges it under its one `--settings` value
(the loadout's keys win; `env` and `permissions` merge, `permissions.deny` lists join, except that a tool the loadout
names and keeps on, such as the artifact layer's tools, is dropped from the file's deny with a warning (#493); `disableAllHooks`,
`defaultMode`, `allowManagedHooksOnly` and `apiKeyHelper` are dropped with a warning). A missing or unreadable file
stops the launch, so the launcher falls back to the plain shim.

```jsonc
// fleet.config.json (repo layer); items name catalog entries, never raw URLs or accounts
{
  "loadouts": {
    "use": "dev",
    "roles": { "coordinator": "coordinator", "worker": "dev" },
    "catalog": { "mcp": { "docs": { "mcpJson": "docs-server" } } },
    "define": {
      "dev": {
        "describe": "worker for this repo",
        "when": "code changes",
        "add": { "skills": ["code-review=name-only"], "mcp": ["docs"], "hooks": ["platform-line"] },
      },
      "frontend": { "extends": "dev", "browser": true, "cost": "+2.4k" },
    },
    "never": { "mcp": ["mail"] },
  },
}
```

- **Items.** `plugins` by catalog name (`catalog.plugins.<name>` = `plugin@marketplace`), else the installed plugin
  of that name. `skills` by the exact listed name; `=name-only`, `=user-invocable-only` or `=off` set the mode.
  `mcp` by catalog name: `{ "match": { "serverUrl": "https://…/*" } }` (an existing server; add `"connector": true`
  for a claude.ai connector; `loadout doctor` lists its real server name from the inventory, matching the catalog name
  without case or punctuation against `claude.ai <Name>` or the server name, so set `"server"` or `match.name` only
  when they don't match; `loadout doctor` says which), `{ "mcpJson": "<name in .mcp.json>" }`, or `{ "bundle": "<name>" }` (a server on the
  `portal.url` gateway). `hooks` are the text ids of the hook gate above. `tools` are built-in tool names; the base
  turns `*` on and trims the rarely used ones. Names may end in `*`.
- **Definitions** take `describe`, `when`, `cost` (shown in `loadout list --brief`), `extends`, `add`, `trim`,
  `browser`, `memory` (`shared`, `off` or a folder), `env`, `rules.exclude` (CLAUDE.md globs) and `asks.from` (who may ask it through `fleet-msg ask`: `coordinator`, `*` or
  loadout names; default `coordinator`, meaning the asked agent's own coordinator). `spawn` and `zones` are still
  accepted and limit nothing since 0.41 (#440): loadouts save context, they are not a boundary.
- **`env`** carries selectors only: names ending in `TOKEN`, `KEY`, `SECRET`, `PASSWORD` and the like are refused.

```bash
loadout now [--harness claude|codex]                          # this session: its loadout and how chosen, role, coordinator, add-ons, what stacks on it, edits since launch (/fleet:loadout now)
loadout show [dev+browser] [--role worker] [--why] [--json]   # resolved loadout; --why names the layer per item, the always-on built-ins and user-layer skills not in this tree
loadout list --brief                                          # one line per loadout, for any agent
loadout doctor                                                # config errors, names that match nothing, each loadout's MCP servers, the Claude config dir in use
loadout inventory [--refresh]                                 # what this path can load (cached in .fleet/cache/)
loadout check [--ci]                                          # doctor as a gate: exit 1 on errors or names matching nothing
loadout compile [name] [--format json|shell|settings]         # the launch args, nothing written
loadout exec [name] [--role worker] [--coordinator c] -- claude --name <agent> …   # compile and start
loadout add <layer>                                           # restart this session in place on <current>+<layer>, conversation kept (Herdr; #441)
loadout restart                                               # the same restart on the same loadout (#445)
loadout account [<id>] [--no-restart]                         # Claude accounts, each group's choice, live sessions per account; <id>: choose it, move this repo's sessions (#450)
loadout measure [name…] [--real]                              # /context composition; --real one Haiku turn
loadout measure --report [name…]                              # before/after per loadout from the metrics log
loadout setup <shell|status|write|team|off> [--yes]               # the portable claude() rc line (/fleet:loadout)
loadout sync codex [loadout…] [--write]                       # print (with --write: write) $CODEX_HOME/fleet-<l>.config.toml
```

**Claude accounts (`loadout account`, #450).** A Herdr pane's shell keeps the `CLAUDE_CONFIG_DIR` it started with,
so a restart through it used to come back on the old account. Now `loadout exec` (every launch and restart) reads the
account **choice** at that moment: the accounts are the usage `accounts.json` (`~/.config/fleet/accounts.json`); each
`group` (none = `default`) has one choice in `~/.config/fleet/account-choice.json`. A launch whose shell points at
another account of that group starts on the chosen one and says so on stderr; an unknown config dir, another group, or
`FLEET_ACCOUNT=keep` is left alone; no choice for a group changes nothing.

- `loadout account` lists each group, its choice, and the live sessions on each account (`fleet-msg who` shows each
  session's account too).
- `loadout account <id>` sets the choice, then restarts every live Claude session of this repo (all its trees) that
  runs on another account of the group: in place, same loadout, role, task and coordinator, each when its pane is
  idle, the caller last. `--no-restart` only sets the choice. Sessions started before 0.43.0 have no recorded account
  and are listed for a manual `loadout restart`.
- **The conversation moves as a copy.** Claude Code continues a session that began on another account only in a copy
  (an interactive resume stops at "This session belongs to another account" until a person picks;
  `--allow-account-switch` works only with `--print`). So a cross-account `--resume <id>` gets `--fork-session`: the
  conversation continues under a new session id on the new account, the original stays on the old one. Copying the
  transcript file doesn't help (accounts may share one `projects` folder, and the check is on the conversation).
- **Sharing the choice with a shell switcher.** If a shell function already keeps one account name in a file, link it
  so both read and write the same choice:

```jsonc
// ~/.config/fleet/account-choice.json
{ "links": { "default": { "file": "~/.config/acme/claude-account", "names": { "personal": "main", "personal-2": "second" } } } }
```

**A check CI can run (`loadout check`).** `check` runs the doctor's checks and exits 1 on config errors and unknown
keys, names that match nothing (an unknown loadout, an mcp in no catalog, a `.mcp.json` name the file lacks, a skill
missing on this path, a plugin the default or a `roles` loadout gives but this path lacks (one only an optional
add-on names is a warning), an mcp no server matches), and a catalog entry that matches a `claude.ai <Name>`
connector in the inventory but lacks `"connector": true` (the launch would switch connectors off and drop it; `doctor`
reports that one too). With `--ci`, `CI` set, or no cached inventory, it runs the static checks only and prints a
`skipped:` line naming the inventory checks it left out. In a workflow:
`node plugins/fleet/scripts/loadout.mjs check --ci`.

**This session (`loadout now`, #383).** `exec` records the launch in the session's env: `FLEET_LOADOUT`, the layer
that chose it (`FLEET_LOADOUT_BY`), a fingerprint of what it resolved to (`FLEET_LOADOUT_SIG`) and the launch flags
(`FLEET_LOADOUT_ADD`/`_TRIM`); these names are reserved. `now` reads that record and resolves the same name again with
`show`'s resolver: it prints the loadout, how it was chosen, role, agent name, coordinator, add-ons, what it switches,
the loadouts that can stack on it (one line each) and the `loadout exec` command to start fresh with one added. A
session not started through the launcher gets "none" and the fix. Edits since launch get one line: the same name now
resolves differently (fingerprint), or the folder now picks another loadout. It can't see which tools or MCP servers
actually connected, and says so. Agents run it instead of reading the environment.

**Launch (Claude Code).** `exec` compiles to one `--settings` value plus `--chrome`/`--no-chrome` (and
`--mcp-config` for portal bundles) in front of your args, then starts the harness. Claude Code's switches are on by
default, so the compiler turns the loadout into an off-list against the inventory (one free `claude -p "/context"`
init event, cached per worktree and refreshed when Claude Code's version, the config dir or the plugin install records
change, #357; a failed probe is retried once, then `loadout exec` refuses the launch rather than start without plugin
servers, and the launcher starts claude without a loadout and says why): `enabledPlugins` for every
installed plugin it changes (below), `skillOverrides` for every skill not added, `permissions.deny` for trimmed built-in tools,
`allowedMcpServers` by URL or command (a plugin's own server comes with the plugin; `[]` = none; `${VAR}`,
`${VAR:-default}` and `${VAR-default}` expand as in the shell, and a server still holding an unset variable stays
blocked: `loadout doctor` names it and the variable, #360),
`disableClaudeAiConnectors` unless a catalog entry is a `connector`, and `env`: `FLEET_LOADOUT`,
`FLEET_LOADOUT_HOOKS`, `FLEET_ROLE`, `FLEET_AGENT_NAME`, `FLEET_COORDINATOR` and the layers' selectors. It never
emits `disableAllHooks`, `--bare`, `--safe-mode`, `--setting-sources`, `--strict-mcp-config` or a permission mode,
and `exec` refuses those flags (and `--settings`) from the caller. A skill that teaches a tool stays on while its
tool does (`workflow-authoring` with `Workflow`). Skills inside a plugin follow their plugin; `skillOverrides` can't
switch them. One can be turned off by name (`fleet:board=off` in a `trim`, or in `never`), for a repo with its own
board (#228): it compiles to `permissions.deny: ["Skill(fleet:board)"]` and `FLEET_SKILLS_OFF`, the session line
says to use the repo's own skill, and `board` exits 3 when `fleet:board` is off.

**Plugins by origin (#311).** Installed plugins (`installed_plugins.json`) and account-synced ones (`<name>@synced`,
pushed from claude.ai, with no install record, so known only from the inventory probe) are switched alike: the base
turns off every one no loadout lists, and a loadout adds one by name. Built-in plugins (`<name>@builtin`, shipped
inside Claude Code) are left alone: the docs don't confirm that `enabledPlugins` reaches them, so the measured base
includes them. `loadout doctor` and `loadout show --why` list them as `always on (built-in, …)`, from the cached
inventory; `/plugin` turns one off for every session.

A loadout never switches on a plugin this folder doesn't have (#313): a plugin installed only for other folders, or
not at all, stays off with a warning (`not installed for this folder; left off`). Per the docs, a `true` from
`--settings` makes Claude Code download a plugin it hasn't cached, and that copy can show up as a user-scope install.
A `true` there also makes Claude Code write a user-scope install record even where the folder has its own install, so
the launch passes `true` only for a plugin it must switch on: one the folder's settings (the account's
`settings.json`, then the tree's `.claude/settings.json` and `.claude/settings.local.json`) don't already enable.
`false` entries always go. `loadout compile --format settings` shows exactly what is passed; `show --why`, `doctor`
and `measure` still report the full resolved list.

**Codex.** Codex 0.177 layers `$CODEX_HOME/<name>.config.toml` on its user config with `--profile <name>`, so each
loadout compiles to one profile, `fleet-<loadout>.config.toml`: `[plugins."<id>"] enabled` for every plugin in
Codex's `config.toml` (switches either way), `[[skills.config]] name = "<skill>" enabled = false` for every listed
skill left off (unlike Claude Code this switches one plugin skill too, and every copy of a duplicated name; a
plugin's skills follow the plugin unless a layer names them), and `[mcp_servers.<name>] enabled` for configured
servers (a catalog entry matches a server by `codex: "<name>"`, its key, `mcpJson`, `match.name` or `match.serverUrl`;
a portal bundle becomes a `url` server). The inventory comes from `codex debug prompt-input` (free, no model call),
`codex mcp list --json` (names and transports only) and `config.toml`. `loadout sync codex [loadout…]` compiles
them from the base, user and repo layers and prints each file with its content; only `--write` writes, and the
person runs it. It names `fleet-*` files no loadout here owns and leaves them.
`exec -- codex` starts `codex --profile fleet-<main>` when the file holds exactly what sync would write now, plus
`-c` overrides for add-ons, tree and session patches (inline-table forms; the dotted `plugins."x@y".enabled` form is
silently ignored by Codex); otherwise it passes the whole loadout as `-c` and warns. Codex ignores a missing profile
without an error, so the launcher checks the file. `exec` refuses a caller `--profile` or a `-c` for `plugins`,
`skills`, `mcp_servers`, `hooks` or `features`. Built-in tools, browser and memory have no Codex switch here.
Profiles live in one machine-wide `CODEX_HOME`, so sync from the repo whose loadouts you use.

**Antigravity.** `agy --settings` (1.5.19) accepts 38 keys and refuses the rest as unknown; none switches plugins,
skills, MCP servers or hooks (those toggles are machine-wide: `agy plugin|mcp enable/disable`). `exec -- agy` sets
the env only and says "loadout <l>: not applied on agy (plugins, skills, MCP, tools); env only".

**Herdr.** `herdr-wt <name> --loadout <l>` binds the new tree (`.fleet/loadout.json`), starts its claude agent on
the compiled loadout and reports `loadout=<l>` as a pane token (source `fleet-loadout`): add `$loadout` to your
Herdr tab format to see it. A tree that is already bound starts on its binding without the flag. An unbound tree's
first Claude agent starts on the coordinator role (`loadout compile --role coordinator`, so a repo's
`roles.coordinator` applies; the tree is not bound, so the agents it starts are on `base`); a caller's
own `--settings`, `--mcp-config` or `--chrome` starts it plain instead.

`herdr-wt` installs no plugins: the account's one user-scope install serves every tree (`fleet-update`, [Update](#update-one-command-per-account)).
`--no-plugins` is still accepted and does nothing.

**Measure.** The number of record is the real first-turn input (input + cache write + cache read) of one one-word
turn on Haiku (about $0.003); `/context` totals don't move when skills change. Rows append to
`.fleet/metrics/loadouts.jsonl`; `measure` exits 1 when the bare base is over `budgets.base` in `base.json` (19k; the bare base measured 18.0k on Opus on 2026-12-13).

**Passive recorder.** The context hook's Stop path (`scripts/loadout-record.mjs`, #241) also appends a `passive` row
for the first turn of every real session and the first turn after every compaction (`turn`: `first` or `compact`),
keyed by `FLEET_LOADOUT` (`none` when unset), with the tool list from the transcript's `prompt_snapshot` (interactive
sessions load tools a headless probe misses) and, after a compaction, the summary size. No model call: it reads only
the transcript bytes added since the last Stop. It writes only in a tree that already has `.fleet/`;
`FLEET_LOADOUT_RECORD=0` turns it off. A first turn includes the opening prompt, so read it as an upper bound.
`measure --report` compares the last probe with the one before, and the median of the last (up to) five sessions
with the five before; it flags a rise over 5%, and a bare-base probe over `budgets.base` (passive rows vary with the opening prompt, so
they get the 5% check only), and exits 1 on any flag.

### Team repos (#395)

For a repo a team shares, **the repo is the only source of truth**: everything a teammate needs comes from pulling it.

- **In the repo:** `fleet.config.json` with `"team": true` and its `loadouts` (`always`, the catalog, task loadouts,
  roles), `.mcp.json`, skills in `.claude/skills` or `.agents/skills`, and the plugins in the committed
  `.claude/settings.json` (`enabledPlugins`, `extraKnownMarketplaces`).
- **Personal, never in the repo:** Claude accounts (`loadouts.accounts`), `extraSettings`, personal connectors and
  personal loadouts.
- **Each teammate, once per machine (two steps):** 1) start `claude` in the repo and accept the repo's marketplace and
  plugins; 2) type `/fleet:loadout setup` and say yes (it runs `loadout setup team`: the `claude()` launcher, fleet,
  guard and extras at user scope, the footer, and every plugin the repo enables at user scope, so every clone and
  worktree has them). Safe to rerun. Updates then arrive on their own (see Update).
- **The maintainer:** `loadout doctor` in a `"team": true` repo warns about user-layer items that name the repo's own MCP
  servers, skills or plugins: teammates never get them, so move them into the repo's `fleet.config.json`.

## Check

```
node --test test/*.test.mjs
```
