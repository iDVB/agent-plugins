import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const DEFAULT_PORT = 4748
export const RUNTIME_DIR = process.env.FLEET_VOICE_RUNTIME ?? path.join(os.homedir(), '.cache', 'fleet-voice')
export const PREFS_FILE = path.join(os.homedir(), '.config', 'fleet-voice', 'prefs.json')
/** Holds the running server's pid. The stop hook's command checks it in sh, so with talk off no node starts (#570). */
export const PID_FILE = path.join(os.homedir(), '.config', 'fleet-voice', 'server.pid')

// Kokoro voices graded C or better, ordered so neighbours differ in gender or accent.
export const VOICE_ROTATION = [
  'af_heart',
  'am_michael',
  'bf_emma',
  'am_fenrir',
  'af_bella',
  'bm_george',
  'af_nicole',
  'am_puck',
  'bf_isabella',
  'bm_fable',
  'af_aoede',
  'af_kore',
]

// The speaker is the worktree folder name (e.g. app-feature), so every
// session in one worktree shares a voice. FLEET_VOICE_SPEAKER overrides it.
export function speakerName(cwd = process.cwd()) {
  if (process.env.FLEET_VOICE_SPEAKER) return process.env.FLEET_VOICE_SPEAKER
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd, stdio: ['ignore', 'pipe', 'ignore'] })
    return path.basename(top.toString().trim())
  } catch {
    return path.basename(cwd)
  }
}

// The session that queued a line: its Herdr pane, else the worktree. A stop
// request with an owner only silences that session's lines.
export function ownerId() {
  return process.env.HERDR_PANE_ID || speakerName()
}

export function readPrefs() {
  try {
    return JSON.parse(readFileSync(PREFS_FILE, 'utf8'))
  } catch {
    return {}
  }
}

export function writePrefs(prefs) {
  mkdirSync(path.dirname(PREFS_FILE), { recursive: true })
  writeFileSync(PREFS_FILE, `${JSON.stringify(prefs, null, 2)}\n`)
}

export function serverUrl(port = process.env.FLEET_VOICE_PORT ?? DEFAULT_PORT) {
  return `http://127.0.0.1:${port}`
}

// Splits on sentence-ending punctuation followed by whitespace; short fragments
// are merged into the previous sentence so playback does not stutter.
export function splitSentences(text) {
  const parts = text
    .replace(/\s+/g, ' ')
    .trim()
    .split(/(?<=[.!?])\s+(?=[A-Z0-9"'(])/)
  const sentences = []
  for (const part of parts) {
    if (sentences.length && part.length < 20) sentences[sentences.length - 1] += ` ${part}`
    else sentences.push(part)
  }
  return sentences.filter(Boolean)
}
