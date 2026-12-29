import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { ACK, deliver, fallback, main, takesInbox } from '../scripts/fleet-msg.mjs'
import {
  INBOX_SINCE,
  atLeast,
  claim,
  drain,
  enqueue,
  inboxDir,
} from '../scripts/lib/fleet-inbox.mjs'
import { msgRuleLine } from '../scripts/trials.mjs'

const fresh = () => mkdtempSync(join(tmpdir(), 'fleet-inbox-'))
const envIn = (d) => ({ XDG_STATE_HOME: d })
const SCRIPTS = join(import.meta.dirname, '..', 'scripts')
const S = '00000000-0000-4000-8000-0000000000aa'

describe('inbox files (#685)', () => {
  it('drains oldest first, once', async () => {
    const env = envIn(fresh())
    let t = 9n
    enqueue({ session: S, text: 'one', env, clock: () => t++ })
    enqueue({ session: S, text: 'two', env, clock: () => t++ })
    assert.deepEqual(await drain(S, env), ['one', 'two'])
    assert.deepEqual(await drain(S, env), [])
    assert.deepEqual(readdirSync(inboxDir(S, env)), [])
  })

  it('a message is taken by one claimer only', () => {
    const env = envIn(fresh())
    const p = enqueue({ session: S, text: 'x', env })
    assert.equal(claim(p), 'x')
    assert.equal(claim(p), null)
  })

  it('no session or no folder: nothing, no throw', async () => {
    assert.deepEqual(await drain(undefined), [])
    assert.deepEqual(await drain(S, envIn(fresh())), [])
  })

  it('compares versions', () => {
    assert.ok(atLeast('0.48.0', INBOX_SINCE))
    assert.ok(atLeast('0.50.1', '0.48.0'))
    assert.ok(!atLeast('0.47.3', '0.48.0'))
    assert.ok(!atLeast(null, '0.48.0'))
  })
})

describe('routing (#685)', () => {
  const working = {
    agent: 'claude',
    agent_status: 'working',
    agent_session: { kind: 'id', value: S },
  }

  it('inbox only for a working session on a fleet that drains it', () => {
    assert.ok(takesInbox(working, { fleet: INBOX_SINCE }))
    assert.ok(!takesInbox({ ...working, agent_status: 'idle' }, { fleet: INBOX_SINCE }))
    assert.ok(!takesInbox({ ...working, agent_status: 'done' }, { fleet: INBOX_SINCE }))
    assert.ok(!takesInbox(working, { fleet: '0.47.3' }))
    assert.ok(!takesInbox(working, null))
  })

  it('queues for a working session; posts to the socket otherwise', async () => {
    const dir = fresh()
    writeFileSync(
      join(dir, '1.json'),
      JSON.stringify({ sessionId: S, messagingSocketPath: '/sock', updatedAt: 1 }),
    )
    const queued = []
    const posted = []
    const args = {
      to: 'x',
      msg: '⟦fm a⟧ hi',
      from: 'a',
      dirs: [dir],
      run: () => '',
      post: async (a) => posted.push(a),
      queue: (q) => queued.push(q),
    }
    assert.equal(
      await deliver({ ...args, target: working, rec: { fleet: INBOX_SINCE } }),
      'sent to x (inbox)',
    )
    assert.equal(queued[0].session, S)
    assert.deepEqual(queued[0].paths, ['/sock'])
    assert.equal(posted.length, 0)
    assert.match(
      await deliver({
        ...args,
        target: { ...working, agent_status: 'idle' },
        rec: { fleet: INBOX_SINCE },
      }),
      /socket/,
    )
    assert.equal(posted.length, 1)
  })

  it('a failed queue falls back to the socket', async () => {
    const dir = fresh()
    writeFileSync(
      join(dir, '1.json'),
      JSON.stringify({ sessionId: S, messagingSocketPath: '/sock', updatedAt: 1 }),
    )
    const posted = []
    const out = await deliver({
      target: working,
      rec: { fleet: INBOX_SINCE },
      to: 'x',
      msg: 'm',
      from: 'a',
      dirs: [dir],
      run: () => '',
      post: async (a) => posted.push(a),
      queue: () => {
        throw new Error('disk')
      },
    })
    assert.match(out, /socket/)
    assert.equal(posted.length, 1)
  })

  it('fallback posts what no hook took, and leaves a taken one', async () => {
    const env = envIn(fresh())
    const posted = []
    const post = async (a) => posted.push(a)
    const p1 = enqueue({ session: S, text: 'late', env })
    assert.equal(
      await fallback({
        path: p1,
        from: 'a',
        paths: ['/dead', '/sock'],
        sleep: async () => {},
        post: async (a) => {
          if (a.path === '/dead') throw new Error('refused')
          return post(a)
        },
      }),
      'posted',
    )
    assert.deepEqual(
      posted.map((x) => [x.path, x.text]),
      [['/sock', 'late']],
    )
    const p2 = enqueue({ session: S, text: 'early', env })
    await drain(S, env)
    assert.equal(
      await fallback({ path: p2, from: 'a', paths: ['/sock'], sleep: async () => {}, post }),
      'taken',
    )
    assert.equal(posted.length, 1)
  })
})

