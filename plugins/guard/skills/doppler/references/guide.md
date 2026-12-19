# Doppler secrets (full guide)

Read on demand from the `doppler` skill.

> `${CLAUDE_PLUGIN_ROOT}` is the **guard** plugin root (three folders above this file); Claude Code expands it, other agents expand it by hand.

**Applies only when the repo has a `doppler.yaml`** (what `doppler setup` writes; the Doppler CLI reads it to know
which project and config this folder uses). No `doppler.yaml`: this skill doesn't apply; say so and stop.

## Read the repo's setup first

1. **`doppler.yaml`** at the root: `setup.project` and `setup.config` are this folder's default scope.
2. **`fleet.config.json` → `doppler`** (all keys optional):

   | Key | Meaning |
   | --- | --- |
   | `helper` | The secret helper command (wraps `doppler` so values are never printed). Default: this plugin's `secret` (`secret ls`, `check`, `run --`, `set NAME --from-clipboard`, `verify`). Prefer it to raw `doppler` |
   | `devConfigs` | Configs agents may use (default: `dev` and `dev_*`) |
   | `prodConfigs` | Configs agents never use (default: `prd`, `prod`, `production`, their `_*` branch configs, `dev-platform`) |
   | `loginCommand` | The command the person runs once per checkout to install read-only service tokens. Default: `secret login` (needs `project` or `projects`, and `workplace`) |
   | `project`, `devConfig`, `workplace` | The project and dev config `secret` and `secret login` default to; the workplace logins are checked against |
   | `projects` | A repo with one Doppler project per service (no repo-wide dev config): its dev project/config pairs, each with an optional `path`. Each gets its own read-only token; `secret` inside a `path` defaults to that pair, elsewhere pass `--project` |
   | `docs` | The repo's own secrets doc: read it for its projects, configs and CI setup |

3. **`docs`**, if set: the repo-specific rules there win over the defaults below.

If `doppler.yaml` points at a prod config (`config: prd`), a plain `doppler run` in this folder reads prod secrets.
Tell the person once, and pass a dev config explicitly (`--config dev`) until they fix the file.

## Never see a value

- **Never read, print, copy or paste a secret value.** No `doppler secrets get --plain`, `doppler secrets download`,
  `doppler secrets` (it prints a value table), `echo $TOKEN`, `env`, or reading a `.env` file. The guard only
  redacts values it recognises in tool output after the fact; it doesn't stop these, you do.
- Check a secret exists by name only: the helper's `ls` / `check` if it has them, else
  `doppler secrets --only-names`.
- Commands that need secrets run **under `doppler run`**, so the values go to that child process only:
  `doppler run -- <command>` (or `<helper> run -- <command>`). Never export a value into your own shell.
- Never put a secret in source, config files, `.env` files, Pulumi config, a commit, a handoff, or CI logs
  (`GITHUB_ENV`, `GITHUB_OUTPUT`). In CI, pass the Doppler token only in the `env:` of the step that runs
  `doppler run`.

## Dev, never prod

- Agents use **dev configs only** (`devConfigs`). Prod configs (`prodConfigs`) are the person's: never name one in a
  `doppler` or helper command, never set `DOPPLER_CONFIG` to one, never set `STAGE=prod`.
  Need something from prod? Ask the person. The one exception is a **write through this plugin's `secret`** (below):
  the person approves a temporary login in the browser.
- Dev holds dev-grade values only: nothing copied from prod, and no references to a prod config
  (`${project.prd.NAME}`).
- **`doppler.yaml` pointing at prod.** Agents never read prod. When the root `doppler.yaml` names a prod config,
  a plain `doppler run` reads prod. The fix
  is the repo's: point the root `doppler.yaml` at a dev config (`setup: { project: <p>, config: dev }`), so prod is
  always an explicit `--config prd` that the person runs (in Claude Code, `! <cmd>`); docs that show prod commands
  say so. Until it is changed, agents pass `--config <dev config>` on every Doppler or helper command and tell the
  person once (the session-start warning says the same).

## Logins: service tokens per checkout, never a user login

- **Never run `doppler login`** or `doppler setup` at the root: a user login can read prod, and the global login may
  belong to a different account.
- Each checkout or worktree gets **read-only service tokens** from the person, once: they run `loginCommand` (or make
  a service token in the dashboard) in their own terminal. This plugin's `secret login` also installs a **read/write**
  token per dev config at a scope inside the checkout's git dir; only `secret set|create|delete|import` use it.
