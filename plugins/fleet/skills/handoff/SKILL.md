---
name: handoff
description: Hand this session to a fresh agent in a sibling Herdr pane via a pushed docs/handoffs/<branch>.md. Use only on /handoff, "handoff", "hand off this session", "rotate the pane", "start a fresh session with this context"; a full context compacts in place instead.
disable-model-invocation: true
argument-hint: '[notes for the successor] [-- <agent args, e.g. --model claude-sonnet-5>]'
---

# Session handoff

**Only when the person asks**: a full context compacts in place. Same tree, branch and workspace; never a new one.
An agent on a brief follows [`references/worker-handoff.md`](references/worker-handoff.md) instead.

**Read [`references/procedure.md`](references/procedure.md) and follow it:**

0. Roster of other live agents (coordinator only).
1. Write `docs/handoffs/<branch>.md` from [`references/handoff-template.md`](references/handoff-template.md).
2. Commit and push docs only (not under autosync).
3. Start the successor in a sibling pane: literal pane ids, same `--name`, Herdr name `<name>-next`.
4. One short message, then stop. **Never close your own pane**; the successor does.
