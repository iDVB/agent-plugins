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

Do it yourself when small or strictly sequential. Fan out for **disjoint path sets**. Inside Herdr every side agent
is a **visible named tab** (only `Explore`, `web-fetch`, `claude-code-guide` as foreground subagents). Agents never
spawn agents. At most `maxLiveAgents` (default 3) live. Full model ids (`claude-opus-5-5`, `claude-sonnet-5`).

## 3. Ownership

Exclusive paths plus a "not yours" list per agent; one owner for migrations and shared types; you regenerate
generated files once; sequential work on the same files goes to one agent.

## 4. Briefs

`.fleet/briefs/<name>.md` from the template, linking `worker-rules.md`; round-wide rules in `.fleet/briefs/_shared.md`.

## 5. Spawn

Read [`references/spawn.md`](references/spawn.md) before the first one. One name everywhere (tab = Herdr name =
`--name`), one call per agent, literal pane ids, `FLEET_ROLE=worker … --autocompact 200000`, your session name in
the prompt.

## 6. Messaging

Never type into an agent's pane: `SendMessage` to its name, else `fleet-msg send`. Agents report only when done,
blocked or ready for review.

## 7. Integrate, close, report

Review each diff, verify claims, merge `origin/main` before any push, typecheck in a clean tree, commit explicit
paths. Close tabs you opened once reviewed. Status ends with `/whatnow` when the person must act.
