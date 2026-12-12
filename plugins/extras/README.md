# extras

Optional skills for coding agents in Claude Code. They live outside [`fleet`](../fleet/README.md), so
their hooks only run for people who install them.

## Install

```
/plugin marketplace add iDVB/agent-plugins
/plugin install extras@idvb
```

## What's in it

| Part | What |
| --- | --- |
| `talk` | Spoken replies through a local voice server (Kokoro, macOS `say` fallback) while the person dictates. A UserPromptSubmit hook stops this session's speech when a new prompt arrives. Setup: [scripts/voice/README.md](scripts/voice/README.md) |
| `idea` | Records an idea in the project's plan doc (`planDocs` in `fleet.config.json`, see [guard's README](../guard/README.md#configure)) and, on request, opens a Herdr tab with an agent that gives its opinion |

`idea`'s agent tab needs [Herdr](https://herdr.dev). `talk` needs `node`, plus Herdr for the server tab
or a terminal of your own.

## Harness support

| Piece                     | Claude Code        | Codex              | Antigravity (`agy`) |
| ------------------------- | ------------------ | ------------------ | ------------------- |
| `talk`, `idea` skills     | yes                | yes                | yes                 |
| Stop speech on new prompt | `hooks/hooks.json` | `hooks/codex.json` | no                  |
