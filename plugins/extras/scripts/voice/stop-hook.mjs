#!/usr/bin/env node
// Claude Code UserPromptSubmit hook: silences only the speech queued by the
// session that received the prompt. Background-task notices are ignored.
// Always exits 0 so a missing server never blocks a prompt.

import { ownerId, serverUrl, speakerName } from './lib.mjs'

let input = ''
for await (const chunk of process.stdin) input += chunk

let prompt = ''
try {
  prompt = JSON.parse(input).prompt ?? ''
} catch {}

if (!prompt.startsWith('<task-notification>')) {
  await fetch(`${serverUrl()}/stop`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ owner: ownerId(), speaker: speakerName(), reason: 'new prompt' }),
    signal: AbortSignal.timeout(300),
  }).catch(() => {})
}
