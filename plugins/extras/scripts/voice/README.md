# voice

Local text-to-speech for agents: a small server keeps a voice model loaded, and agents call `speak.mjs` to say short lines out loud. The person talks back with their own dictation tool. The **`talk`** skill (`/talk`, `/talk off`) tells an agent when and how to speak.

Nothing leaves the machine and nothing is paid for: the default engine is [Kokoro](https://huggingface.co/hexgrad/Kokoro-82M) (Apache-2.0) via `kokoro-js`, with macOS `say` as the fallback.

## Setup (once per machine)

```bash
node <extras>/scripts/voice/setup.mjs
```

Installs `kokoro-js` into `~/.cache/fleet-voice` (override with `FLEET_VOICE_RUNTIME`) and downloads the model. It lives outside the workspace on purpose: the ONNX runtime is ~500 MB and only people who want voice need it, so it stays out of `pnpm-lock.yaml`. Skip setup to use `say` only.

## Run

```bash
node <extras>/scripts/voice/server.mjs                # http://127.0.0.1:4748
node <extras>/scripts/voice/speak.mjs "Build is green."
node <extras>/scripts/voice/speak.mjs --now "Stop that, say this instead."   # only this session's speech
node <extras>/scripts/voice/speak.mjs --speed 1.3 "Faster, just this once."
node <extras>/scripts/voice/speak.mjs --set-speed 1.3          # save speed for every worktree
node <extras>/scripts/voice/speak.mjs --set-voice bm_george    # save this worktree's voice
node <extras>/scripts/voice/speak.mjs --stop
node <extras>/scripts/voice/speak.mjs --status
```

| Setting | Flag | Env | Default |
| --- | --- | --- | --- |
| Port | `--port` | `FLEET_VOICE_PORT` | `4748` |
| Engine | `--engine kokoro\|say` | `FLEET_VOICE_ENGINE` | `kokoro` (falls back to `say` if not installed) |
| Kokoro voice | `--voice` | `FLEET_VOICE` | saved pref, else `af_heart` (others: `af_bella`, `af_nicole`, `am_adam`, `am_michael`, `bf_emma`, `bm_george`, …) |
| Speed (0.5–2) | `--speed` | `FLEET_VOICE_SPEED` | saved pref, else `1` |
| `say` voice | `--say-voice` | `FLEET_SAY_VOICE` | system default |

**One voice per worktree.** `speak.mjs` sends the worktree folder name (`git rev-parse --show-toplevel`, overridable with `FLEET_VOICE_SPEAKER`). The first time a worktree speaks, the server gives it the first voice in `VOICE_ROTATION` (`lib.mjs`, Kokoro's better-rated voices, alternating gender and accent) that no other worktree has, and keeps it. One server serves every worktree and plays one line at a time, so voices never overlap.

`--set-speed` and `--set-voice` save to `~/.config/fleet-voice/prefs.json` (`speed`, plus `speakers` mapping worktree → voice) and apply immediately; flags and env vars on the server override the saved speed and default voice. Kokoro's speed setting changes how fast the voice speaks (shorter sounds and pauses) rather than speeding up playback, so pitch stays natural. With `say`, speed maps to its words-per-minute rate.

Long text is split into sentences; each one plays while the next is synthesized, so speech starts after the first sentence (~1–2 s) rather than after the whole reply. `POST /stop` kills playback and drops the queue.

## Silence on new message (hook)

Speech should stop the moment the person sends a new message **to the session that is speaking**. This plugin installs this `UserPromptSubmit` hook automatically (`hooks/hooks.json` → `stop-hook.mjs`); it does nothing when the server is down: the hook's command first checks `~/.config/fleet-voice/server.pid` (written by the server while it runs) in `sh` and starts no node without a live server (#570). Don't also add a manual copy of this hook to personal settings, or it runs twice (harmless, just redundant).

The hook runs for every Claude session with the plugin enabled, so `stop-hook.mjs` only silences lines that the prompted session queued. Each line's owner is its Herdr pane (`HERDR_PANE_ID`), or the worktree outside Herdr, so typing into another session or a worker never cuts off the coordinator. Background-task notices (`<task-notification>` prompts) are ignored. `speak.mjs --stop` still silences everything.

Every stop that cuts or drops speech is logged in the server output with the session that sent it.

## HTTP API

| Method | Path | Body | Effect |
| --- | --- | --- | --- |
| `GET` | `/health` | — | `{ engine, voice, speed, speakers, queued, speaking }` (`speaking` is the owner of the current line, or `null`) |
| `POST` | `/speak` | `{ text, speaker?, owner?, voice?, speed?, interrupt? }` | Queue text in the speaker's voice (or `voice`); `owner` (default `speaker`) is the session it belongs to; `interrupt: true` stops that owner's speech first |
| `POST` | `/prefs` | `{ speed?, voice?, speaker? }` | Save speed; save `voice` for `speaker`, or as the default when no speaker |
| `POST` | `/stop` | `{ owner?, speaker?, reason? }` | Stop lines whose owner matches `owner` or `speaker`; with neither, stop playback and clear the whole queue |