- **Two accounts on one machine** (say, personal and work): Doppler logins are scoped per folder. Before any Doppler
  command, `doppler me` shows which workplace this folder talks to. Wrong workplace, or `Unauthorized`: stop and tell
  the person; don't log in yourself.

## Changing secrets

- **A token the person makes in a dashboard** (Cloudflare, Doppler, GitHub, …): you fill the form in the browser and
  stop before **Create**. The person clicks Create and copies the value; don't look at that page until they've moved
  on. Then save it from the clipboard without printing it: the helper's `set NAME --from-clipboard` if it has one.
  Without a helper, ask the person to paste it into the Doppler dashboard themselves. Never run `pbpaste` and never
  hand them a `pbpaste | doppler …` command.
- **Writes with this plugin's `secret`** (`set NAME --from-clipboard`, `create NAME --generate kek|token` (`--kid k2` names a kek, default `k1`),
  `delete NAME`, `create-project NAME [--configs dev,prd]`): run it yourself, don't hand it over.
  - A dev config writes with the checkout's read/write token. "No read/write token": the person runs `secret login`.
  - A prod/platform config (`--project P --config prd`) and `create-project` run a **temporary Doppler login**: the
    browser opens, the person approves it, the write happens, the login is revoked (also on error or Ctrl-C). Nothing
    stays on disk. Give the Bash call a long timeout (5–10 min): it waits for that approval.
  - The clipboard is read **before** the login starts, and the login runs with `--no-copy`: a `doppler login` used to
    put its auth code on the clipboard, and a flow that read the clipboard after logging in stored the code as the
    secret. `secret` refuses a value shaped like an auth code (lowercase words joined by `_`/`-`) or a Doppler token
    (`dp.*`); the person copies the secret again. A Doppler service token on purpose: add `--doppler-token`.
  - **More than one prod write: one `secret batch`, not one command each** (#479). Write the plan (names only,
    never a value), one op per line: `set NAME P/C`, `delete NAME P/C`, `copy NAME P/C P/C`, `move NAME P/C P/C`,
    `touch NAME P/C`. Show it with `secret batch PLAN --dry-run`, then run `secret batch PLAN` (or `-` on stdin):
    it prints the plan, the person approves ONE login, every read is checked before any write, the ops run in order,
    and the login is revoked at the end. Each `set` clears the clipboard, then asks (with a macOS notification) for
    that value and waits (`--wait`, default 300s); tell the person the order. `copy`/`move` are raw: a reference
    stays a reference. Use a Bash timeout of 10 min, or `run_in_background`.
  - `secret touch NAME --project P --config C`: NAME shows as "updated" in Doppler's webhook diff (a sync re-reads
    it) with its value unchanged: a throwaway value, then the raw original back, under one login. Never
    delete + set to re-trigger a sync: "removed" deletes the value downstream. A sync that runs between the two
    writes can briefly store the throwaway; check the downstream fingerprint after.
  - The login's auth code is also shown on its own `>>> Doppler login code:` line and in a macOS notification.
- **What's on the clipboard?** `secret clipboard`: its kind (a Doppler login code or token, a known credential
  shape, a reference, a URL, text), length and fingerprint. No login and no value.
- **Several values from a `.env` file** (a vendor's sample, an app's local env moving into Doppler):
  `secret import FILE --project P --config dev` (or `secret import - < FILE`). One write per name with the value on
  stdin, each read back and fingerprint-checked; it prints only NAME, length and fingerprint. Existing names are
  skipped (`--overwrite` replaces them); `--dry-run` shows what it would set. Dev configs only: prod is refused (use
  `set` per name). Don't `cat` the file first: the import is how you move it without seeing it.
- Never put a value on a command line (`doppler secrets set NAME value`, `NAME=value`): the command text lands in the
  transcript. Plain `doppler secrets set NAME --silent` takes the value on stdin, like the helper.
- **References:** a value like `${other_project.config.NAME}` is a reference, not a copy; it follows the source when
  that rotates. Before deleting, renaming or moving a secret, check whether anything references it (the dashboard
  shows referrers); a copy would go stale on the next rotation, so publish with a reference instead.
- **Never overwrite a key you didn't create** (signing keys, encryption keys): check the name is absent first, and
  treat a failed read as unknown, never as "absent".
