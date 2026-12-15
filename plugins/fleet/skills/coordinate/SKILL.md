---
name: coordinate
description: Coordinator protocol — split work into disjoint file ownership, start named agents in visible Herdr tabs, brief them, collect SendMessage reports, review and integrate. Use for /coordinate, "coordinate", "fan out", "spawn workers", "split this across agents", "run this as a coordinator".
disable-model-invocation: true
argument-hint: '[task or plan doc] [workers: name=model,...]'
---

# Coordinate a fleet

You plan, brief, review and integrate; agents own files and implement. References (`references/`, read on demand):
[`spawn.md`](references/spawn.md) (§5 recipe), [`integrate.md`](references/integrate.md) (§6a–§10),
[`brief-template.md`](references/brief-template.md), [`worker-rules.md`](references/worker-rules.md).
Worktrees only through `/tree`.

## 1. Fan out or not

Do it yourself when small or sequential. Fan out for **disjoint path sets**. Agents never spawn agents. At most
`maxLiveAgents` (default 3) live. Full model ids. Inside Herdr, tab or native helper: the **Helper or tab** rule
([`references/helper-or-tab.md`](references/helper-or-tab.md)).

## 3. Ownership

Exclusive paths plus a "not yours" list per agent; one owner for migrations and shared types; sequential work on
the same files goes to one agent.

## 4. Briefs

`.fleet/briefs/<name>.md` from the template; round-wide rules in `.fleet/briefs/_shared.md`.

## 5. Spawn

Read [`references/spawn.md`](references/spawn.md) first. One name everywhere (tab = Herdr name = `--name`), one
call per agent, literal pane ids, your session name in the prompt. **Loadout:** `loadout list --brief`; pick the
smallest that covers the brief, add on (`+browser`, `+security`), note it in the brief. An agent
lacks a tool? Restart it wider. You lack it? Start an agent on a loadout with it.

## 6. Messaging

Never type into an agent's pane: `SendMessage` to its name, else `fleet-msg send`. Agents report only when done,
blocked or ready for review.

## 7. Integrate, close, report

Review each diff, verify claims, merge `origin/main` before any push, typecheck in a clean tree, commit explicit
paths. Close tabs you opened once reviewed. Needs end as a numbered list with your recommendation.
