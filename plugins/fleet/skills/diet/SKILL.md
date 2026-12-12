---
name: diet
description: One-off guided context diet for this repo. Splits its skills, MCP servers, connectors and plugins into loadouts (base, add-ons, off) from real usage, then measures before and after. Use for /diet.
disable-model-invocation: true
argument-hint: '[--days N]'
---

# Context diet (`/diet`)

Run once per repo, with the person. `L` = `${CLAUDE_PLUGIN_ROOT}/bin/loadout`, `U` = `${CLAUDE_PLUGIN_ROOT}/bin/loadout-usage`.
Steps, thresholds and the proposal table: [`references/flow.md`](references/flow.md). Where each group is written
and the commands to hand over: [`references/write.md`](references/write.md). Read both before step 1.

1. **Measure.** `L inventory --refresh`, `L doctor`, then `L measure <default> --real` (one one-word Haiku turn,
   about $0.003). Keep the numbers: they are the "before".
2. **Usage.** `U --days <N, default 30> --json`. Names and counts only; never open a transcript yourself.
3. **Propose.** Sort every inventory item into **base**, an **add-on** (`+name`) or **off**, with the estimated
   savings per group. Show one table.
4. **Ask.** AskUserQuestion, one question per group (accept / move items / rename). Nothing is written before this.
5. **Write.** Draft every file in `.fleet/diet/`, then hand the person one command block that starts with
   `cd <abs path>` and copies the drafts in: repo loadouts to `fleet.config.json` → `loadouts`, personal ones under
   `~/.config/fleet/`. The guard denies agents those writes; never retry them another way, and never edit this
   plugin's `loadouts/`. After they run it: `L doctor` and `L show <name> --why` for each loadout.
6. **Check.** `L measure <default> <each add-on> --real`, then print before → after per loadout.

- Data-free output: the proposal names the person's items, but nothing from this run goes into the plugin.
- `off` means "in no loadout" (loadouts are allowlists). Use `never` only when the person asks for a hard block.
- Stop and ask on any `L doctor` error; never hand-edit around it.
