#!/usr/bin/env node
// Local text-to-speech server: POST /speak queues text, POST /stop silences it.
// Engine: Kokoro (kokoro-js, installed by setup.mjs into ~/.cache/fleet-voice) or macOS `say`.

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'

import { DEFAULT_PORT, PID_FILE, RUNTIME_DIR, VOICE_ROTATION, readPrefs, splitSentences, writePrefs } from './lib.mjs'

const args = process.argv.slice(2)
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`)
  return i === -1 ? fallback : args[i + 1]
}

const port = Number(flag('port', process.env.FLEET_VOICE_PORT ?? DEFAULT_PORT))
const requestedEngine = flag('engine', process.env.FLEET_VOICE_ENGINE ?? 'kokoro')
const prefs = readPrefs()
let defaultVoice = flag('voice', process.env.FLEET_VOICE ?? prefs.voice ?? 'af_heart')
const sayVoice = flag('say-voice', process.env.FLEET_SAY_VOICE)
let defaultSpeed = Number(flag('speed', process.env.FLEET_VOICE_SPEED ?? prefs.speed ?? 1))

const log = (...parts) => console.log(`[${new Date().toISOString()}]`, ...parts)
const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'fleet-voice-'))

let kokoro = null
let engine = 'say'

async function loadKokoro() {
  const manifest = path.join(RUNTIME_DIR, 'package.json')
  if (!existsSync(manifest)) {
    log(`kokoro-js not installed (${RUNTIME_DIR}); run: node scripts/voice/setup.mjs`)
    return
  }
  const started = Date.now()
  const require = createRequire(manifest)
  const { KokoroTTS } = await import(require.resolve('kokoro-js'))
  kokoro = await KokoroTTS.from_pretrained('onnx-community/Kokoro-82M-v1.0-ONNX', {
    dtype: 'q8',
    device: 'cpu',
  })
  engine = 'kokoro'
  log(`kokoro loaded in ${Date.now() - started} ms`)
}

let clipCounter = 0

async function synthesize(text, voice, speed) {
  if (engine === 'kokoro') {
    const file = path.join(tmpDir, `clip-${++clipCounter}.wav`)
    const audio = await kokoro.generate(text, { voice, speed })
    await audio.save(file)
    return { file }
  }
  return { say: text, rate: Math.round(175 * speed) }
}

// Each queued item is one utterance; it is split into sentences so the first
// sentence plays while the next one is synthesizing.
const queue = []
let currentItem = null
let currentChild = null
let running = false

function play(clip) {
  return new Promise((resolve) => {
    const child = clip.file
      ? spawn('afplay', [clip.file])
      : spawn('say', [...(sayVoice ? ['-v', sayVoice] : []), '-r', String(clip.rate), clip.say])
    currentChild = child
    child.on('exit', () => {
      if (clip.file) rmSync(clip.file, { force: true })
      if (currentChild === child) currentChild = null
      resolve()
    })
  })
}

function discard(clip) {
  if (clip?.file) rmSync(clip.file, { force: true })
}

async function drain() {
  if (running) return
  running = true
  while (queue.length) {
    const item = (currentItem = queue.shift())
    const { text, voice, speed } = item
    const sentences = splitSentences(text)
    let next = sentences.length ? synthesize(sentences[0], voice, speed) : null
    for (let i = 0; i < sentences.length && !item.cancelled; i++) {
      const clip = await next.catch((err) => {
        log('synthesis failed:', err.message)
        return null
      })
      next = i + 1 < sentences.length ? synthesize(sentences[i + 1], voice, speed) : null
      if (clip && !item.cancelled) await play(clip)
      else discard(clip)
    }
    if (next) next.then(discard, () => {})
    currentItem = null
  }
  running = false
}

// Without owner or speaker, stops everything. Otherwise stops only lines whose
// owner matches either one (speaker covers clients that send no owner).
function stop({ owner, speaker } = {}) {
  const all = !owner && !speaker
  const hit = (item) => all || item.owner === owner || item.owner === speaker
  const before = queue.length
  for (let i = queue.length - 1; i >= 0; i--) if (hit(queue[i])) queue.splice(i, 1)
  const cut = !!currentItem && !currentItem.cancelled && hit(currentItem)
  if (cut) {
    currentItem.cancelled = true
    currentChild?.kill('SIGTERM')
  }
  return { cut, dropped: before - queue.length }
}

function isKnownVoice(voice) {
  return engine !== 'kokoro' || voice in kokoro.voices
}

// Each speaker (a worktree) keeps the voice it was first given; new speakers
// take the first rotation voice not already in use.
function voiceFor(speaker) {
  if (!speaker || engine !== 'kokoro') return defaultVoice
  const prefs = readPrefs()
  const speakers = prefs.speakers ?? {}
  if (speakers[speaker]) return speakers[speaker]
  const taken = new Set(Object.values(speakers))
  const voice =
    VOICE_ROTATION.find((v) => !taken.has(v)) ?? VOICE_ROTATION[Object.keys(speakers).length % VOICE_ROTATION.length]
  writePrefs({ ...prefs, speakers: { ...speakers, [speaker]: voice } })
  log(`assigned voice ${voice} to ${speaker}`)
  return voice
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = ''
    req.on('data', (chunk) => (body += chunk))
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {})
      } catch (err) {
        reject(err)
      }
    })
  })
}

function send(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(payload))
}

/**
 * Local callers only (speak.mjs: Node fetch, JSON, no Origin). A web page in the user's browser could
 * otherwise POST to 127.0.0.1 and make the Mac speak or change prefs. Refuse anything browser-shaped
 * (an Origin or Sec-Fetch-Site header), a Host that isn't loopback (DNS rebinding), and a POST that
 * isn't JSON (blocks simple cross-site form posts).
 */
function refuse(req) {
  if (req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined) return 'browser requests are not accepted'
  const host = String(req.headers.host ?? '').replace(/:\d+$/, '')
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]') return 'loopback Host only'
  if (req.method === 'POST' && !String(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) return 'JSON only'
  return null
}

const server = createServer(async (req, res) => {
  const why = refuse(req)
  if (why) return send(res, 403, { error: why })
  const url = new URL(req.url, `http://${req.headers.host}`)
  try {
    if (req.method === 'GET' && url.pathname === '/health') {
      return send(res, 200, {
        ok: true,
        engine,
        voice: defaultVoice,
        speed: defaultSpeed,
        speakers: readPrefs().speakers ?? {},
        queued: queue.length,
        speaking: currentItem?.owner ?? null,
      })
    }
    if (req.method === 'POST' && url.pathname === '/speak') {
      const { text, speaker, owner, voice, speed = defaultSpeed, interrupt = false } = await readJson(req)
      if (!text?.trim()) return send(res, 400, { error: 'text is required' })
      if (!(speed >= 0.5 && speed <= 2)) return send(res, 400, { error: 'speed must be between 0.5 and 2' })
      if (voice && !isKnownVoice(voice)) return send(res, 400, { error: `unknown voice ${voice}` })
      const chosen = voice ?? voiceFor(speaker)
      const lineOwner = owner || speaker
      if (interrupt) stop({ owner: lineOwner })
      queue.push({ text: text.trim(), voice: chosen, speed, owner: lineOwner })
      log(`speak (${[speaker ?? '-', owner, chosen, `x${speed}`].filter(Boolean).join(' ')}): ${text.trim().slice(0, 120)}`)
      drain()
      return send(res, 202, { ok: true, voice: chosen, queued: queue.length })
    }
    if (req.method === 'POST' && url.pathname === '/prefs') {
      const { speed, speaker, voice } = await readJson(req)
      const next = readPrefs()
      if (speed !== undefined) {
        if (!(speed >= 0.5 && speed <= 2)) return send(res, 400, { error: 'speed must be between 0.5 and 2' })
        defaultSpeed = next.speed = speed
      }
      if (voice) {
        if (!isKnownVoice(voice)) return send(res, 400, { error: `unknown voice ${voice}` })
        if (speaker) next.speakers = { ...next.speakers, [speaker]: voice }
        else defaultVoice = next.voice = voice
      }
      writePrefs(next)
      log(`prefs saved: ${JSON.stringify(next)}`)
      return send(res, 200, { ok: true, ...next })
    }
    if (req.method === 'POST' && url.pathname === '/stop') {
      const { owner, speaker, reason } = await readJson(req)
      const result = stop({ owner, speaker })
      if (result.cut || result.dropped) {
        const who = owner || speaker ? [owner, speaker].filter(Boolean).join(' ') : 'all'
        log(`stop (${who}${reason ? `, ${reason}` : ''}): ${result.cut ? 'cut the current line' : 'current line untouched'}, dropped ${result.dropped} queued`)
      }
      return send(res, 200, { ok: true, ...result })
    }
    send(res, 404, { error: 'not found' })
  } catch (err) {
    send(res, 400, { error: err.message })
  }
})

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`[voice] port ${port} is already in use — is the voice server already running?`)
    process.exit(1)
  }
  throw err
})

/** Removes the pid file only when it is this server's (#570). */
function dropPidFile() {
  try {
    if (readFileSync(PID_FILE, 'utf8').trim() === String(process.pid)) rmSync(PID_FILE, { force: true })
  } catch {}
}
process.on('exit', dropPidFile)

function shutdown() {
  stop()
  rmSync(tmpDir, { recursive: true, force: true })
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)

if (requestedEngine === 'kokoro') {
  await loadKokoro().catch((err) => log('kokoro failed to load, using say:', err.message))
}
server.listen(port, '127.0.0.1', () => {
  try {
    mkdirSync(path.dirname(PID_FILE), { recursive: true })
    writeFileSync(PID_FILE, `${process.pid}\n`)
  } catch (err) {
    log(`could not write ${PID_FILE} (${err.message}); the stop hook will not run`)
  }
  log(`voice server on http://127.0.0.1:${port} (engine: ${engine}, voice: ${engine === 'kokoro' ? defaultVoice : sayVoice ?? 'system default'}, speed: ${defaultSpeed})`)
})
