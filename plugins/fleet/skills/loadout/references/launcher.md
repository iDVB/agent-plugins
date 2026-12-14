# How the loadout launcher works

`L` is `node <fleet>/scripts/loadout.mjs`, as in `SKILL.md`. `write` copies `bin/fleet-claude.mjs` to `~/.local/share/fleet/` (a path no plugin update moves) and
adds a `claude()` function that runs it. At each call it finds fleet (the checkout when run inside one, else the
newest `fleet@…` installed for this folder; a user-scope one only with `launch: "all"`) and runs
`loadout exec -- claude "$@"`. If fleet is missing or the loadout fails before launch, it starts plain `claude` with
a one-line warning. A failed inventory probe counts as a loadout failure (#357): after one retry, `loadout exec`
refuses to start on a partial loadout (no plugins known, so their MCP servers would be blocked), and the session starts
without a loadout instead, saying why. Subcommands (`claude mcp …`, `--version`) pass straight through.

A `claude` function defined before the block (an account shim) is kept as `__fleet_claude_prev`; fleet launches
through it, adding only the loadout's env and args, so the shim still picks the account (#285). `loadout doctor`
names the config dir and its user layer (one per account, #292). A shim's own `--settings` file belongs in the
account's `extraSettings` (README § Loadouts). Codex and Antigravity: not covered yet (README § Harness support).

`L setup status` and `L doctor` print `launcher here:` (which fleet the launcher would use in this folder, its scope,
path and version, or plain `claude`) and a `warning: fleet installs differ` line when the account's install records
disagree. At launch, one stderr line names each repo `.mcp.json` server or repo skill the loadout drops;
`FLEET_LAUNCH_NOTES=off` hides them.

After a plugin update, start fresh (#378): a resumed session (`claude -c` or `--resume`, one resume path) is not sure
to load the update. A resume launch prints one stderr line per plugin installed for this folder that was updated after
the resumed session started (also hidden by `FLEET_LAUNCH_NOTES=off`), and `L doctor` warns when the copy on the
session's PATH is not the one installed here. Fix: `/exit`, then `claude` without `-c`; read your checkpoint.

Rollout rule (also in `SKILL.md`): check in one real session there means `L doctor` clean, the launch notes read, and
the repo's servers and skills present in the session.