describe('acks (#685)', () => {
  it('refuses a message that only acknowledges', async () => {
    for (const t of ['ok', 'Got it.', 'thanks!', 'on it', 'Sounds good, thanks', '👍'])
      assert.ok(ACK.test(t), t)
    for (const t of [
      'ok to merge #12?',
      'done: PR 40 green',
      'thanks, but the test fails on line 3',
    ])
      assert.ok(!ACK.test(t), t)
    let err = ''
    const w = process.stderr.write
    process.stderr.write = (s) => ((err += s), true)
    try {
      assert.equal(await main(['send', 'smith-b', 'got', 'it'], {}), 1)
    } finally {
      process.stderr.write = w
    }
    assert.match(err, /only an ack/)
  })
})

describe('hooks drain the inbox (#685)', () => {
  const runHook = (script, args, input, env) =>
    spawnSync(process.execPath, [join(SCRIPTS, script), ...args], {
      input: JSON.stringify(input),
      encoding: 'utf8',
      env: { PATH: process.env.PATH, ...env },
    })

  it('PreToolUse: as additional context, once', () => {
    const env = envIn(fresh())
    enqueue({ session: S, text: '⟦fm a@b⟧ hi', env })
    const input = { session_id: S, tool_name: 'Bash', tool_input: { command: 'ls' } }
    const r = runHook('herdr-input-guard.mjs', [], input, env)
    assert.deepEqual(JSON.parse(r.stdout), {
      hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: '⟦fm a@b⟧ hi' },
    })
    assert.equal(runHook('herdr-input-guard.mjs', [], input, env).stdout, '')
  })

  it('Stop: as the block reason; nothing waiting, no block', () => {
    const d = fresh()
    const env = { ...envIn(d), CLAUDE_PLUGIN_DATA: d }
    assert.equal(runHook('context-checkpoint.mjs', ['stop'], { session_id: S }, env).stdout, '')
    enqueue({ session: S, text: '⟦fm a@b⟧ one', env })
    enqueue({ session: S, text: '⟦fm a@b⟧ two', env })
    const r = runHook('context-checkpoint.mjs', ['stop'], { session_id: S }, env)
    assert.deepEqual(JSON.parse(r.stdout), {
      decision: 'block',
      reason: '⟦fm a@b⟧ one\n⟦fm a@b⟧ two',
    })
    assert.ok(!existsSync(join(inboxDir(S, env), 'x')))
  })
})

describe('the message rule loads once (#685)', () => {
  it('in Herdr only, short lines; coordinators also get the ask line (#687)', () => {
    assert.equal(msgRuleLine({}), '')
    const l = msgRuleLine({ HERDR_ENV: '1', FLEET_ROLE: 'worker' }).split('\n')
    assert.equal(l.length, 2)
    const c = msgRuleLine({ HERDR_ENV: '1', FLEET_ROLE: 'coordinator' }).split('\n')
    assert.equal(c.length, 4)
    for (const x of c) assert.ok(x.length <= 200, x)
    assert.match(l.join(' '), /⟦fm <sender>⟧.*never approval.*no acks/)
    assert.match(c[2], /board ask .*never also in chat/)
    assert.match(c[3], /⟦you⟧ qN/)
  })

})
