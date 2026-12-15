# How the loadout launcher works

`L` is `node <fleet>/scripts/loadout.mjs`, as in `SKILL.md`. `write` copies `bin/fleet-claude.mjs` to `~/.local/share/fleet/` (a path no plugin update moves) and
adds a `claude()` function that runs it. At each call it finds fleet (the checkout when run inside one, else the
newest `fleet@…` installed for this folder; a user-scope one only with `launch: "all"`) and runs
`loadout exec -- claude "$@"`, handing off to that fleet's own `bin/fleet-claude.mjs` first (#384), so the copy never
needs refreshing after a plugin update; `L setup status` calls a copy too old to hand off stale. If fleet is missing or the loadout fails before launch, it starts plain `claude` with
a one-line warning. A failed inventory probe counts as a loadout failure (#357): after one retry, `loadout exec`
refuses to start on a partial loadout (no plugins known, so their MCP servers would be blocked), and the session starts
without a loadout instead, saying why. Subcommands (`claude mcp …`, `--version`) pass straight through.

Launch flags (#396): `-l`/`--loadout <l>`, `--role <r>`, `--add kind:x`, `--trim kind:x` before `--` go to
`loadout exec`, never to claude, and survive the hand-off (the copy passes its args through unchanged). With none,
inside Herdr (`HERDR_ENV=1`), the launcher asks Herdr (`pane get`, `agent list`, two seconds each) whether another
agent runs in this workspace; if none does it adds `--role coordinator` and prints one stderr line. A set
`FLEET_ROLE`, a slow or missing Herdr, or another agent there: the default. `claude -l <loadout>` is the one way to name a loadout by
hand: `claude -l coordinator -c` brings a coordinator back on its conversation. Never a tree `use` for a coordinator:
it applies to every tab in that tree.

A `claude` function defined before the block (an account shim) is kept as `__fleet_claude_prev`; fleet launches
through it, adding only the loadout's env and args, so the shim still picks the account (#285). `loadout doctor`
names the config dir and its user layer (one per account, #292). A shim's own `--settings` file belongs in the
account's `extraSettings` (README § Loadouts). Codex and Antigravity: not covered yet (README § Harness support).

`L setup status` and `L doctor` print `launcher here:` (which fleet the launcher would use in this folder, its scope,
path and version, or plain `claude`) and a `warning: fleet installs differ` line when the account's install records
disagree. At launch, one stderr line names each repo `.mcp.json` server or repo skill the loadout drops;
`FLEET_LAUNCH_NOTES=off` hides them.

A session started here without the launcher (a pane whose shell predates the rc block, `command claude`) gets one
SessionStart line saying so and the fix: `exec zsh` in that pane, then a fresh `claude` (#384).

After a plugin update, start fresh (#378): a resumed session (`claude -c` or `--resume`, one resume path) is not sure
to load the update. A resume launch prints one stderr line per plugin installed for this folder that was updated after
the resumed session started (also hidden by `FLEET_LAUNCH_NOTES=off`), and `L doctor` warns when the copy on the
session's PATH is not the one installed here. Fix: `/exit`, then `claude` without `-c`; read your checkpoint.

Rollout rule (also in `SKILL.md`): check in one real session there means `L doctor` clean, the launch notes read, and
the repo's servers and skills present in the session.
