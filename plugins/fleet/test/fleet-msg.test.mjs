import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import {
  MAX_TEXT,
  envelope,
  findSockets,
  main,
  postSocket,
  route,
  selftest,
  send,
} from '../scripts/fleet-msg.mjs'

const fresh = () => mkdtempSync(join(tmpdir(), 'fleet-msg-'))

const agent = (o) => ({
  result: { agent: { agent: 'claude', agent_status: 'idle', focused: false, ...o } },
})

/** Fake run(): herdr agent get/list and codex queue calls are recorded. */
function fakeRun({ target, list = [] }) {
  const calls = []
  const run = (cmd, args) => {
    calls.push([cmd, ...args])
    if (cmd === 'herdr' && args[1] === 'get') {
      if (!target) throw Object.assign(new Error('nope'), { stderr: 'no such agent' })
      return JSON.stringify(target)
    }
    if (cmd === 'herdr' && args[1] === 'list') return JSON.stringify({ result: { agents: list } })
    return ''
  }
  return { run, calls }
}

function session(dir, file, rec) {
  writeFileSync(join(dir, file), JSON.stringify(rec))
}

describe('route and envelope', () => {
  it('routes by harness', () => {
    assert.equal(route('claude'), 'claude')
    assert.equal(route('codex'), 'codex')
    assert.equal(route('gemini'), 'other')
    assert.equal(route(undefined), 'other')
  })

  it('names the sender and the reply command, short', () => {
    const e = envelope({ from: 'smith-a', fromHarness: 'codex', toHarness: 'claude' })
    assert.match(e, /from smith-a \(codex\)/)
    assert.match(e, /fleet-msg send smith-a/)
    assert.doesNotMatch(e, /SendMessage/)
    assert.ok(e.split(/\s+/).length <= 25)
    assert.match(
      envelope({ from: 'a', fromHarness: 'claude', toHarness: 'claude', claudeName: 'Smith work' }),
      /SendMessage to "Smith work"/,
    )
    // no Claude session name known: no SendMessage hint (the Herdr name may not be one)
    assert.doesNotMatch(
      envelope({ from: 'a', fromHarness: 'claude', toHarness: 'claude' }),
      /SendMessage/,
    )
  })

  it('gives no reply command when the sender has no name', () => {
    const e = envelope({ fromHarness: 'codex', toHarness: 'claude' })
    assert.doesNotMatch(e, /fleet-msg send/)
    assert.doesNotMatch(e, /unknown/)
  })
})

describe('registry lookup', () => {
  it('picks by session id, then by name, ignores .key files, newest first', () => {
    const dir = fresh()
    session(dir, '100.json', {
      sessionId: 's1',
      name: 'smith-b',
      messagingSocketPath: '/s/100',
      updatedAt: 1,
    })
    session(dir, '200.json', {
      sessionId: 's2',
      name: 'smith-a',
      messagingSocketPath: '/s/200',
      updatedAt: 2,
    })
    session(dir, '300.json', {
      sessionId: 's3',
      name: 'smith-a',
      messagingSocketPath: '/s/300',
      updatedAt: 3,
    })
    writeFileSync(join(dir, '100.key'), 'SECRET')
    writeFileSync(join(dir, '400.json.key'), '{"sessionId":"s9","messagingSocketPath":"/s/key"}')
    assert.deepEqual(findSockets({ id: 's1', name: 'smith-a', dirs: [dir] }), ['/s/100'])
    // two sessions named smith-a: names aren't unique, so no guess
    assert.deepEqual(findSockets({ id: 'none', name: 'smith-a', cwd: '/w', dirs: [dir] }), [])
    assert.deepEqual(findSockets({ id: 's9', dirs: [dir] }), [])
    assert.deepEqual(findSockets({ id: 's1', dirs: ['/does/not/exist'] }), [])
  })

  it('falls back by name only for exactly one match in the same folder', () => {
    const dir = fresh()
    session(dir, '1.json', {
      sessionId: 'a',
      name: 'smith-b',
      cwd: '/w',
      messagingSocketPath: '/s/1',
    })
    assert.deepEqual(findSockets({ id: 'gone', name: 'smith-b', cwd: '/w', dirs: [dir] }), ['/s/1'])
    assert.deepEqual(findSockets({ id: 'gone', name: 'smith-b', cwd: '/other', dirs: [dir] }), [])
    assert.deepEqual(findSockets({ id: 'gone', name: 'smith-b', dirs: [dir] }), [])
  })
})

