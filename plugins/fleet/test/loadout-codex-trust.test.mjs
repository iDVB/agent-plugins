import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { codexHookTrust, hookKeys, parseHookStates, pluginContentHash, pluginRoot } from '../scripts/loadout-codex-trust.mjs'
import { main } from '../scripts/loadout.mjs'
import { fixture } from './loadout-resolve.test.mjs'

const write = (file, text) => {
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, typeof text === 'string' ? text : JSON.stringify(text))
}
const HOOKS = { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'a' }, { type: 'command', command: 'b' }] }], PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'c' }] }] } }

/** A fake CODEX_HOME with plugins installed under plugins/cache/<market>/<name>/<version>. */
function codexHome({ plugins = { guard: '1.0.0', fleet: '2.0.0' }, market = 'mk', extra = '' } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'codex-home-'))
  let config = '[features]\nhooks = true\n\n'
  for (const [name, version] of Object.entries(plugins)) {
    const root = join(home, 'plugins', 'cache', market, name, version)
    write(join(root, 'plugin.json'), { name, version, extensions: { 'com.openai': { hooks: './hooks/codex.json' } } })
    write(join(root, 'hooks', 'codex.json'), HOOKS)
    config += `[plugins."${name}@${market}"]\nenabled = true\n\n`
  }
  config += '[plugins."other@elsewhere"]\nenabled = true\n\n'
  write(join(home, 'config.toml'), config + extra)
  return home
}
/** `[hooks.state]` trusting every hook of `id` for `content`. */
const trusted = (id, content, keys) => keys.map((k) => `[hooks.state."${k}"]\ntrusted_hash = "sha256:decl"\ntrusted_content_hash = "${content}"\n`).join('\n')
const trustAll = (home, ids) => {
  let extra = ''
  for (const id of ids) {
    const root = pluginRoot(home, id)
    extra += trusted(id, pluginContentHash(root), hookKeys(id, root, 'hooks/codex.json'))
  }
  writeFileSync(join(home, 'config.toml'), `${readFileSync(join(home, 'config.toml'), 'utf8')}\n[hooks.state]\n\n${extra}`)
}

