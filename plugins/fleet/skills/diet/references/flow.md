# Diet flow in detail

`L` = `${CLAUDE_PLUGIN_ROOT}/bin/loadout`, `U` = `${CLAUDE_PLUGIN_ROOT}/bin/loadout-usage`. Run everything from the
repo root. Keep one scratch file, `.fleet/diet/<date>.md` (gitignored), with the numbers and the agreed groups, so a
compaction loses nothing.

## 1. Measure (the "before")

| Command | Gives |
| --- | --- |
| `L inventory --refresh --json` | every plugin, skill, MCP server and built-in tool this path can load (one free probe) |
| `L doctor` | layers found, loadouts defined, unclassified skills/plugins/servers, names that match nothing |
| `L show --why` | the loadout this repo resolves to today (`<default>`) and which layer set each item |
| `L measure <default> --real` | `/context` total and composition, plus real first-turn input tokens (the number of record) |

Real tokens are the number of record: `/context` does not move when skills change. If `L doctor` reports an error,
stop and show it.

## 2. Usage

`U --days N --json` (default 30 days; all worktrees of this repo; `--this-tree` for one). Per kind it lists
`{ name, calls, sessions }` and the total `sessions`. Kinds: `skills` (model calls), `commands` (typed `/name`,
built-in CLI commands included: ignore names that are not in the inventory), `plugins`, `mcp` (servers), `mcpTools`,
`agents`, `tools` (built-ins).

Match names to the inventory: plugin skills are `plugin:skill`; a plugin's MCP server shows in usage as
`plugin_<plugin>_<server>`; connectors as `claude_ai_<Name>`. A name used only in a subagent still counts for the
session that started it.

## 3. Propose

Share = sessions that used the item / total sessions.

| Group | Rule (default; the person can move anything) |
| --- | --- |
| **base** | share ≥ 25%, or a floor item (guard, fleet), or something every session needs that runs without a call (memory, hooks) |
| **base, name-only** | a skill only ever typed (in `commands`, never in `skills`): keep it as `user-invocable-only`, so it costs no listing tokens |
| **add-on** `+name` | used, share < 25%. Bundle items that are used together (one server + its skill) into one add-on; name it for the job (`+browser`, `+infra`, `+mail`) |
| **off** | not used in the window. Includes built-in tools never called (they go in `trim.tools`) |

Savings per group: an add-on's own `cost` if a loadout file already states one; otherwise estimate (skill listing ≈
description chars / 4; an MCP server ≈ its tool count × 0.1k always-on). Say "estimate" next to every estimated
number; step 6 measures for real.

Show one table:

| Item | Kind | Sessions (share) | Calls | Group | Est. saving |
| --- | --- | --- | --- | --- | --- |

then one line per group: item count and total estimated saving.

## 4. Ask

AskUserQuestion, one question per group, in the order base, add-ons, off. Options: accept as shown (recommended),
move items (the person names them), rename (add-ons only). Up to four questions in one call. Rewrite the table
after the answers and confirm it once in text before writing.

## 6. Check

`L measure <default> <default>+<each add-on> --real`, then print:

| Loadout | Before real | After real | Δ | `/context` after |
| --- | --- | --- | --- | --- |

A rise over 5%, or a base over its budget (`budgets.base`), is a finding: show it and ask before changing anything
further. Rows are logged to `.fleet/metrics/loadouts.jsonl` by `L measure`.