describe('claude route', () => {
  it('delivers exactly one line of the probe shape to the socket', async () => {
    const dir = fresh()
    const sock = join(dir, 't.sock')
    const got = []
    const server = createServer((c) => c.on('data', (d) => got.push(d.toString())))
    await new Promise((r) => server.listen(sock, r))
    session(dir, '1.json', { sessionId: 'sess-1', messagingSocketPath: sock, updatedAt: 1 })
    const { run } = fakeRun({ target: agent({ agent_session: { kind: 'id', value: 'sess-1' } }) })
    const out = await send({
      to: 'smith-b',
      from: 'smith-a',
      text: 'hello',
      run,
      dirs: [dir],
      post: (a) => postSocket({ ...a, holdMs: 20 }),
    })
    server.close()
    assert.match(out, /claude socket/)
    assert.equal(got.join('').split('\n').filter(Boolean).length, 1)
    const line = JSON.parse(got.join(''))
    assert.equal(line.type, 'user')
    assert.equal(line.from, 'smith-a')
    assert.equal(line.message.role, 'user')
    assert.match(line.message.content, /^\[fleet-msg from smith-a.*\]\nhello$/s)
  })

  it('falls through a dead socket; exit 3 when none connect or no record', async () => {
    const dir = fresh()
    session(dir, '1.json', { sessionId: 'x', messagingSocketPath: '/old', updatedAt: 1 })
    session(dir, '2.json', { sessionId: 'x', messagingSocketPath: '/new', updatedAt: 2 })
    const { run } = fakeRun({ target: agent({ agent_session: { kind: 'id', value: 'x' } }) })
    const tried = []
    const post = async ({ path }) => {
      tried.push(path)
      if (path === '/new') throw Object.assign(new Error('x'), { code: 'ECONNREFUSED' })
    }
    assert.match(
      await send({ to: 'smith-b', from: 'a', text: 'hi', run, dirs: [dir], post }),
      /sent/,
    )
    assert.deepEqual(tried, ['/new', '/old'])
    const dead = async () => {
      throw Object.assign(new Error('x'), { code: 'ECONNREFUSED' })
    }
    await assert.rejects(
      send({ to: 'smith-b', from: 'a', text: 'hi', run, dirs: [dir], post: dead }),
      { code: 3 },
    )
    await assert.rejects(
      send({ to: 'smith-b', from: 'a', text: 'hi', run, dirs: [fresh()], post }),
      { code: 3 },
    )
  })
})

describe('codex route', () => {
  it('runs codex queue with the thread id and the message', async () => {
    const { run, calls } = fakeRun({
      target: agent({ agent: 'codex', agent_session: { kind: 'id', value: 'th-1' } }),
    })
    await send({ to: 'smith-c', from: 'smith-a', text: 'do it', run })
    const c = calls.find((x) => x[0] === 'codex')
    assert.deepEqual(c.slice(0, 4), ['codex', 'queue', '--thread', 'th-1'])
    assert.equal(c[4], '--message')
    assert.match(c[5], /\n do it$|\ndo it$/)
    assert.ok(!c.includes('--resume'))
  })

  it('exit 3 with no session id yet, and when codex fails', async () => {
    const none = fakeRun({ target: agent({ agent: 'codex' }) })
    await assert.rejects(send({ to: 'smith-c', from: 'a', text: 'x', run: none.run }), {
      code: 3,
      message: /needs one prompt first/,
    })
    const bad = (cmd, args) => {
      if (cmd === 'codex') throw Object.assign(new Error('boom'), { stderr: 'daemon off' })
      return fakeRun({
        target: agent({ agent: 'codex', agent_session: { kind: 'id', value: 't' } }),
      }).run(cmd, args)
    }
    await assert.rejects(send({ to: 'smith-c', from: 'a', text: 'x', run: bad }), {
      code: 3,
      message: /daemon off/,
    })
  })
})

