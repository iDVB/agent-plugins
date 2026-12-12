# Second opinion (Codex)

Optional, for a contested design decision or when you are stuck. A Codex agent researches the same
question independently in its own tab and writes one doc; you compare it with your own position.

## 1. Write your position first

Before starting Codex, write your recommendation and its reasons to a scratch file (or the plan
doc's decision section). That keeps the comparison honest.

## 2. Research brief

`.fleet/briefs/<name>.md`, short:

- The question, the constraints, and the docs/code to read.
- **One output file**, e.g. `.fleet/second-opinion/<topic>.md`: recommendation, reasons, risks,
  alternatives rejected.
- "Do not edit any other file. Do not commit."
- "When the doc is complete, write a final line `DONE <marker>` to that file." Pick a unique
  marker such as `DONE so-<topic>-<HHMM>`.

## 3. Start it

```bash
p=$(herdr tab create --workspace "$HERDR_WORKSPACE_ID" --cwd "$PWD" --label <name> --no-focus | jq -r '.result.root_pane.pane_id')
herdr agent start <name> --kind codex --pane "$p" --timeout 60000 -- -m gpt-6-astra
herdr agent prompt <name> "Read .fleet/briefs/<name>.md and do that brief." --wait --until working --timeout 30000
```

Gotchas:

- **Codex may stop at an update prompt on start.** Read the pane (`herdr agent read <name>
  --lines 30`); if it asks to update, answer "Skip" in that fresh pane, then send the prompt.
- **Watch the doc file, not the pane.** The prompt text contains the marker, so waiting on pane
  output for it matches immediately. Poll the file instead, e.g. in a background shell:
  `until grep -q '^DONE <marker>' .fleet/second-opinion/<topic>.md 2>/dev/null; do sleep 30; done`.

## 4. Compare and report

Read both positions. Report to the human: where they agree, where they differ and why, and your
recommendation after seeing both. Close the Codex tab when done.
