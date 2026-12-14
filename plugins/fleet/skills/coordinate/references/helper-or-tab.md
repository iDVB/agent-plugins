# Helper or tab

Inside Herdr, every side job runs one of two ways. This is the one statement of the rule; the other skill texts
point here.

| The side job…                                                                                                                                                                                       | Runs as                                                                                            |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| edits, commits or pushes; needs a loadout its parent lacks; may outlive its parent's task (long job, park, overnight); runs on another account or harness; or the person wants to watch or steer it | a **visible named Herdr tab** (`spawn.md`)                                                         |
| only reads, needs nothing beyond its parent's loadout, and returns one result that fits in a message                                                                                                | a **native helper**: an `Explore`, `web-fetch` or `claude-code-guide` subagent in the same session |

Why tabs for the rest: a subagent inherits its parent's plugins, settings and environment (so no loadout of its
own, and the guard applies the parent's spawn list and zones), it stops when its parent session ends, and it is
not in Herdr's sidebar.

A helper may run in the background (Claude Code's default); it ends with the parent session. This plugin's
subagent hook denies every other subagent type inside Herdr. Workers may start helpers too; they never open tabs,
they ask the coordinator for one.