describe('other harness', () => {
  it('exit 2 by default', async () => {
    const { run } = fakeRun({ target: agent({ agent: 'gemini' }) })
    await assert.rejects(send({ to: 'smith-g', from: 'a', text: 'x', run }), {
      code: 2,
      message: /gemini/,
    })
  })

  it('--allow-typing types one line, only when idle or done and unfocused', async () => {
    const ok = fakeRun({ target: agent({ agent: 'gemini' }) })
    await send({ to: 'smith-g', from: 'a', text: 'x\ny', allowTyping: true, run: ok.run })
    const p = ok.calls.find((c) => c[1] === 'agent' && c[2] === 'prompt' && c[3] === 'smith-g')
    assert.ok(p)
    assert.doesNotMatch(p[4], /\n/)
    for (const o of [
      { agent_status: 'working' },
      { agent_status: 'unknown' },
      { agent_status: 'blocked' },
      { focused: true },
    ]) {
      const t = fakeRun({ target: agent({ agent: 'gemini', ...o }) })
      await assert.rejects(
        send({ to: 'smith-g', from: 'a', text: 'x', allowTyping: true, run: t.run }),
        { code: 2 },
      )
      assert.ok(!t.calls.some((c) => c[2] === 'prompt'))
    }
  })
})

describe('input checks', () => {
  const { run } = fakeRun({ target: agent({}) })
  it('rejects bad names, empty and oversize text, unknown target', async () => {
    await assert.rejects(send({ to: '../x', text: 'hi', run }), { code: 1 })
    await assert.rejects(send({ to: 'Smith', text: 'hi', run }), { code: 1 })
    await assert.rejects(send({ to: 'smith-b', from: 'a/b', text: 'hi', run }), {
      code: 1,
      message: /--from/,
    })
    await assert.rejects(send({ to: 'smith-b', text: '  ', run }), { code: 1, message: /empty/ })
    await assert.rejects(send({ to: 'smith-b', text: 'x'.repeat(MAX_TEXT + 1), run }), {
      code: 1,
      message: /file/,
    })
    await assert.rejects(send({ to: 'smith-z', text: 'hi', run: fakeRun({}).run }), {
      code: 1,
      message: /unknown agent/,
    })
  })

  it('lists the unnamed agents for an unknown name, and the one that lost it (#368)', async () => {
    const cwd = fresh()
    mkdirSync(join(cwd, '.git'))
    mkdirSync(join(cwd, '.fleet', 'names'), { recursive: true })
    writeFileSync(join(cwd, '.fleet', 'names', 'w1_p3.json'), JSON.stringify({ name: 'smith-z', pane: 'w1:p3', cwd }))
    const list = [
      { name: 'smith-a', agent: 'claude', pane_id: 'w1:p1', cwd },
      { agent: 'claude', pane_id: 'w1:p3', cwd },
      { agent: 'codex', pane_id: 'w1:p4', cwd },
    ]
    await assert.rejects(send({ to: 'smith-z', text: 'hi', run: fakeRun({ list }).run }), {
      code: 1,
      message: new RegExp(`unknown agent "smith-z".*Unnamed agents: w1:p3 \\(claude, ${cwd}\\), last named smith-z; w1:p4 \\(codex, ${cwd}\\)\\. smith-z lost its name in a restart`),
    })
    await assert.rejects(send({ to: 'smith-y', text: 'hi', run: fakeRun({ list }).run }), {
      message: /Unnamed agents: .*If one of them is it/,
    })
    await assert.rejects(send({ to: 'smith-y', text: 'hi', run: fakeRun({ list: list.slice(0, 1) }).run }), {
      message: /^unknown agent "smith-y" \(herdr agent get failed: no such agent\)$/,
    })
  })

  it('says a sandbox blocked Herdr instead of "unknown agent"', async () => {
    const run = () => {
      throw Object.assign(new Error('failed'), { stderr: 'Operation not permitted (os error 1)' })
    }
    await assert.rejects(send({ to: 'smith-b', from: 'smith-a', text: 'hi', run }), {
      code: 3,
      message: /can't reach Herdr.*sandbox/,
    })
  })

  it('works out the sender from HERDR_PANE_ID, keeping the harness with --from', async () => {
    const f = fakeRun({
      target: agent({ agent: 'codex', agent_session: { kind: 'id', value: 't' } }),
      list: [{ name: 'smith-a', agent: 'claude', pane_id: 'p1' }],
    })
    await send({ to: 'smith-c', text: 'hi', run: f.run, env: { HERDR_PANE_ID: 'p1' } })
    assert.match(f.calls.find((c) => c[0] === 'codex')[5], /from smith-a \(claude\)/)
    const g = fakeRun({
      target: agent({ agent: 'codex', agent_session: { kind: 'id', value: 't' } }),
      list: [{ name: 'smith-a', agent: 'claude', pane_id: 'p1' }],
    })
    await send({
      to: 'smith-c',
      from: 'smith-x',
      text: 'hi',
      run: g.run,
      env: { HERDR_PANE_ID: 'p1' },
    })
    assert.match(g.calls.find((c) => c[0] === 'codex')[5], /from smith-x \(claude\)/)
  })

  it("SendMessage hint uses the sender's Claude session name", async () => {
    const dir = fresh()
    session(dir, '5.json', { sessionId: 'me', name: 'Smith planning', messagingSocketPath: '/me' })
    session(dir, '6.json', { sessionId: 'you', messagingSocketPath: '/you' })
    const f = fakeRun({
      target: agent({ agent_session: { kind: 'id', value: 'you' } }),
      list: [
        {
          name: 'smith-a',
          agent: 'claude',
          pane_id: 'p1',
          agent_session: { kind: 'id', value: 'me' },
        },
      ],
    })
    const got = []
    await send({
      to: 'smith-b',
      text: 'hi',
      run: f.run,
      dirs: [dir],
      env: { HERDR_PANE_ID: 'p1' },
      post: async (a) => got.push(a),
    })
    assert.match(got[0].text, /SendMessage to "Smith planning"/)
  })
})

