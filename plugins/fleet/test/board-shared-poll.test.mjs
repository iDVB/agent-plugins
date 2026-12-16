// #462: one GitHub poller per machine, and a rate limit pauses every poller instead of ending the watch.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import {
  RATE_LIMIT_STEPS_MS,
  RateLimited,
  isRateLimit,
  readPause,
  retryAfterMs,
  shared,
  sharedDir,
} from '../skills/board/lib/shared-poll.mjs'
import { sharedUpdatedSince, withRetry } from '../skills/board/watch.mjs'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'shared-poll-'))
const limited = () =>
  Object.assign(new Error('gh: API rate limit exceeded for user (HTTP 403)'), { status: 403 })

test('sharedDir is machine-wide under the state folder', () => {
  assert.equal(sharedDir({ XDG_STATE_HOME: '/s' }, '/h'), '/s/fleet/board')
  assert.equal(sharedDir({}, '/h'), '/h/.local/state/fleet/board')
})

test('rate limits are recognised; other 403s are not', () => {
  assert.ok(isRateLimit(limited()))
  assert.ok(isRateLimit({ status: 429, message: '' }))
  assert.ok(isRateLimit({ message: 'You have exceeded a secondary rate limit' }))
  assert.ok(!isRateLimit({ status: 403, message: 'Resource not accessible by integration' }))
  assert.equal(retryAfterMs({ message: 'Retry-After: 30' }), 30_000)
  assert.equal(retryAfterMs(limited()), null)
})

test('a second caller within the ttl reads the snapshot, not GitHub', async () => {
  const dir = tmp()
  let calls = 0
  const fetch = async () => ++calls
  const a = await shared('k', { dir, ttlMs: 60_000, fetch, now: () => 1000 })
  const b = await shared('k', { dir, ttlMs: 60_000, fetch, now: () => 30_000 })
  assert.equal(calls, 1)
  assert.deepEqual([a.value, b.value, b.at], [1, 1, 1000])
  await shared('k', { dir, ttlMs: 60_000, fetch, now: () => 70_000 })
  assert.equal(calls, 2)
})

test('a copy whose window cannot answer the caller is fetched again', async () => {
  const dir = tmp()
  let calls = 0
  const fetch = async () => ({ start: ++calls })
  await shared('k', { dir, ttlMs: 60_000, fetch, now: () => 0 })
  await shared('k', { dir, ttlMs: 60_000, fetch, accept: (v) => v.start > 1, now: () => 1 })
  assert.equal(calls, 2)
})

test('another poller holding the lock: use the stale copy rather than call GitHub', async () => {
  const dir = tmp()
  await shared('k', { dir, ttlMs: 10, fetch: async () => 'old', now: () => 0 })
  fs.writeFileSync(path.join(dir, 'k.json.lock'), String(100_000))
  const r = await shared('k', { dir, ttlMs: 10, fetch: async () => 'new', now: () => 100_500 })
  assert.equal(r.value, 'old')
  assert.ok(fs.existsSync(path.join(dir, 'k.json.lock')), "the other poller's lock is left alone")
})

test('a rate limit pauses every poller on the machine, growing 1 → 2 → … → 15 minutes', async () => {
  const dir = tmp()
  const fail = async () => {
    throw limited()
  }
  await assert.rejects(shared('k', { dir, ttlMs: 1, fetch: fail, now: () => 0 }), RateLimited)
  assert.equal(readPause(dir, 0).until, RATE_LIMIT_STEPS_MS[0])
  // During the pause nobody calls GitHub, even for another key.
  let called = false
  await assert.rejects(
    shared('other', { dir, ttlMs: 1, fetch: async () => (called = true), now: () => 10 }),
    RateLimited,
  )
  assert.equal(called, false)
  let t = RATE_LIMIT_STEPS_MS[0]
  for (let i = 1; i < 7; i++) {
    await assert.rejects(shared('k', { dir, ttlMs: 1, fetch: fail, now: () => t }), RateLimited)
    const p = readPause(dir, t)
    assert.equal(p.until - t, RATE_LIMIT_STEPS_MS[Math.min(i, RATE_LIMIT_STEPS_MS.length - 1)])
    t = p.until
  }
})

test('during a pause a cached copy is still served, however old', async () => {
  const dir = tmp()
  await shared('k', { dir, ttlMs: 1, fetch: async () => 'cached', now: () => 0 })
  await assert.rejects(
    shared('other', {
      dir,
      ttlMs: 1,
      fetch: async () => {
        throw limited()
      },
      now: () => 5,
    }),
    RateLimited,
  )
  const r = await shared('k', { dir, ttlMs: 1, fetch: async () => 'fresh', now: () => 10 })
  assert.equal(r.value, 'cached')
})

test('the watch waits out a rate limit without counting it as a failure', async () => {
  const waits = []
  const logs = []
  let n = 0
  const fn = async () => {
    n++
    if (n <= 8) throw new RateLimited(1000 + n * 60_000)
    return 'ok'
  }
  const out = await withRetry(fn, {
    max: 2,
    sleep: async (ms) => waits.push(ms),
    log: (l) => logs.push(l),
    now: () => 1000,
  })
  assert.equal(out, 'ok')
  assert.equal(waits.length, 8)
  assert.equal(waits[0], 60_000)
  assert.ok(logs[0].includes('rate limit'))
})

test('watches share one issue list and filter it to their own since', async () => {
  const dir = tmp()
  let calls = 0
  const items = [
    { number: 1, updated_at: '2030-01-01T00:10:00.000Z' },
    { number: 2, updated_at: '2030-01-01T00:50:00.000Z' },
  ]
  const fetch = (repo, since) => {
    calls++
    assert.equal(since, '2030-01-01T00:00:00.000Z')
    return items
  }
  const now = () => Date.parse('2030-01-01T01:00:00Z')
  const a = await sharedUpdatedSince('o/r', '2030-01-01T00:55:00.000Z', {
    dir,
    ttlMs: 60_000,
    fetch,
    now,
  })
  const b = await sharedUpdatedSince('o/r', '2030-01-01T00:30:00.000Z', {
    dir,
    ttlMs: 60_000,
    fetch,
    now,
  })
  assert.equal(calls, 1)
  assert.deepEqual(a.items, [])
  assert.deepEqual(
    b.items.map((i) => i.number),
    [2],
  )
  assert.equal(b.at, now())
})
