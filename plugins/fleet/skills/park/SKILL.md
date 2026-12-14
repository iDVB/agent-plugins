---
name: park
description: Park the whole agent fleet for the night: stop each agent at a safe point with its checkpoint current, close panes, record the roster in docs/handoffs/<branch>.md. Use for /park, "park", "park everything", "shut down for the night", "pause all agents", "save progress and stop"; resume with /unpark.
disable-model-invocation: true
argument-hint: "[grace minutes, default 0] [all] [keep] [notes for tomorrow]"
---

# Park the fleet

**Read [`references/procedure.md`](references/procedure.md) and follow it** (roster → park order → collect → close
panes → save yourself → report → end your own session with `bin/session-end` unless `keep`).

- **Never** commit or push agent code, deploy, merge or touch secrets while parking; agent changes stay as they are.
- Agents keep `.fleet/park/<name>.md` current; an `idle` agent with one is already parked. Don't archive them.
- Park orders go by `SendMessage`, never typed into a pane a person may use.
- Close a pane only after its save file is verified; worktrees and workspaces stay.
- The handoff doc (`docs/handoffs/<branch>.md`, [`references/handoff-doc.md`](references/handoff-doc.md)) gets the **Parked fleet** table `/unpark` reads, with each agent's loadout.
