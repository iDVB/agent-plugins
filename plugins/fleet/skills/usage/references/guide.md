# usage: footer, setup, status, doctor, remove in full

Read on demand from the `usage` skill.

> `${CLAUDE_PLUGIN_ROOT}` is the **fleet** plugin root (three folders above this file); Claude Code expands it, other agents expand it by hand.

## What the footer shows

| Footer                | Meaning                                                                                |
| --------------------- | -------------------------------------------------------------------------------------- |
| `P 5h 27% · wk 14%`   | Account `P`: 27% of the 5-hour limit used, 14% of the weekly one                       |
| `W day 15M · wk 293M` | A seat with no 5-hour/weekly limit: tokens today and in the last 7 days                |
| `~27%`                | The reading is old (no session of that account has drawn a status line for 30 minutes) |
| `--`                  | No number for this account yet. It is never borrowed from another account              |
| `P? …`                | The account is signed in to a different organisation than at setup: run setup again    |

The account is the one **recorded** for the focused pane's session. A pane with no Claude session is guessed:
a rule in `accounts.json`, then the account last used in that folder, then the default.
`"footer": { "show": "all" }` shows every account at once instead (`P 27%·14%  W 3%·8%`).

**Loadout in the status line.** A session started with a loadout gets ` | lo:<layers>` on the end of the first
line of its Claude Code status line (`lo:coordinator`, `lo:base,comms`; `--add` extras follow the layers).
`"statusLine": { "loadout": false }` in `accounts.json` turns it off.

The last line ends with the fleet version this session loaded, in grey (`v0.43.5`); yellow with `↑<version>` when a
newer one is installed and the session needs `loadout restart` to load it. `"statusLine": { "version": false }` turns
it off.

**Sidebar (optional).** Inside Herdr every Claude pane also reports `$account` and `$usage` for its own
row. They show once a row under `[ui.sidebar.agents]` in Herdr's `config.toml` names them, for example
`rows = [["state_icon", "workspace", "tab"], ["agent", "$account", "$usage"]]`. That edit is the person's:
`apply` does not touch sidebar rows, and `doctor` prints the line when it is missing.

## setup

1. Run `node ${CLAUDE_PLUGIN_ROOT}/usage/setup.mjs detect --save`. It writes nothing but the plan
   (`~/.local/state/fleet/usage/setup-plan.json`).
2. Show the person the accounts table from its output and ask, in one message:
   - Are these your accounts, and are the labels right? (A label is the one or two letters shown in the footer.)
   - Which account is the default (for a pane where nothing else is known)?
   - Footer for the focused pane's account (the default), or all accounts at once?
   - If the output lists a command segment that is an older usage readout: replace it?
3. Put the answers in the plan file: `accounts[].id`, `accounts[].label`, `default`, `footer.show`
   (`focused` | `all`), `rules` (`[{ "match": "~/work/**", "account": "work" }]`, first match wins; `*` and
   `?` stay inside one folder name, `**` crosses them), `herdr.replace` (a piece of text that picks out the
   one segment to switch off; it is kept as a comment). Leave `configDir`, `type` and `org` alone. To leave
   an account out, delete its entry.
4. Run `detect` again (no `--save`: it would not overwrite your edits, but there is no need) and show the
   person the part from "What apply would write": every file, as a diff.
5. Give them **one command**, with the absolute path, in a code block:

   ```
   node <absolute plugin root>/usage/setup.mjs apply --yes
   ```

   In Claude Code they can type it after `!` in the prompt. Without `--yes` it asks first (in a terminal).

6. When they say it ran, run `doctor` and show the result. Numbers for an account appear after its next
   session draws a status line; until then it shows `--`.

What `apply` does, so you can answer questions: copies the scripts to `~/.local/share/fleet/usage/`; writes
`~/.config/fleet/accounts.json`; points each account's `statusLine.command` at the collector (the command
that was there is kept and still run, its output unchanged); adds one line marked `# fleet-usage` to a
multi-line `tab_bar_right` in Herdr's `config.toml` (any other shape: it prints the line to paste) and
reloads Herdr. Every file it changes is copied to `<file>.bak-fleet-<time>` first. Running it again is safe.

Later changes: labels, default, rules and `footer` can be edited in `accounts.json` by the person and take
effect at once. A new account (a new config dir) needs setup again; the session-start hook says so when it
sees one.

## status

Run `node ${CLAUDE_PLUGIN_ROOT}/usage/setup.mjs status` and show the output: the footer line right now, which
account it chose and how (`session`, `pane`, `rule`, `folder`, `default`), and one line per account.

## doctor

Run `node ${CLAUDE_PLUGIN_ROOT}/usage/setup.mjs doctor` (exit code 1 when something failed) and show the
`FAIL` and `note` lines with what to do:

| It says                                              | Do                                                                                                       |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| not set up                                           | `/usage setup`                                                                                           |
| status line does not run the collector               | Something rewrote that account's `statusLine`. Setup again (`apply` wraps it again)                      |
| no footer segment in the Herdr config                | The person adds the printed line to `tab_bar_right`, or runs `apply` again                               |
| managed settings set the status line                 | An organisation pins it; the collector can't run there. Token counts still work                          |
| signed in to a different organisation                | Setup again, so the numbers are not shown under the old name                                             |
| looks like a Claude config dir, not in accounts.json | Setup again to add it, or ignore it                                                                      |
| sessions … are not counted                           | Two accounts share one `projects` folder; only sessions the collector saw are attributed. Nothing to fix |

## remove

Give the person:

```
node <absolute plugin root>/usage/setup.mjs remove --yes
```

It restores each status line (only where it is still the collector), takes the footer line out of the Herdr
config, switches a replaced segment back on, and deletes the runtime and state. `accounts.json` stays unless
they add `--purge`.