describe('Codex hook trust (#270)', () => {
  it('hashes a bundle the way Codex does (codex-plugin-bundle-v1)', () => {
    const root = mkdtempSync(join(tmpdir(), 'bundle-'))
    write(join(root, 'b.txt'), 'hi')
    write(join(root, 'a', '__pycache__', 'x.pyc'), 'skipped')
    write(join(root, 'a', 'x.pyc'), 'skipped')
    // the byte stream, spelled out: entry = u64le(len(path)) path kind [u64le(size) bytes]
    const u64 = (n) => {
      const b = Buffer.alloc(8)
      b.writeBigUInt64LE(BigInt(n))
      return b
    }
    const entry = (rel, kind, body) => Buffer.concat([u64(Buffer.byteLength(rel)), Buffer.from(rel), Buffer.from(kind), ...(body === undefined ? [] : [u64(Buffer.byteLength(body)), Buffer.from(body)])])
    const want = createHash('sha256')
      .update(Buffer.concat([Buffer.from('codex-plugin-bundle-v1'), entry('', 'directory'), entry('a', 'directory'), entry('b.txt', 'file', 'hi')]))
      .digest('hex')
    assert.equal(pluginContentHash(root), `sha256:${want}`)
    symlinkSync('b.txt', join(root, 'link'))
    assert.throws(() => pluginContentHash(root), /unsupported plugin entry type/)
  })

  it('reads [hooks.state] tables and builds Codex hook keys', () => {
    const st = parseHookStates('[hooks.state."p@m:hooks/codex.json:stop:0:0"]\ntrusted_hash = "sha256:x"\nenabled = false\n[other]\ntrusted_hash = "no"\n')
    assert.deepEqual([...st], [['p@m:hooks/codex.json:stop:0:0', { trusted_hash: 'sha256:x', enabled: false }]])
    const home = codexHome()
    assert.deepEqual(hookKeys('guard@mk', pluginRoot(home, 'guard@mk'), 'hooks/codex.json'), ['guard@mk:hooks/codex.json:session_start:0:0', 'guard@mk:hooks/codex.json:session_start:0:1', 'guard@mk:hooks/codex.json:pre_tool_use:0:0'])
  })

  it('stale after an update or with no state; trusted once every hook matches; other marketplaces ignored', () => {
    const home = codexHome()
    let t = codexHookTrust({ home })
    assert.equal(t.ok, false)
    assert.deepEqual(t.plugins.map((p) => [p.id, p.status, p.untrusted.length]), [['guard@mk', 'stale', 3], ['fleet@mk', 'stale', 3]])
    assert.match(t.lines[0], /^codex hooks: guard@mk 1\.0\.0 NOT trusted \(3 hooks\).*Trust all and continue/)
    trustAll(home, ['guard@mk', 'fleet@mk'])
    t = codexHookTrust({ home })
    assert.equal(t.ok, true, t.lines.join('\n'))
    assert.deepEqual(t.lines, ['codex hooks: guard@mk 1.0.0 trusted', 'codex hooks: fleet@mk 2.0.0 trusted'])
    // an update changes the bundle: stale again
    write(join(pluginRoot(home, 'guard@mk'), 'scripts', 'new.mjs'), 'x')
    t = codexHookTrust({ home })
    assert.deepEqual(t.plugins.map((p) => p.status), ['stale', 'trusted'])
  })

  it('a hook switched off is not counted; a state from an older Codex is unverified, not stale', () => {
    const home = codexHome({ plugins: { guard: '1.0.0' } })
    const keys = hookKeys('guard@mk', pluginRoot(home, 'guard@mk'), 'hooks/codex.json')
    const config = readFileSync(join(home, 'config.toml'), 'utf8')
    writeFileSync(join(home, 'config.toml'), `${config}[hooks.state."${keys[0]}"]\nenabled = false\n[hooks.state."${keys[1]}"]\ntrusted_hash = "sha256:old"\n[hooks.state."${keys[2]}"]\ntrusted_hash = "sha256:old"\n`)
    const t = codexHookTrust({ home })
    assert.equal(t.ok, true)
    assert.equal(t.plugins[0].status, 'unverified')
  })

  it('nothing to check without a config, or without guard or fleet in Codex', () => {
    assert.equal(codexHookTrust({ home: mkdtempSync(join(tmpdir(), 'empty-')) }).ok, true)
    const t = codexHookTrust({ home: codexHome({ plugins: { extras: '1.0.0' } }) })
    assert.deepEqual(t.plugins, [])
  })

  it('the newest version folder is the installed one', () => {
    const home = codexHome({ plugins: { guard: '0.9.0' } })
    mkdirSync(join(home, 'plugins', 'cache', 'mk', 'guard', '0.10.0'))
    assert.match(pluginRoot(home, 'guard@mk'), /0\.10\.0$/)
  })

  it('loadout exec -- codex refuses (exit 3) while hooks are stale; --allow-untrusted-hooks starts anyway; doctor warns', async () => {
    const fx = fixture()
    const home = codexHome()
    const calls = []
    const run = async (argv) => {
      const out = []
      const err = []
      const code = await main(argv, { ...fx, codexHome: home, codexInventory: () => ({ version: '0.177.3', plugins: [], skills: [], mcp: [] }), spawn: (cmd, args) => (calls.push(args), 0), doctorInventory: () => ({ errors: [], warnings: [], notes: [] }), out: (s) => out.push(s), err: (s) => err.push(s) })
      return { code, out: out.join('\n'), err: err.join('\n') }
    }
    let r = await run(['exec', 'dev', '--', 'codex', 'exec', 'hi'])
    assert.equal(r.code, 3)
    assert.match(r.err, /doesn't trust the hooks of guard@mk 1\.0\.0, fleet@mk 2\.0\.0.*Trust all and continue/)
    assert.equal(calls.length, 0)
    r = await run(['exec', 'dev', '--allow-untrusted-hooks', '--', 'codex', 'exec', 'hi'])
    assert.equal(r.code, 0, r.err)
    assert.equal(calls.length, 1)
    // claude is never checked
    assert.equal((await run(['exec', 'dev', '--', 'claude'])).code !== 3, true)
    r = await run(['doctor'])
    assert.match(r.out, /^warning: codex hooks: guard@mk 1\.0\.0 NOT trusted/m)
    trustAll(home, ['guard@mk', 'fleet@mk'])
    assert.equal((await run(['exec', 'dev', '--', 'codex', 'exec', 'hi'])).code, 0)
    assert.match((await run(['doctor'])).out, /^codex hooks: guard@mk 1\.0\.0 trusted$/m)
  })
})
