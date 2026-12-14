# guard

Guard rails for coding agents in Claude Code and Codex: secrets stay out of the transcript, merges and workflow
runs need a yes from the human, and settings, credential stores and the clipboard are off limits.
Works on its own or with [`fleet`](../fleet/README.md).

## Install

```
/plugin marketplace add iDVB/agent-plugins
/plugin install guard@idvb
```

Register it once. If the same hooks also load from a project's Claude settings or from another plugin,
every call runs them twice.

**Codex** loads the same guard scripts through its own plugin system: the root `plugin.json` points it
at `hooks/codex.json`, which runs them with `--harness codex`. Set up once, then trust the plugin's
hooks with `/hooks` in Codex:

```bash
codex plugin marketplace add iDVB/agent-plugins
codex plugin add guard@idvb
```

**Antigravity** (`agy`, Gemini CLI's successor) reads the same root `plugin.json` and hooks only from the
root `hooks.json` (its named-hook format). Those run `scripts/antigravity-hook.mjs`, which maps Antigravity's
tool calls to the Claude shape, runs the same `pretooluse.mjs` and maps the answer back:

```bash
agy plugin install <path to plugins/guard>
agy plugin validate <path to plugins/guard>   # the hooks/hooks.json warning is expected: that file is Claude's
```

## Harness support

| Piece | Claude Code | Codex | Antigravity | Notes |
| --- | --- | --- | --- | --- |
| Self-test at session start | `hooks/hooks.json` | `hooks/codex.json` | `hooks.json` | Same script; Codex with `--harness codex`, Antigravity through the adapter (a system message only if it fails) |
| Secret guard: block value-printing commands, filter output | yes | deny + filtered form | yes | Claude Code and Antigravity rewrite the shell command to run through the filter (`updatedInput`; `overwrite.CommandLine`). Codex can't rewrite a shell call (0.177 runs it as `exec_command`, and a rewrite there makes the hook fail and the command run unfiltered), so the guard denies it and hands the agent the filtered command; sent back verbatim it runs (#264) |
| Secret guard: redact tool output | `updatedOutput` | block with the redacted text | no | Codex can't replace a result, so the hook blocks it and its reason is the result with values replaced (shell and MCP results; Codex reads files through the shell). Antigravity's PostToolUse can neither change nor block a result; the shell rewrite above still filters commands that can print a secret |
| Agent guard: deny settings, prod, credential stores, clipboard | yes | yes | yes | Codex: shell (`Bash`, `exec_command` with `cmd` as a string or argv, `shell`; a call whose command it can't read is denied), text typed into a running process (`write_stdin`), `apply_patch`, MCP. Antigravity: `run_command`, file tools (`write_to_file`, `replace_file_content`, `view_file`, `grep_search`, `list_dir`, …), `mcp_*` |
| Agent guard: merges, approvals, workflow runs, Doppler writes | yes/no prompt | denied; the person runs it | yes/no prompt (`force_ask`) | Codex has no `ask`, so the agent shows the person the details and they run the command. Antigravity asks every time, ignoring "Always Allow" |
| File writes (settings and loadout files, git config, credentials in text) | Write/Edit | `apply_patch` | `write_to_file`, `replace_file_content` | Codex: every file the patch adds, updates or moves to |
| Asked writes to the repo config and tree loadout (`guard.askConfigWrites`, #324) | yes/no prompt (Write, Edit, MultiEdit, Bash) | denied as before | yes/no prompt (`force_ask`) for `run_command` and `write_to_file`; `replace_file_content` denied | Opt-in, read from the repo's `fleet.config.json` on disk. The prompt lists top-level keys added, removed and changed (key paths, no values) and a loud line for any change under `guard`, `prod`, `dev`, `zones`, `repo`, `github`, `board`, `screenshots` or `loadouts`, or to any key named like a command (`…command`, `…resolver`, `…render`, `…hook`, `…script`), and a louder one for the switch itself. Codex has no `ask` and `apply_patch` carries only added lines, so it stays a deny. Antigravity's replace tools reach the guard without the text they replace, so the new file can't be computed For a copy or move, the summary is read from the source file when the prompt is shown; if that file changes before the command runs, the new content is what lands, so prefer Edit/Write when the change is security-relevant. |
| Spawn list: agent launches from a loadout session (`FLEET_SPAWN`) | `claude` | `codex` | `agy` | Every harness: `loadout exec`, `herdr-wt --loadout` and `herdr agent start` are checked against the spawn list, and a bare launch (`agy`, `gemini`, `herdr agent start --kind agy`) is refused; `agy mcp`/`plugin`, `-h` and `--version` pass (#274) |
| No objection | no output | no output | `ask` | Antigravity reads `{}` as a deny and has no "no opinion", so the guard answers `ask` (its normal approval flow) and never `allow` |
| Cloudflare MCP guard | yes | yes | yes | Same script, deny only; on Antigravity the adapter runs it for `mcp_*cloudflare*` tools and takes a known tool name off the end of `mcp_<server>_<tool>` (#196) |
| Browser guard | yes | not yet | not yet | Only Claude's browser tools are covered |
| Plugin and MCP CLIs (#259) | `claude mcp`, `claude plugin` | `codex mcp`, `codex plugin` | `agy mcp`, `agy plugin` | Reads pass; agents may install, update and uninstall only `plugin@marketplace` from `guard.pluginMarketplaces` and refresh those marketplaces. Antigravity: install only (`agy plugin uninstall` names carry no marketplace, so it is denied), and installs from a folder are denied |
| Doppler reminder and skill | yes | yes | yes | |
| Zones and loadout MCP servers (#258) | file tools, Bash, `mcp__*` | `apply_patch`, shell tools, `mcp__*` | file and shell tools, `mcp__*` | A path in, or a recursive read or file search over a parent of, a zone the session doesn't hold (`FLEET_ZONES`) is denied, and so is the zone's MCP servers. A session on a loadout whose launcher sent `FLEET_MCP` may call only those servers; Codex and Antigravity launches send none (no inventory), so there only zones apply |
| Live check | n/a | `scripts/codex-live-check.mjs` (last pass: guard 0.10.0, Codex 0.177.4, 2026-12-14) | headless `agy -p` canary: value redacted (2026-12-14) | Real headless `codex exec` runs against a throwaway repo with a fake credential: reports each hook event, failed hooks and any leak. `--bypass-hook-trust` tells "Codex hasn't trusted the updated hooks" apart from a guard failure |
| Tools (`secret`, `agent-gh`, `cred-audit`) | yes | on PATH if you add `bin/` | on PATH if you add `bin/` | Plain CLIs |

## What's in it

| Part | What |
| --- | --- |
| Secret guard | Self-test at session start, blocks commands that print secret values, redacts tool output ([details](secret-guard/README.md)) |
| Agent guard | Asks before a merge, an approval, a workflow dispatch or a Doppler write (`secret set\|create\|delete\|import\|create-project`, `doppler secrets set\|delete\|upload` with the value on stdin); refuses values on a command line, repo settings, credential stores and the clipboard; refuses writes to settings and loadout files (`.claude/settings*.json`, `fleet.config.json`, `~/.config/fleet/config.json` and `loadouts/**`, `.fleet/loadout.json`, `$CODEX_HOME/fleet-*.config.toml`) by destination (where it really lands, through any symlinked folder or a link at the file, #322; making a link or hard link to one of these files, a folder that holds one, or a credential store is refused too, with `ln`, `link`, `cp -s|-l` or a link call in inline code, #328), but with `guard.askConfigWrites: true` in the repo's `fleet.config.json` asks before a write to that file or `.fleet/loadout.json` at the repo root it can summarise (Write/Edit, `cp`/`mv`/`install` of one file, a quoted heredoc via `cat >` or `tee`; key paths only, never values) (moving one away with `mv`, `git mv` or `rsync --remove-source-files` counts; its name in text written elsewhere or in inline code that only reads does not), and agent-issued `claude`/`codex` launches with config flags (`--settings`, `--bare`, `--safe-mode`, `--setting-sources`, `codex -c`, …), another config folder (`CLAUDE_CONFIG_DIR`/`CODEX_HOME`; with a readable folder, `claude plugin|plugins …`, `claude mcp list|get` and `codex plugin …` as the first argument start no session and go to the plugin rule below, #345) or an inline `FLEET_LOADOUT`/`FLEET_ZONES`/`FLEET_SPAWN` (`loadout-env`; start agents with `loadout exec`; judged by what the command does, #353: set for a command, exported (`export`, `typeset -x`, `declare -x`, `env NAME=…`), set by `read`/`printf -v`, in inline code's environment or an env file the code holds as a path or the command names, in a launcher's arguments (`--settings` env, `herdr agent start --env`), or inside text that runs (`sh -c`, a heredoc fed to a shell, `eval`, `herdr pane run`); a name the guard can't read (`export "FLEET_$(…)=…"`, `env $(cat vars) …`) is refused too; not the name in heredoc text written to a file, a string a script writes, a sed/grep/jq pattern, quoted data, a commit message, `--body` text or a comment); a session on a loadout may start only the loadouts in its `spawn` list (`FLEET_SPAWN`, via `loadout exec`, `herdr-wt --loadout`, `$(loadout compile …)`) and no bare `claude`/`codex`/`agy` session (launch text in a heredoc, quoted data or a script's strings that only go to a file is not a launch; a heredoc fed to a shell is), and one with no `FLEET_SPAWN` at all (an older launcher) may start none until it is restarted through `loadout exec`; refuses zone folders and servers a session doesn't hold (`zones`, `FLEET_ZONES`) and, on a loadout, MCP servers outside `FLEET_MCP`; refuses agent changes to what later sessions load (`claude|codex|agy mcp add/remove/…`, `plugin enable/disable/init`, `plugin marketplace add/remove`), but for installing, updating and uninstalling a plugin from a marketplace in `guard.pluginMarketplaces` (local or user scope) and refreshing those marketplaces; removing the guard plugin itself passes only when the same command reinstalls it |
| Browser guard | Keeps browser tools off gate-settings pages and secret-value pages |
| Vendor packs | Prod rules for Doppler, Cloudflare, Pulumi and AWS; off until configured (Doppler also turns on by itself when the repo has a `doppler.yaml`) |
| Prod stage (`stage-prod`) | With any vendor pack on, `--stage prod` / `STAGE=prod` (any spelling of prod or `main`) is denied on every program. The one exception is `--stage` on the fleet plugin's `board` CLI (`board` or `…/fleet/bin/board`) with a card subcommand (`land`, `verdict`, `comment`, `move`, `read`, `list`), where it only labels the card; it needs every word readable but the values of `--sha`, `--url`, `--body` and `--body-file`, the subcommand first, and no deploy word elsewhere on the line. `STAGE=prod board …` stays denied |
| Cloudflare MCP guard | With the `cloudflare` pack: Cloudflare MCP tools only on the dev account (`dev.cloudflareAccountIds`), never prod ids, never Worker source |
| Doppler | In a repo with a `doppler.yaml`: the `doppler` skill and a short reminder at session start (with a warning if the file points at a prod config). The pack has no opt-out and no prod allowance: point the root `doppler.yaml` at a dev config so prod is always an explicit `--config` the person runs (doppler skill guide, "Dev, never prod") |
| Tools (`bin/`, on PATH) | `secret`, `secret login`, `agent-gh`, `cred-audit` (below) |

Needs `node`.

## Tools

| Command | What | Who |
| --- | --- | --- |
| `secret ls \| check \| fingerprint \| diff \| run \| verify \| set --from-clipboard \| create \| import \| export` | Doppler secrets without ever printing a value: names, SET/MISSING/UNKNOWN, fingerprints, `run -- cmd` with the values injected, `verify --as cloudflare\|github\|slack\|pulumi\|aws\|r2` (proves a token works; `r2` lists one object in a bucket), `set NAME --from-clipboard [--keep-clipboard]` (value stays out of argv and the transcript), `create NAME --generate` (refuses to overwrite), `delete NAME`, `import FILE|-` (a `.env` file or stdin → a dev config, one set per name, read back and fingerprint-checked; existing names skipped unless `--overwrite`; `--dry-run`; prod refused), `create-project NAME [--configs dev,prd]`, `export` (repo-configured `doppler.export`). Defaults to `doppler.project` / `doppler.devConfig`. **Writes**: a dev config uses this checkout's read/write token from `secret login`; a prod or platform config, and a new project, run a temporary Doppler login the person approves in the browser (private `DOPPLER_CONFIG_DIR`, `--no-copy`, revoked on exit, error and signals; nothing persists). The clipboard is read before any login, and a value that looks like a `doppler login` auth code or a Doppler token is refused (`--doppler-token` allows a service token). Reads of prod and platform configs are refused outside CI | agents (each write after the guard's yes/no) and the person |
| `secret login` | Gives this checkout read-only Doppler **service tokens** for `doppler.project`/`doppler.devConfig` (and, with `doppler.appTokens`, one per app dev config), or, in a repo with a Doppler project per service, one per `doppler.projects` pair (at its `path` folder, else a read scope in the git dir that `secret` passes as `--scope`), plus a **read/write** token per one of those dev configs at a write scope inside the checkout's git dir (only `secret set\|create\|delete\|import` use it; plain `doppler` here stays read-only; `--no-write-tokens` skips them), minted with one temporary browser login (`--no-copy`) that is revoked before it exits. `--paste [P/C]` installs a token made in the dashboard; `--status` shows what the folder can read (exit 0 only with no user login and no prod access) | the person, in their own terminal (`--status`: anyone) |
| `agent-gh <gh args>`, `agent-gh git …` | Runs `gh`/`git` as the repo's agent GitHub App (`github.agentApp`): a 1-hour installation token in memory, an empty `GH_CONFIG_DIR`, the person's git credential helpers cleared, token never in argv; refuses in GitHub Actions. `agent-gh status` shows the App, installation and permissions (no token); `agent-gh setup` (person) installs the read-only Doppler token for the App's key. Not set up, or the key can't be read: exit 3 "not set up yet" — it never falls back to the person's login. Agents then use plain `gh`/`git`, which the agent guard still covers | agents |
| `cred-audit [--json]` | Which credential identities are on this machine (Doppler scopes, Pulumi, wrangler, cloudflared, gh, keychain, git helpers, ssh, AWS/R2, env) and which reach prod or admin. Names and accounts only. Exit 2 when something can | anyone |

The agent guard knows these names by default (`secret`, `agent-gh`, `cred-audit`); `secretCommands`,
`githubWrappers` and `credAuditCommands` add others.

## Configure

Commit `fleet.config.json` at the repo root, or write `~/.config/fleet/config.json` for every repo
without one. With neither, only the generic guards run. Agents can't write either file. A file that
can't be parsed turns every pack on. The fleet and extras plugins read the same file.

```json
{
  "ownerName": "Alex",
  "repo": "owner/name",
  "board": { "name": "Work", "owner": "owner", "number": 1 },
  "labelRule": "One label per affected package.",
  "branchPrefix": "feat-",
  "packs": ["doppler", "cloudflare", "pulumi", "aws"],
  "planDocs": { "search": "docs/search-plan.md" },
  "doppler": {
    "helper": "secret",
    "loginCommand": "secret login",
    "docs": "",
    "workplace": "",
    "project": "",
    "devConfig": "dev",
    "forbiddenConfigs": [],
    "tokenLabel": "local",
    "projects": [],
    "appTokens": { "specFiles": [], "skipSpecsUsing": "", "envKeys": ["env"] },
    "export": { "project": "", "vendors": [] },
    "devConfigs": [],
    "prodConfigs": []
  },
  "github": {
    "agentApp": {
      "name": "my-agent",
      "appId": "",
      "doppler": { "project": "", "config": "" },
      "secrets": { "privateKey": "", "appId": "", "installationId": "" },
      "scopeDir": "~/.config/agent-gh/my-agent",
      "permissions": {},
      "docs": ""
    }
  },
  "dev": { "cloudflareAccountIds": [], "pulumiBackends": [] },
  "prod": {
    "cloudflareAccountIds": [],
    "pulumiOrgs": [],
    "pulumiBackends": [],
    "awsProfiles": [],
    "awsAccountIds": []
  },
  "guard": {
    "secretCommands": [],
    "githubWrappers": [],
    "credAuditCommands": [],
    "agentOnlyDopplerProjects": [],
    "credentialDirs": [],
    "tmpCredentialDirPrefixes": [],
    "ciOnlyEnv": [],
    "protectedBranches": [],
    "gateApplyScripts": [],
    "pulumiBackendRequired": false,
    "repoModeEnv": [],
    "browserGuardEnv": [],
    "allowSubagentsEnv": [],
    "pluginMarketplaces": []
  },
  "zones": { "mail": { "paths": ["~/Mail/**"], "mcp": ["mail-server", "claude_ai_Gmail"] } }
}
```

| Key | Meaning |
| --- | --- |
| `packs` | Vendor packs to turn on (prod rules per vendor) |
| `prod` | What counts as prod per vendor: account ids, orgs, backends, profiles |
| `doppler` | `workplace` (the logins are checked against it), `project` + `devConfig` (what `secret` and `secret login` default to), `forbiddenConfigs` (besides `prd`/`prod*`/`dev-platform*`), `tokenLabel` (service-token name prefix), `projects` (optional, for a repo with one Doppler project per service and no repo-wide dev config: `"api/dev"`, a bare `"api"` for api/`devConfig`, or `{ "project", "config", "path" }`; each pair gets its own read-only token, at `path` when set so plain `doppler run` there reads it, and `secret` run inside `path` defaults to that pair; prod and platform configs are refused), `appTokens` (optional: deploy spec files whose dev configs get a token each, from a `sources` array or an env map under `envKeys`, default `["env"]`, of `{ project, config \| configByStage \| configByLane }` objects keyed by env var or by stage; stored in `project`/`devConfig`, or without `project` installed in the checkout like a `projects` pair), `export` (`secret export`: the sync project and vendors). For the `doppler` skill: `helper`, `loginCommand`, `docs` (the repo's own secrets doc), `devConfigs` / `prodConfigs` |
| `github.agentApp` | The GitHub App `agent-gh` acts as: `name`, `appId` (or `secrets.appId`), `doppler` project/config holding `secrets.privateKey` (and optional `installationId`), `scopeDir` (laptop-only Doppler scope for its read-only token; a credential store to agents), `permissions` (optional narrowing). Its Doppler project becomes agent-only |
| `dev` | The dev lane: `cloudflareAccountIds` (the only account the Cloudflare MCP may use), `pulumiBackends` |
| `secretCommands` | More secret helpers besides `secret`: their prod configs are refused and denials suggest the first |
| `githubWrappers` | Commands that run `gh`/`git` as another identity; checked like `gh` |
| `protectedBranches` | Besides `main`/`master`; `*` matches (`prod-*`) |
| `gateApplyScripts` | Scripts whose `--apply` changes the merge gate |
| `pulumiBackendRequired` | Every Pulumi command must name a self-managed state backend |
| `repoModeEnv` | Aliases of `FLEET_REPO_MODE=autosync` (a sync job owns main: no worktrees) |
| `browserGuardEnv`, `allowSubagentsEnv` | Aliases of `FLEET_BROWSER_GUARD` and (fleet) `FLEET_ALLOW_SUBAGENTS` |
| `pluginMarketplaces` | Marketplaces whose plugins agents may install, update and uninstall (`plugin@marketplace`, local or user scope), and refresh by name. Empty: none. The one list that grants rather than protects |
| `planDocs` | Project name → plan doc, for `idea` (extras) |
| `zones` | Top level, read from the repo config **and** the user config (unioned by name). `<name>: { paths, mcp }`: folders (`~/`, relative to the file, `*` per segment, a trailing `/**` optional) and MCP server names (as in tool names, `mcp__<server>__…`) only a session holding the zone may use. A session holds the zones in its `FLEET_ZONES` (set by `loadout exec`); none set holds none, so a hand-started session is refused them too |

A plugin that vendors the guard can pin a floor of rules in `secret-guard/defaults.json`; config only
ever adds to it.

Environment: `FLEET_BROWSER_GUARD=off` (set by the person when starting a session). The agent guard refuses an agent that sets it, `FLEET_ALLOW_SUBAGENTS` or an alias of either, including in a child agent's command or `--settings`. Inline code that writes a file counts an env file the way `loadout-env` does (#353, #359), for these switches and the repo mode (`repo-mode` id) alike: only one the command names outside the code or the code holds as a whole string token, so a `jq '.env.<NAME>'` read inside a string an edit script writes is text; code the guard can't split into literals (an f-string, a template `${…}`, ruby, perl) keeps the strict reading, a mention anywhere. A quoted heredoc (`cat >`/`>>`, `tee [-a]`) into a `.md` file under `plugins/` or a `docs/` folder may name one next to an agent command when the file ends up with no more assignments of it than before; python, `sed` and `perl` edits of such a file stay refused, because what they add can't be read off the command. The file tools (Write, Edit, MultiEdit, NotebookEdit, Codex `apply_patch`, Antigravity's write and replace tools) refuse a write that adds an assignment of one (`NAME=`, `NAME:`, `"NAME": …`) to any file, Markdown included, judged on the whole file before and after (#321): keeping, moving or removing one passes, and so does naming it without `=` or `:` after it. Tests build the name from parts (`['FLEET', 'ALLOW', 'SUBAGENTS'].join('_')`). Antigravity's replace tools send no old text, so there any assignment in the new text counts.

## Check

```
node --test test/*.test.mjs
node scripts/codex-live-check.mjs            # Codex, live: after installing or updating guard for Codex (calls the model)
node scripts/codex-live-check.mjs --bypass-hook-trust   # same, with Codex's hook trust bypassed for this run
```

Codex runs a plugin's hooks only once their current content is trusted (`hooks.state` in its config), so after an
update the hooks may not guard anything until trusted again. If the live check fails without `--bypass-hook-trust` and
passes with it, re-trust the hooks in Codex; if it fails both ways, it is a guard bug.
