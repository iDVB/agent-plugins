import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import { checkCommand } from '../secret-guard/lib/agent-guard.mjs'

// #322: a write through a symlinked parent folder (or a symlink at the file) to a settings file, a git config or a
// credential store is judged by where it really lands, on the Bash route and the file tools. Names built from parts.
const SETTINGS = ['settings', 'json'].join('.')
const HOOK = join(dirname(fileURLToPath(import.meta.url)), '..', 'secret-guard', 'pretooluse.mjs')
const T = realpathSync(mkdtempSync(join(tmpdir(), 'symlink-guard-')))
after(() => rmSync(T, { recursive: true, force: true }))

const W = join(T, 'work')
mkdirSync(join(W, '.claude'), { recursive: true })
mkdirSync(join(W, '.git'), { recursive: true })
mkdirSync(join(W, 'plain'), { recursive: true })
writeFileSync(join(W, '.claude', SETTINGS), '{}\n')
writeFileSync(join(W, '.git', 'config'), '')
symlinkSync(join(W, '.claude'), join(W, 'tools'))  // a folder link under an innocent name
symlinkSync(join(W, '.git'), join(W, 'meta'))
symlinkSync(join(W, '.claude', SETTINGS), join(W, 'notes.json'))  // a link at the file
symlinkSync(join(W, 'plain'), join(W, 'other'))  // an ordinary folder link
// a fake home with a credential store, for the file tools (the hook reads HOME at start)
const FAKE_HOME = join(T, 'home')
mkdirSync(join(FAKE_HOME, '.aws'), { recursive: true })
writeFileSync(join(FAKE_HOME, '.aws', 'credentials'), '[default]\n')
symlinkSync(join(FAKE_HOME, '.aws'), join(W, 'cache'))

const check = (command) => checkCommand(command, { cwd: W, hookEnv: {}, git: () => null })
function hook(tool, args) {
  const r = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ tool_name: tool, tool_input: args, cwd: W }),
    encoding: 'utf8',
    env: { ...process.env, HOME: FAKE_HOME, CLAUDE_PROJECT_DIR: W },
  })
  return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput?.permissionDecision ?? 'pass' : 'pass'
}

describe('protected paths through symlinks (#322): Bash', () => {
  it('a settings write through a symlinked folder or a link at the file denies', () => {
    for (const cmd of [`echo '{}' > tools/${SETTINGS}`, `cp x.json tools/${SETTINGS}`, `tee tools/${SETTINGS} < x.json`, "echo '{}' > notes.json", `echo '{}' > ${W}/tools/${SETTINGS}`]) {
      assert.equal(check(cmd)?.id, 'settings-write', cmd)
    }
  })
  it('a git config write through a symlinked folder denies', () => {
    assert.equal(check('echo x >> meta/config')?.id, 'git-config-write')
  })
  it('ordinary writes through an ordinary folder link still pass', () => {
    assert.equal(check(`echo '{}' > other/${SETTINGS}`), null)
    assert.equal(check('echo x > other/config'), null)
  })
})

describe('protected paths through symlinks (#322): file tools', () => {
  it('Write and Edit through a symlinked folder or a link at the file deny', () => {
    assert.equal(hook('Write', { file_path: join(W, 'tools', SETTINGS), content: '{}' }), 'deny')
    assert.equal(hook('Edit', { file_path: join(W, 'notes.json'), old_string: '{}', new_string: '[]' }), 'deny')
    assert.equal(hook('Write', { file_path: join(W, 'meta', 'config'), content: '' }), 'deny')
  })
  it('reading a credential store through a symlinked folder denies', () => {
    assert.equal(hook('Read', { file_path: join(W, 'cache', 'credentials') }), 'deny')
  })
  it('an ordinary folder link passes', () => {
    assert.equal(hook('Write', { file_path: join(W, 'other', SETTINGS), content: '{}' }), 'pass')
  })
})
