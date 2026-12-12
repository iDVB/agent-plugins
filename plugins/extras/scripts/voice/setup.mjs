#!/usr/bin/env node
// Installs kokoro-js into ~/.cache/fleet-voice (outside the workspace, so the
// ~500 MB ONNX runtime never enters the monorepo lockfile) and downloads the model.

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

import { RUNTIME_DIR } from './lib.mjs'

const manifest = path.join(RUNTIME_DIR, 'package.json')
mkdirSync(RUNTIME_DIR, { recursive: true })
if (!existsSync(manifest)) {
  writeFileSync(manifest, JSON.stringify({ name: 'fleet-voice-runtime', private: true }, null, 2))
}

console.log(`Installing kokoro-js into ${RUNTIME_DIR}`)
execFileSync('npm', ['install', '--no-audit', '--no-fund', 'kokoro-js@^1.2.1'], {
  cwd: RUNTIME_DIR,
  stdio: 'inherit',
})

console.log('Downloading the Kokoro model (first run only)')
const require = createRequire(manifest)
const { KokoroTTS } = await import(require.resolve('kokoro-js'))
await KokoroTTS.from_pretrained('onnx-community/Kokoro-82M-v1.0-ONNX', { dtype: 'q8', device: 'cpu' })
console.log('Ready. Start the server with: node scripts/voice/server.mjs')
