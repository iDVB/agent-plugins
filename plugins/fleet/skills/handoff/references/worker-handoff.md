# Worker handoff procedure

> `<fleet>` below means the root of the **fleet** plugin, three folders above this file (this file is `<fleet>/skills/<skill>/references/<file>`). Expand it to an absolute path before using or forwarding it.

Workers normally **don't hand off**: they start with `--autocompact 200000` and `FLEET_ROLE=worker`,
compact in place, and keep `.fleet/park/<name>.md` current at every milestone (`worker-rules.md`), so
compaction loses nothing. Use this procedure only when the coordinator sends a HANDOFF order (for
example to change model), or when you were started without `--autocompact` and your context is
filling up. A fresh agent takes over your task in a sibling pane, from your save file plus your
original brief.

**Workers never write `docs/handoffs/<branch>.md` and never commit or push.** That file belongs to
the coordinator; parallel worker handoffs would overwrite each other.

1. **Reach a safe point.** Finish the current edit or test run; no half-written file, no
   half-applied migration. Do not start anything new.
2. **Remote jobs keep running** (Workflows, uploads, CI). Record ids and the command or URL to
   check them. Local processes die with your pane — note what they were doing so they can be rerun.
3. **Bring `.fleet/park/<your-name>.md` up to date** (the checkpoint you keep anyway; sections in
   `<fleet>/skills/park/references/worker-park.md` step 4) and add a **Coordinator** line: the
   coordinator's session name you report to.
4. **Start the successor** as [`procedure.md`](procedure.md) step 3 (sibling pane; Claude name `$name` at once, Herdr
   name `${name}-next`; same model), as a worker that compacts in place:

   ```bash
   herdr pane run <new> "FLEET_ROLE=worker claude --name <name> --model <model> --autocompact 200000 'You are <name>. Read <fleet>/skills/coordinate/references/worker-rules.md, .fleet/briefs/_shared.md if present, your brief, then .fleet/park/<name>.md. Then run: herdr pane close <me> ; herdr agent rename <new> <name>'"
   herdr agent rename <new> <name>-next   # literal ids: the input guard denies $new
   ```

   Verify it took (`herdr agent get <name>-next` shows `working`), same recovery steps as
   [`procedure.md`](procedure.md) step 3.

5. **Reply and stop:** SendMessage the coordinator `handed off <name> → pane <new> ·
.fleet/park/<name>.md`. Never `herdr agent prompt` / `send-keys` toward the coordinator's pane.
   Do not close your own pane — the successor does.