describe('cli', () => {
  const deps = () => {
    const f = fakeRun({
      target: agent({ agent: 'codex', agent_session: { kind: 'id', value: 't' } }),
    })
    return { f, deps: { run: f.run, dirs: [] } }
  }
  const quiet = async (fn) => {
    const w = [process.stdout.write, process.stderr.write]
    process.stdout.write = process.stderr.write = () => true
    try {
      return await fn()
    } finally {
      ;[process.stdout.write, process.stderr.write] = w
    }
  }

  it('flags only before the text; flag-like words in the text stay text', async () => {
    const { f, deps: d } = deps()
    const code = await quiet(() =>
      main(['send', '--from', 'smith-a', 'smith-c', 'use', '--allow-typing', '--from', 'x'], {}, d),
    )
    assert.equal(code, 0)
    const msg = f.calls.find((c) => c[0] === 'codex')[5]
    assert.match(msg, /from smith-a/)
    assert.match(msg, /\nuse --allow-typing --from x$/)
  })

  it('reads the text from stdin with -', async () => {
    const { f, deps: d } = deps()
    const code = await quiet(() =>
      main(['send', 'smith-c', '-'], {}, { ...d, stdin: async () => 'from stdin\n' }),
    )
    assert.equal(code, 0)
    assert.match(f.calls.find((c) => c[0] === 'codex')[5], /\nfrom stdin$/)
  })

  it('usage errors exit 1', async () => {
    assert.equal(await quiet(() => main(['wait', 'x'], {})), 1)
    assert.equal(await quiet(() => main([], {})), 1)
  })
})

describe('postSocket', () => {
  it('rejects a missing socket, and gives up when the post runs past its timeout', async () => {
    await assert.rejects(postSocket({ path: join(fresh(), 'none.sock'), text: 'x' }), {
      code: 'ENOENT',
    })
    const sock = join(fresh(), 's.sock')
    const server = createServer(() => {})
    await new Promise((r) => server.listen(sock, r))
    await assert.rejects(postSocket({ path: sock, text: 'x', holdMs: 500, timeoutMs: 30 }), {
      code: 'ETIMEDOUT',
    })
    server.close()
  })
})

describe('selftest', () => {
  it('posts to the own socket, and says so when there is none', async () => {
    const seen = []
    await selftest({
      env: { CLAUDE_CODE_MESSAGING_SOCKET: '/me' },
      post: async (a) => seen.push(a),
    })
    assert.equal(seen[0].path, '/me')
    await assert.rejects(selftest({ env: {} }), { code: 3 })
  })
})
