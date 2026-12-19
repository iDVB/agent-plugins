# guard

A helper for coding agents in Claude Code and Codex, not a security boundary (#440): it asks the person before a
merge into `main` and before deleting a GitHub repo or changing its visibility, and keeps secret values out of what
the model reads. It never denies anything. Works on its own or with [`fleet`](../fleet/README.md).

Real protection lives outside the agent: no prod credentials where agents run (`cred-audit`, `secret login`), a
GitHub App without admin rights (`agent-gh`), branch rulesets, CI-only prod deploys, and Claude Code's deny rules,
sandbox and auto mode.

## Install

```
/plugin marketplace add iDVB/agent-plugins
/plugin install guard@idvb
```

Register it once. If the same hooks also load from a project's Claude settings or from another plugin,
every call runs them twice.

**Codex** loads the same scripts through its own plugin system: the root `plugin.json` points it at
`hooks/codex.json`, which runs them with `--harness codex`. Then trust the plugin's hooks with `/hooks` in Codex:

```bash
codex plugin marketplace add iDVB/agent-plugins
codex plugin add guard@idvb
```

**Antigravity** (`agy`) reads the root `plugin.json` and the root `hooks.json` (its named-hook format), which run
`scripts/antigravity-hook.mjs`: it maps a shell or MCP call to the Claude shape and asks `pretooluse.mjs`.

## What it does

| Hook | What |
| --- | --- |
| Ask (PreToolUse) | Merging a PR whose base is `main`: `gh pr merge` (also via `agent-gh`, `secret run --`, `doppler run --`), `gh api -X PUT …/pulls/N/merge`, the GraphQL `mergePullRequest` / `enablePullRequestAutoMerge` mutation, a GitHub MCP server's `merge_pull_request`. The base is read from the PR (`gh pr view`); another base passes silently, a base it can't read asks. And `gh repo delete`, `gh repo edit --visibility`. Nothing else: quoted text, commit messages and comments never count |
| Redact (PostToolUse) | Credential-shaped values in tool output (Bash, Read, Grep, Glob, WebFetch, MCP) are replaced before the model reads them (any-case credential headers such as `cf-access-client-secret` included). `secret run` also scrubs, by exact match, every value it injected from the command's stdout and stderr (#464). Never blocks |
| Doppler hint (SessionStart) | In a repo with a `doppler.yaml`: a short reminder and the `doppler` skill (with a warning if the file points at a prod config) |

It never answers `deny` or `allow`, and its own errors pass: it fails open.

## Harness support

| Piece | Claude Code | Codex | Antigravity | Notes |
| --- | --- | --- | --- | --- |
| Ask before a main merge, repo delete or visibility change | yes/no prompt (`permissionDecision: "ask"`, also in auto mode) | blocked with the details for the person to run (Codex has no yes/no hook answer) | yes/no prompt (`force_ask`) | Codex: shell tools (`Bash`, `exec_command` with `cmd` as a string or argv, `shell`, …) and `mcp__*github*`. Antigravity: `run_command`, `mcp_*github*` |
| Redact tool output | `updatedToolOutput` (the result's shape kept) | block with the redacted text | no | Codex can't replace a result, so the hook withholds it and its reason is the result with values replaced. Antigravity's PostToolUse can neither change nor block a result |
| Doppler reminder and skill | yes | yes | yes | |
| Tools (`secret`, `agent-gh`, `cred-audit`) | yes | on PATH if you add `bin/` | on PATH if you add `bin/` | Plain CLIs |

Needs `node`.

## Tools

| Command | What | Who |
| --- | --- | --- |
| `secret ls \| check \| fingerprint \| diff \| run \| verify \| set --from-clipboard \| create \| import \| export` | Doppler secrets without ever printing a value: names, SET/MISSING/UNKNOWN, fingerprints, `run -- cmd` with the values injected, `verify --as cloudflare\|github\|slack\|pulumi\|aws\|r2` (proves a token works; `r2` lists one object in a bucket), `set NAME --from-clipboard [--keep-clipboard]` (value stays out of argv and the transcript), `create NAME --generate kek\|token` (refuses to overwrite; `--kid k2` names a generated kek, default `k1`), `delete NAME`, `import FILE|-` (a `.env` file or stdin → a dev config, one set per name, read back and fingerprint-checked; existing names skipped unless `--overwrite`; `--dry-run`; prod refused), `create-project NAME [--configs dev,prd]`, `export` (repo-configured `doppler.export`). Defaults to `doppler.project` / `doppler.devConfig`. **Writes**: a dev config uses this checkout's read/write token from `secret login`; a prod or platform config, and a new project, run a temporary Doppler login the person approves in the browser (private `DOPPLER_CONFIG_DIR`, `--no-copy`, revoked on exit, error and signals; nothing persists). Several prod writes go in one `secret batch PLAN` (set/delete/copy/move/touch, one per line, names only): the plan is printed, the person approves ONE login, reads are checked before any write, and the login is revoked at the end; `secret touch NAME` makes NAME show as updated in Doppler's webhook diff without changing it; the login code also appears on its own line and in a macOS notification (#479). `secret clipboard` says what kind of value is on the clipboard, with no login. The clipboard is read before any login, and a value that looks like a `doppler login` auth code or a Doppler token is refused (`--doppler-token` allows a service token). Reads of prod and platform configs are refused outside CI | agents and the person |
| `secret login` | Gives this checkout read-only Doppler **service tokens** for `doppler.project`/`doppler.devConfig` (and, with `doppler.appTokens`, one per app dev config), or, in a repo with a Doppler project per service, one per `doppler.projects` pair (at its `path` folder, else a read scope in the git dir that `secret` passes as `--scope`), plus a **read/write** token per one of those dev configs at a write scope inside the checkout's git dir (only `secret set\|create\|delete\|import` use it; plain `doppler` here stays read-only; `--no-write-tokens` skips them), minted with one temporary browser login (`--no-copy`) that is revoked before it exits. `--paste [P/C]` installs a token made in the dashboard; `--status` shows what the folder can read (exit 0 only with no user login and no prod access) | the person, in their own terminal (`--status`: anyone) |
| `agent-gh <gh args>`, `agent-gh git …` | Runs `gh`/`git` as the repo's agent GitHub App (`github.agentApp`): a 1-hour installation token in memory, an empty `GH_CONFIG_DIR`, the person's git credential helpers cleared, token never in argv; refuses in GitHub Actions. `agent-gh status` shows the App, installation and permissions (no token); `agent-gh setup` (person) installs the read-only Doppler token for the App's key. Not set up, or the key can't be read: exit 3 "not set up yet" — it never falls back to the person's login. Agents then use plain `gh`/`git` | agents |
| `cred-audit [--json]` | Which credential identities are on this machine (Doppler scopes, Pulumi, wrangler, cloudflared, gh, keychain, git helpers, ssh, AWS/R2, env) and which reach prod or admin. Names and accounts only. Exit 2 when something can | anyone |


## Configure

The tools read `fleet.config.json` at the repo root (else `~/.config/fleet/config.json`): `doppler` (what `secret`
and `secret login` default to), `github.agentApp` (`agent-gh`), and `prod` / `dev` (what `cred-audit` counts as prod).
The fleet and extras plugins read the same file.

```json
{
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
  "prod": { "cloudflareAccountIds": [], "pulumiOrgs": [], "pulumiBackends": [] }
}
```

| Key | Meaning |
| --- | --- |
| `doppler` | `workplace` (the logins are checked against it), `project` + `devConfig` (what `secret` and `secret login` default to), `forbiddenConfigs` (besides `prd`/`prod*`/`dev-platform*`), `tokenLabel` (service-token name prefix), `projects` (optional, for a repo with one Doppler project per service: `"api/dev"`, a bare `"api"`, or `{ "project", "config", "path" }`; each pair gets its own read-only token), `appTokens` (optional: deploy spec files whose dev configs get a token each), `export` (`secret export`: the sync project and vendors). For the `doppler` skill: `helper`, `loginCommand`, `docs`, `devConfigs` / `prodConfigs` |
| `github.agentApp` | The GitHub App `agent-gh` acts as: `name`, `appId` (or `secrets.appId`), `doppler` project/config holding `secrets.privateKey` (and optional `installationId`), `scopeDir` (laptop-only Doppler scope for its read-only token), `permissions` (optional narrowing) |
| `prod`, `dev` | Cloudflare account ids and Pulumi backends/orgs `cred-audit` counts as prod or dev (plus the repo's `platform.config.json`) |

Keys from older releases (`packs`, `guard`, `zones`) are ignored.

## Check

```
node --test test/*.test.mjs
```
