// #381: one failed `gh api` call retries with backoff instead of ending the watch.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { errorLine, ghUpdatedSince, withRetry } from '../skills/board/watch.mjs'

/** A fake `gh` on PATH that fails its first `fails` calls with a connection error, then prints one issue page. */
function fakeGh(fails) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-gh-'))
  const count = path.join(dir, 'count')
  fs.writeFileSync(count, '0')
  fs.writeFileSync(
    path.join(dir, 'gh'),
    `#!/bin/sh
n=$(cat "${count}"); n=$((n + 1)); echo "$n" > "${count}"
if [ "$n" -le ${fails} ]; then echo "error connecting to api.example.test" >&2; exit 1; fi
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
  const gh = fakeGh(2)
  const waits = []
  const items = await withPath(gh.dir, () =>
    withRetry(() => ghUpdatedSince('o/r', '2030-01-01T00:00:00Z'), fast(waits)),
  )
  assert.deepEqual(items, [{ number: 7, updated_at: '2030-01-01T00:00:00Z' }])
  assert.equal(gh.calls(), 3)
  assert.deepEqual(waits, [1, 2])
})

test('repeated failures give up with a message naming the error', async () => {
  const gh = fakeGh(99)
  const logged = []
  await assert.rejects(
    withPath(gh.dir, () =>
      withRetry(() => ghUpdatedSince('o/r', '2030-01-01T00:00:00Z'), {
        ...fast(),
        max: 4,
        log: (l) => logged.push(l),
      }),
    ),
    /gave up after 4 failed polls in a row; last error: error connecting to api\.example\.test/,
  )
  assert.equal(gh.calls(), 4)
  assert.equal(logged.length, 3)
  assert.match(logged[0], /poll failed \(1\/4\): error connecting/)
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
