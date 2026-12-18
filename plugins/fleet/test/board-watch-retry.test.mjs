// #381: one failed `gh api` call retries with backoff instead of ending the watch.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { errorLine, ghUpdatedSince, isOffline, withRetry } from '../skills/board/watch.mjs'

/** A fake `gh` on PATH that fails its first `fails` calls with `error`, then prints one issue page. */
function fakeGh(fails, error = 'error connecting to api.example.test') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-gh-'))
  const count = path.join(dir, 'count')
  fs.writeFileSync(count, '0')
  fs.writeFileSync(
    path.join(dir, 'gh'),
    `#!/bin/sh
n=$(cat "${count}"); n=$((n + 1)); echo "$n" > "${count}"
if [ "$n" -le ${fails} ]; then echo "${error}" >&2; exit 1; fi
echo '[[{"number":7,"updated_at":"2030-01-01T00:00:00Z"}]]'
`,
    { mode: 0o755 },
  )
  return { dir, calls: () => Number(fs.readFileSync(count, 'utf8')) }
}

async function withPath(dir, fn) {
  const old = process.env.PATH
  process.env.PATH = `${dir}${path.delimiter}${old}`
  try {
    return await fn()
  } finally {
    process.env.PATH = old
  }
}

const fast = (log = []) => ({ delays: [1, 2, 3], sleep: async (ms) => log.push(ms), log: () => {} })

test('a gh blip retries with backoff and the watch carries on', async () => {
  const gh = fakeGh(2, 'HTTP 502: Bad Gateway')
  const waits = []
  const items = await withPath(gh.dir, () =>
    withRetry(() => ghUpdatedSince('o/r', '2030-01-01T00:00:00Z'), fast(waits)),
  )
  assert.deepEqual(items, [{ number: 7, updated_at: '2030-01-01T00:00:00Z' }])
  assert.equal(gh.calls(), 3)
  assert.deepEqual(waits, [1, 2])
})

test('repeated failures give up with a message naming the error', async () => {
  const gh = fakeGh(99, 'HTTP 502: Bad Gateway')
  const logged = []
  await assert.rejects(
    withPath(gh.dir, () =>
      withRetry(() => ghUpdatedSince('o/r', '2030-01-01T00:00:00Z'), {
        ...fast(),
        max: 4,
        log: (l) => logged.push(l),
      }),
    ),
    /gave up after 4 failed polls in a row; last error: HTTP 502: Bad Gateway/,
  )
  assert.equal(gh.calls(), 4)
  assert.equal(logged.length, 3)
  assert.match(logged[0], /poll failed \(1\/4\): HTTP 502/)
})

test('the last delay repeats and a success resets the count', async () => {
  const waits = []
  let n = 0
  const flaky = async () => {
    if (++n % 5) throw new Error('boom')
    return n
  }
  // Four failures, then a success, twice over: never five in a row, so it never gives up.
  assert.equal(await withRetry(flaky, { ...fast(waits), max: 5 }), 5)
  assert.equal(await withRetry(flaky, { ...fast(waits), max: 5 }), 10)
  assert.deepEqual(waits, [1, 2, 3, 3, 1, 2, 3, 3])
})

test('errorLine prefers gh stderr, then the message', () => {
  assert.equal(
    errorLine({ stderr: '\nerror connecting\nmore', message: 'Command failed' }),
    'error connecting',
  )
  assert.equal(errorLine(new Error('boom')), 'boom')
})

// #486: a network outage of any length never ends the watch; it waits at the longest delay and carries on.
test('no network never gives up, logs sparingly, and says when it is back', async () => {
  const gh = fakeGh(40)
  const waits = []
  const logged = []
  const items = await withPath(gh.dir, () =>
    withRetry(() => ghUpdatedSince('o/r', '2030-01-01T00:00:00Z'), {
      ...fast(waits),
      max: 4,
      log: (l) => logged.push(l),
    }),
  )
  assert.deepEqual(items, [{ number: 7, updated_at: '2030-01-01T00:00:00Z' }])
  assert.equal(gh.calls(), 41)
  assert.deepEqual(waits.slice(0, 4), [1, 2, 3, 3])
  assert.equal(waits.length, 40)
  // The first failure, every 15th, then the recovery.
  assert.equal(logged.length, 4)
  assert.match(logged[0], /offline \(1 failed polls\): error connecting to api\.example\.test/)
  assert.match(logged.at(-1), /back online after 40 failed polls/)
})

test('an outage between real errors does not count toward giving up', async () => {
  const seq = ['502', 'offline', 'offline', '502', 'offline', 'ok']
  let i = 0
  const fn = async () => {
    const step = seq[i++]
    if (step === 'ok') return 'done'
    throw Object.assign(new Error('Command failed'), {
      stderr: step === '502' ? 'HTTP 502' : 'error connecting to api.github.com',
    })
  }
  assert.equal(await withRetry(fn, { ...fast(), max: 3 }), 'done')
})

test('isOffline names connection failures, not GitHub answers', () => {
  for (const t of [
    'error connecting to api.github.com',
    'dial tcp: lookup api.github.com: no such host',
    'read: connection reset by peer',
    'net/http: TLS handshake timeout',
  ])
    assert.ok(isOffline({ stderr: t }), t)
  assert.ok(isOffline(Object.assign(new Error('getaddrinfo'), { code: 'ENOTFOUND' })))
  for (const t of ['HTTP 502: Bad Gateway', 'HTTP 404: Not Found', 'boom'])
    assert.ok(!isOffline({ stderr: t }), t)
})
