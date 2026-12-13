# Where each group is written

Loadouts are allowlists: the compiler turns off whatever the resolved loadout does not add. So **off** needs no
entry; `never` is a hard block for when the person asks for one. Layer rules and the patch grammar: the fleet
README, § Loadouts.

You draft every file; the person copies it in. The guard denies agents writes to `fleet.config.json`, settings
files (`.claude/settings*.json`), `~/.claude.json` and `~/.config/**`: on a denial, stop; never try another route.

| Group | Repo item | Personal item |
| --- | --- | --- |
| base | `fleet.config.json` → `loadouts.define.<default>.add` and `loadouts.use: "<default>"` (or `roles.worker`) | `~/.config/fleet/config.json` → `loadouts.always.add` |
| base, typed only | same, as `"<skill>=user-invocable-only"` under `skills` | same |
| add-on | `loadouts.define.<name>`: `describe`, `when`, `cost`, `add` | `~/.config/fleet/loadouts/<name>.json` |
| off | nothing (or `loadouts.never` on request) | nothing (or user `never`) |
| tools never called | `define.<default>.trim.tools` | — |

A repo item is anything another person working in this repo would also want (repo skills, `.mcp.json` servers, repo
plugins). A personal item is the person's own: connectors, memory, personal plugins and skills. Catalog names, not
raw ids: add `catalog.plugins.<name>` / `catalog.mcp.<name>` (`{ "mcpJson": "<server>" }` or
`{ "match": { "serverUrl": "…" } }`): repo items in `fleet.config.json` → `loadouts.catalog`, personal items in
`~/.config/fleet/config.json` → `loadouts.catalog` (a loadout file under `~/.config/fleet/loadouts/` can't hold one).

## Writing

1. Write the agreed groups to `.fleet/diet/<date>.json` first (gitignored).
2. Draft `.fleet/diet/fleet.config.draft.json`: a copy of the repo's file with only `loadouts` changed (edit the text;
   don't re-serialize the rest). Same as `.fleet/diet/user-config.draft.json` for `~/.config/fleet/config.json` if
   `always`, `catalog` or `never` change, and one `.fleet/diet/<name>.json` per personal add-on. Never name a draft
   after the real file (`fleet.config.json`, `.config/fleet/config.json`): the guard refuses those, and fleet reads a
   `fleet.config.json` it finds above the working folder as live config. Never touch this plugin's `loadouts/` folder
   (it ships data-free).
3. Show `git diff --no-index <current> <draft>` for each changed file, then hand the person one block to run:

   ```sh
   cd <abs repo path>
   cp .fleet/diet/fleet.config.draft.json fleet.config.json
   cp .fleet/diet/user-config.draft.json ~/.config/fleet/config.json
   mkdir -p ~/.config/fleet/loadouts && cp .fleet/diet/<name>.json ~/.config/fleet/loadouts/<name>.json
   ```

   Every block starts with `cd <abs path>`. Plugin removals (`claude plugin disable|uninstall …`) are the person's
   call: list them, never run them.
4. After they run it: `L doctor` (no errors; unclassified names should now be only the intended "off" items), then
   `L show <loadout> --why` and `L compile <loadout> --format settings` for each new loadout. Show the person the
   compiled settings for the default; nothing is written to a settings file at runtime.
5. `fleet.config.json` is committed by the person (or in a PR they ask for); leave it uncommitted otherwise.

## After the diet

- Start sessions on it: `herdr-wt <name> --loadout <l>`, or `L exec <l> -- claude` (`L setup shell` prints the
  line that makes hand-started sessions use it; the person adds it to their shell rc).
- Re-run `/diet` when the inventory changes a lot (a new plugin or connector) or after a month of use.
