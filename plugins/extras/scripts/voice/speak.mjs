#!/usr/bin/env node
// Client for the voice server.
//   speak.mjs "text to say"            queue after anything already speaking
//   speak.mjs --now "text"             stop this session's speech, then say this
//   speak.mjs --voice bf_emma "text"   one-off voice
//   speak.mjs --speed 1.3 "text"       one-off speed (0.5–2)
//   speak.mjs --set-speed 1.3          save default speed for every worktree
//   speak.mjs --set-voice bm_george    save this worktree's voice
// Each worktree gets its own voice automatically the first time it speaks.
//   speak.mjs --stop                   silence every session and clear the queue
//   speak.mjs --status                 print engine / queue state
// Text can also come on stdin. Exits 0 with a stderr note when the server is down.

import { ownerId, serverUrl, speakerName } from './lib.mjs'

const args = process.argv.slice(2)
let voice
let speed
const prefs = {}
let interrupt = false
let mode = 'speak'
const words = []

for (let i = 0; i < args.length; i++) {
  const arg = args[i]
  if (arg === '--stop') mode = 'stop'
  else if (arg === '--status') mode = 'status'
  else if (arg === '--now') interrupt = true
  else if (arg === '--voice') voice = args[++i]
  else if (arg === '--speed') speed = Number(args[++i])
  else if (arg === '--set-speed') (mode = 'prefs'), (prefs.speed = Number(args[++i]))
  else if (arg === '--set-voice') (mode = 'prefs'), (prefs.voice = args[++i])
  else words.push(arg)
}

async function readStdin() {
  if (process.stdin.isTTY) return ''
  let data = ''
  for await (const chunk of process.stdin) data += chunk
  return data
}

async function call(pathname, init) {
  try {
    const res = await fetch(`${serverUrl()}${pathname}`, { ...init, signal: AbortSignal.timeout(15000) })
    return await res.json()
  } catch {
    console.error('[voice] server not running — start it with: node scripts/voice/server.mjs')
    process.exit(0)
  }
}

if (mode === 'stop') {
  await call('/stop', { method: 'POST' })
} else if (mode === 'prefs') {
  const result = await call('/prefs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(prefs.voice ? { ...prefs, speaker: speakerName() } : prefs),
  })
  console.log(JSON.stringify(result))
  if (result.error) process.exit(1)
} else if (mode === 'status') {
  console.log(JSON.stringify(await call('/health')))
} else {
  const text = words.length ? words.join(' ') : await readStdin()
  if (!text.trim()) {
    console.error('usage: speak.mjs [--now] [--voice <id>] [--speed n] "text" | --set-speed n | --set-voice id | --stop | --status')
    process.exit(1)
  }
  const result = await call('/speak', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text, speaker: speakerName(), owner: ownerId(), voice, speed, interrupt }),
  })
  if (result.error) {
    console.error(`[voice] ${result.error}`)
    process.exit(1)
  }
}
