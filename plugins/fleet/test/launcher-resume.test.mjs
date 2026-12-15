import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, it } from 'node:test'

import { loadedSkewLines, main as launch, resumeNoteLines, resumeTarget } from '../bin/fleet-claude.mjs'
import { main } from '../scripts/loadout.mjs'

const tmp = () => mkdtempSync(join(tmpdir(), 'fleet-resume-'))
const registry = (home, plugins) => {
  mkdirSync(join(home, '.claude', 'plugins'), { recursive: true })
  writeFileSync(join(home, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins }))
}
const cacheBin = (home, p, v) => join(home, '.claude', 'plugins', 'cache', 'm', p, v, 'bin')
/** A transcript for `cwd` in the default config dir, started at `start`. */
const transcript = (home, cwd, id, start, extra = '') => {
  const dir = join(home, '.claude', 'projects', resolve(cwd).replace(/[^A-Za-z0-9]/g, '-'))
  mkdirSync(dir, { recursive: true })
  const f = join(dir, `${id}.jsonl`)
  writeFileSync(f, `{"type":"custom-title","customTitle":"x"}\n${extra}{"type":"user","timestamp":"${start}"}\n`)
  return f
}

describe('resume and plugin updates (#378)', () => {
  it('reads the session a launch resumes', () => {
    assert.deepEqual(resumeTarget(['-c']), { kind: 'continue' })
    assert.deepEqual(resumeTarget(['--model', 'x', '--continue']), { kind: 'continue' })
    assert.deepEqual(resumeTarget(['--resume', 'smith']), { kind: 'name', value: 'smith' })
    assert.deepEqual(resumeTarget(['--resume=smith']), { kind: 'name', value: 'smith' })
    const id = '1150670c-dc52-4eec-8fbf-a8ae4e3cd1a3'
    assert.deepEqual(resumeTarget(['-r', id]), { kind: 'id', value: id })
    assert.equal(resumeTarget(['-r']), null)
    assert.equal(resumeTarget(['-r', '--name', 'x']), null)
    assert.equal(resumeTarget(['--name', 'x', 'hi -c']), null)
    assert.equal(resumeTarget(['--', '-c']), null)
  })

  it('notes each plugin installed here that was updated after the resumed session started', () => {
    const home = tmp()
    const cwd = join(home, 'tree')
    mkdirSync(cwd)
    registry(home, {
      'guard@m': [
        { scope: 'local', projectPath: join(home, 'other'), version: '0.10.0', lastUpdated: '2026-12-14T01:00:00Z' },
        { scope: 'local', projectPath: cwd, version: '0.17.0', lastUpdated: '2026-12-14T20:00:00Z' },
      ],
      'fleet@m': [{ scope: 'user', version: '0.35.0', lastUpdated: '2026-12-14T10:00:00Z' }],
    })
    const id = '1150670c-dc52-4eec-8fbf-a8ae4e3cd1a3'
    const f = transcript(home, cwd, id, '2026-12-14T12:00:00Z')
    const old = transcript(home, cwd, '2222670c-dc52-4eec-8fbf-a8ae4e3cd1a3', '2026-12-14T21:00:00Z', '{"type":"custom-title","customTitle":"smith"}\n')
    utimesSync(old, new Date(0), new Date(0))
    utimesSync(f, new Date(), new Date())
    const lines = resumeNoteLines(['-c'], { cwd, env: {}, home })
    assert.deepEqual(lines, [`fleet-claude: guard@m was updated to 0.17.0 after this session started; a resumed session (claude -c / --resume) is not sure to load a plugin update (#378): start a fresh session (claude, no -c) and read your checkpoint`])
    assert.deepEqual(resumeNoteLines(['--resume', id], { cwd, env: {}, home }), lines)
    // by name: the session titled smith started after both updates
    assert.deepEqual(resumeNoteLines(['--resume', 'smith'], { cwd, env: {}, home }), [])
    assert.deepEqual(resumeNoteLines(['hello'], { cwd, env: {}, home }), [])
    assert.deepEqual(resumeNoteLines(['--resume', 'nobody'], { cwd, env: {}, home }), [])
  })

  it('the launcher prints the notes on stderr before it starts claude, unless FLEET_LAUNCH_NOTES=off', async () => {
    const home = tmp()
    const cwd = join(home, 'tree')
    mkdirSync(cwd)
    writeFileSync(join(cwd, 'fleet.config.json'), '{}')
    registry(home, { 'guard@m': [{ scope: 'user', version: '0.17.0', lastUpdated: '2026-12-14T20:00:00Z' }] })
    transcript(home, cwd, '1150670c-dc52-4eec-8fbf-a8ae4e3cd1a3', '2026-12-14T12:00:00Z')
    for (const [env, n] of [[{}, 1], [{ FLEET_LAUNCH_NOTES: 'off' }, 0]]) {
      const err = []
      const spawned = []
      await launch(['-c'], { cwd, home, env, err: (s) => err.push(s), spawn: (c, a) => (spawned.push([c, ...a]), 0) })
      assert.equal(err.filter((l) => /updated to 0\.17\.0/.test(l)).length, n)
      assert.deepEqual(spawned, [['claude', '-c']])
    }
  })

  it('doctor warns when the session loaded another copy than the one installed here', async () => {
    const home = tmp()
    const cwd = join(home, 'tree')
    mkdirSync(cwd)
    registry(home, {
      'guard@m': [{ scope: 'local', projectPath: cwd, version: '0.17.0' }, { scope: 'user', version: '0.9.0' }],
      'fleet@m': [{ scope: 'user', version: '0.35.0' }],
    })
    const PATH = [cacheBin(home, 'guard', '0.10.0'), cacheBin(home, 'guard', '0.17.0'), cacheBin(home, 'fleet', '0.35.0'), '/usr/bin'].join(':')
    const want = `warning: this session loaded guard@m 0.10.0, but the local install for ${cwd} is 0.17.0; a resumed session (claude -c / --resume) is not sure to load a plugin update (#378): start a fresh session (claude, no -c) and read your checkpoint`
    assert.deepEqual(loadedSkewLines({ cwd, env: { PATH }, home }), [want])
    // another folder: the user-scope record applies
    assert.match(loadedSkewLines({ cwd: home, env: { PATH }, home })[0], /loaded guard@m 0\.10\.0, but the user-scope install is 0\.9\.0/)
    assert.deepEqual(loadedSkewLines({ cwd, env: { PATH: '/usr/bin' }, home }), [])
    const out = []
    await main(['doctor'], { cwd, home, env: { PATH }, out: (s) => out.push(s), err: () => {}, doctorInventory: () => ({ errors: [], warnings: [], notes: [] }) })
    assert.ok(out.join('\n').split('\n').includes(want))
  })
})
