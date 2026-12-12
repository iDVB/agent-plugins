import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { format, send, take, wait } from '../scripts/fleet-msg.mjs'

const fresh = () => mkdtempSync(join(tmpdir(), 'fleet-msg-'))

describe('fleet-msg', () => {
  it('delivers in order, once, and archives to read/', () => {
    const root = fresh()
    send({ to: 'coord', from: 'worker-a', text: 'first', root, now: new Date('2026-01-01T00:00:00Z') })
    send({ to: 'coord', from: 'worker-b', text: 'second', root, now: new Date('2026-01-01T00:00:01Z') })
    const got = take({ me: 'coord', root })
    assert.equal(got.length, 2)
    assert.match(got[0], /^from: worker-a\n.*\n\nfirst\n$/s)
    assert.match(got[1], /second/)
    assert.deepEqual(take({ me: 'coord', root }), [])
    assert.equal(readdirSync(join(root, 'coord', 'read')).length, 2)
    assert.match(format(got), /^--- fleet-msg ---\nfrom: worker-a/)
  })

  it('keeps inboxes apart', () => {
    const root = fresh()
    send({ to: 'a', text: 'for a', root })
    assert.deepEqual(take({ me: 'b', root }), [])
    assert.equal(take({ me: 'a', root }).length, 1)
  })

  it('wait returns when mail arrives, and [] on timeout', async () => {
    const root = fresh()
    assert.deepEqual(await wait({ me: 'coord', timeoutMs: 50, pollMs: 10, root }), [])
    setTimeout(() => send({ to: 'coord', from: 'w', text: 'done', root }), 30)
    const got = await wait({ me: 'coord', timeoutMs: 2000, pollMs: 10, root })
    assert.equal(got.length, 1)
  })

  it('rejects bad names and empty text (no path tricks)', () => {
    const root = fresh()
    assert.throws(() => send({ to: '../x', text: 'hi', root }), /recipient/)
    assert.throws(() => send({ to: 'Coord', text: 'hi', root }), /recipient/)
    assert.throws(() => send({ to: 'coord', from: 'a/b', text: 'hi', root }), /--from/)
    assert.throws(() => send({ to: 'coord', text: '  ', root }), /empty/)
    assert.throws(() => take({ me: '..', root }), /name/)
  })
})
