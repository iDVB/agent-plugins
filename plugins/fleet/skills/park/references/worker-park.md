# Worker park procedure

This file is your **checkpoint**: keep it current at every milestone (a step done, a commit, a
remote job started or finished, a decision, a blocker), not only when ordered to park. Then a park
order, a crash or a compaction loses nothing, and park needs no grace window for you.

On a PARK order from the coordinator: your session will be closed after you save; a fresh agent
resumes from your save file plus your original brief. Write for that agent.

1. **Stop cleanly.** Finish the current step only if it completes inside the grace window the
   order named (none named: stop at the next safe point). Otherwise stop at the next safe point: no half-written file, no half-applied
   migration. Do not start anything new. Do not commit, push, or deploy.
2. **Remote jobs keep running** (Cloudflare Workflows, Stream uploads, CI runs). Do not cancel
   them. Record their ids and the exact command or URL to check them.
3. **Local processes die** when your pane closes. If you are waiting on one, note what it was
   doing and how far it got, so it can be rerun.
4. **Bring `.fleet/park/<your-name>.md` up to date** (create `.fleet/park/` if missing; the same
   file you checkpoint to) with these sections:

```markdown
# Park — <name> — <YYYY-MM-DD HH:MM TZ of the last update>

Brief: <.fleet/briefs/<file>.md>  ·  Model: <model>  ·  Paths owned: <globs>

## Task
<one or two lines: what you were asked to do>

## Done
- <completed items, with file paths, run ids, URLs, results>

## Stopped at
<the exact step you were on, and whether it finished>

## Remote jobs still running
- <id / name> — check with `<command or URL>` — expected result

## Uncommitted changes
<`git status --short <your paths>` output, one line each on what the change is and whether it is complete>

## Resume here
1. <first concrete command or edit, startable immediately>
2. <…>

## Open questions for the coordinator / user
- <…, or "none">
```

Rules: ids, paths, commands, URLs, absolute dates. No narrative of the session. Never include
secret values.

5. **Reply and stop:** send `parked <your-name> .fleet/park/<your-name>.md` with the **SendMessage** tool to the
   coordinator session named in the order (never `herdr agent prompt` / `send-keys` toward the
   coordinator — that types into the pane the user is typing in),
   then end your turn. Do not close your own pane.
