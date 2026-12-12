import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import { decide, pendingInboxes, whoAmI } from '../scripts/fleet-msg-hook.mjs'
import { send, sendSocket, socketFor } from '../scripts/fleet-msg.mjs'

const HOOK = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'fleet-msg-hook.mjs')
const fresh = () => mkdtempSync(join(tmpdir(), 'fleet-msg-hook-'))
const noLookup = () => {
  throw new Error('lookup should not run')
}

describe('fleet-msg-hook', () => {
  it('says nothing and does no lookup when no inbox has mail', () => {
    const root = fresh()
    send({ to: 'other', text: 'x', root })
    mkdirSync(join(root, 'me', 'read'), { recursive: true })
    const env = { FLEET_INBOX_DIR: root, HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p1' }
    assert.equal(decide({ input: { hook_event_name: 'Stop' }, env: { FLEET_INBOX_DIR: fresh() }, lookup: noLookup }), undefined)
    assert.deepEqual(pendingInboxes(root), ['other'])
    assert.equal(decide({ input: { hook_event_name: 'Stop' }, env, lookup: () => 'me' }), undefined)
  })

  it('Stop blocks with the mail as the reason, once', () => {
    const root = fresh()
    send({ to: 'me', from: 'coord', text: 'please rebase', root })
    const env = { FLEET_INBOX_DIR: root, HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p1' }
    const out = decide({ input: { hook_event_name: 'Stop', stop_hook_active: true }, env, lookup: () => 'me' })
    assert.equal(out.decision, 'block')
    assert.match(out.reason, /not from the human/)
    assert.match(out.reason, /from: coord[\s\S]*please rebase/)
    assert.equal(decide({ input: { hook_event_name: 'Stop' }, env, lookup: () => 'me' }), undefined)
  })

  it('UserPromptSubmit adds the mail as context; other events are ignored', () => {
    const root = fresh()
    send({ to: 'me', text: 'hi', root })
    const env = { FLEET_INBOX_DIR: root, FLEET_AGENT_NAME: 'me' }
    assert.equal(decide({ input: { hook_event_name: 'PreToolUse' }, env, lookup: noLookup }), undefined)
    const out = decide({ input: { hook_event_name: 'UserPromptSubmit' }, env, lookup: noLookup })
    assert.equal(out.hookSpecificOutput.hookEventName, 'UserPromptSubmit')
    assert.match(out.hookSpecificOutput.additionalContext, /--- fleet-msg ---/)
  })

  it('whoAmI: env name, else Herdr name, else nothing', () => {
    assert.equal(whoAmI({ FLEET_AGENT_NAME: 'abc' }, noLookup), 'abc')
    assert.equal(whoAmI({}, noLookup), undefined)
    assert.equal(whoAmI({ HERDR_ENV: '1', HERDR_PANE_ID: 'p' }, () => 'msg-hook'), 'msg-hook')
    assert.equal(whoAmI({ HERDR_ENV: '1', HERDR_PANE_ID: 'p' }, () => 'Bad Name'), undefined)
    assert.equal(whoAmI({ HERDR_ENV: '1', HERDR_PANE_ID: 'p' }, () => { throw new Error('no herdr') }), undefined)
  })

  it('runs with an empty environment and bad stdin, exit 0, no output', () => {
    for (const input of ['', 'not json', '{"hook_event_name":"Stop"}']) {
      const out = execFileSync(process.execPath, [HOOK], { input, env: {}, encoding: 'utf8' })
      assert.equal(out, '')
    }
  })
})

describe('fleet-msg send --socket (experimental)', () => {
  it('finds the socket from the Herdr session id', () => {
    const dir = fresh()
    writeFileSync(join(dir, '123.json'), JSON.stringify({ sessionId: 'abc', messagingSocketPath: '/tmp/x.sock' }))
    writeFileSync(join(dir, '124.json'), '{partial')
    writeFileSync(join(dir, '123.deadbeef.key'), 'not read')
    assert.equal(socketFor({ to: 'coord', herdrSession: () => 'abc', dirs: [dir, join(dir, 'missing')] }), '/tmp/x.sock')
    assert.equal(socketFor({ to: 'coord', herdrSession: () => 'zzz', dirs: [dir] }), undefined)
    assert.equal(socketFor({ to: 'coord', herdrSession: () => { throw new Error('x') }, dirs: [dir] }), undefined)
  })

  it('writes one user line naming the sender; false when nothing listens', async () => {
    const path = join(fresh(), 's.sock')
    let got = ''
    const server = createServer((c) => c.on('data', (d) => (got += d)))
    await new Promise((r) => server.listen(path, r))
    assert.equal(await sendSocket({ path, from: 'worker-a', text: 'done\n' }), true)
    await new Promise((r) => setTimeout(r, 50))
    server.close()
    const msg = JSON.parse(got.trim())
    assert.equal(msg.type, 'user')
    assert.match(msg.message.content, /^fleet-msg from worker-a .*not verified[\s\S]*\n\ndone$/)
    assert.equal(await sendSocket({ path: join(fresh(), 'none.sock'), text: 'x' }), false)
  })
})
