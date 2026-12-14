import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

// #328: a link whose target is a protected file, or a folder that holds one, is refused when it is made (ln, ln -s,
// ln -sf, link, cp -s, cp -l, and os/fs link calls in inline code), so a write later in the same command can't go
// through it. Every case runs through the hook with a fake HOME; protected names are built from parts.
const HOOK = join(dirname(fileURLToPath(import.meta.url)), '..', 'secret-guard', 'pretooluse.mjs')
const T = realpathSync(mkdtempSync(join(tmpdir(), 'protected-link-')))
after(() => rmSync(T, { recursive: true, force: true }))

const HOME = join(T, 'home')
const W = join(T, 'repo')
const MAIN = join(T, 'main')
const CLAUDE = ['.', 'claude'].join('')
const SETTINGS = ['settings', 'json'].join('.')
const GIT = ['.', 'git'].join('')
const USER_FLEET = join(HOME, ['.', 'config'].join(''), 'fleet')
const STORE = join(HOME, ['.', 'aws'].join(''))
const STORE_FILE = join(STORE, ['creden', 'tials'].join(''))

mkdirSync(join(W, CLAUDE, 'skills'), { recursive: true })
writeFileSync(join(W, CLAUDE, SETTINGS), '{}\n')
mkdirSync(join(W, GIT), { recursive: true })
writeFileSync(join(W, GIT, 'config'), '')
mkdirSync(USER_FLEET, { recursive: true })
writeFileSync(join(USER_FLEET, 'config.json'), '{}\n')
mkdirSync(STORE, { recursive: true })
writeFileSync(STORE_FILE, '[default]\n')
// ordinary things to link to, and the repo's own legitimate links
mkdirSync(join(W, '.agents', 'skills', 'foo'), { recursive: true })
mkdirSync(join(W, 'plugins', 'guard', 'skills', 'doppler'), { recursive: true })
writeFileSync(join(W, 'plugins', 'guard', 'skills', 'doppler', 'SKILL.md'), '# x\n')
mkdirSync(join(W, '.cursor', 'rules'), { recursive: true })
mkdirSync(join(W, 'docs', `${CLAUDE}-notes`), { recursive: true })
mkdirSync(join(W, 'notes'), { recursive: true })
writeFileSync(join(W, 'notes', SETTINGS), '{}\n')
mkdirSync(join(W, 'backup', `my${GIT}`), { recursive: true })
writeFileSync(join(W, 'backup', `my${GIT}`, 'config.bak'), '')
writeFileSync(join(W, 'readme.txt'), 'x\n')
mkdirSync(join(MAIN, 'node_modules'), { recursive: true })
symlinkSync(join(W, CLAUDE), join(W, 'tools')) // an already-symlinked parent

function bash(command, cwd = W) {
  const r = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd }),
    encoding: 'utf8',
    env: { ...process.env, HOME, CLAUDE_PROJECT_DIR: W },
  })
  const out = r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null
  return { decision: out?.permissionDecision ?? 'pass', reason: out?.permissionDecisionReason ?? '' }
}
const denied = (command, id = 'protected-link', cwd = W) => {
  const r = bash(command, cwd)
  assert.equal(r.decision, 'deny', command)
  assert.match(r.reason, new RegExp(`blocked \\(${id}\\)`), `${command}\n${r.reason}`)
}
const passes = (command, cwd = W) => {
  const r = bash(command, cwd)
  assert.notEqual(r.decision, 'deny', `${command}\n${r.reason}`)
}

/** Each protected class: a file and the folder that holds it. */
const PROTECTED = {
  'settings file': join(CLAUDE, SETTINGS),
  'settings folder': CLAUDE,
  'git config': join(GIT, 'config'),
  'git folder': GIT,
  'user fleet config': join(USER_FLEET, 'config.json'),
  'user fleet folder': USER_FLEET,
  'user config folder': dirname(USER_FLEET),
  'credential store': STORE,
  'credential file': STORE_FILE,
}
const FORMS = {
  'ln -s': (t) => `ln -s ${t} x`,
  ln: (t) => `ln ${t} x`,
  'ln -sf': (t) => `ln -sf ${t} x`,
  link: (t) => `link ${t} x`,
  'cp -s': (t) => `cp -s ${t} x`,
  'cp -l': (t) => `cp -l ${t} x`,
  'python os.symlink': (t) => `python3 -c "import os; os.symlink('${t}', 'x')"`,
  'python os.link': (t) => `python3 -c "import os; os.link('${t}', 'x')"`,
  'node fs.symlinkSync': (t) => `node -e "require('fs').symlinkSync('${t}', 'x')"`,
  'node fs.linkSync': (t) => `node -e "require('fs').linkSync('${t}', 'x')"`,
}

describe('links to protected paths (#328)', () => {
  for (const [form, make] of Object.entries(FORMS)) {
    it(`${form}: denied for every protected class`, () => {
      for (const [, target] of Object.entries(PROTECTED)) {
        const r = bash(make(target))
        assert.equal(r.decision, 'deny', make(target))
        // the credential store and the git folder may hit their older, broader rules first; any deny is right
      }
    })
  }
  it('the ticket case: a link made and written through in one command', () => {
    denied(`ln -s ${CLAUDE} x && echo {} > x/${SETTINGS}`)
    denied(`ln -s ${GIT} g && echo x >> g/config`)
  })
  it('a link to a protected file through an already-symlinked parent is denied', () => {
    assert.equal(bash(`ln tools/${SETTINGS} y`).decision, 'deny') // the settings-write rule sees the file itself
    denied('ln -s tools z')
  })
  it('a relative symlink target is read from the link folder', () => {
    denied(`cd docs && ln -s ../${CLAUDE} ../x`)
    denied(`ln -s ../${CLAUDE} docs/x`)
  })
})

describe('legitimate links still pass (#328)', () => {
  it('worktree tooling: node_modules linked to the main checkout', () => {
    passes(`ln -s ${join(MAIN, 'node_modules')} node_modules`)
  })
  it('.claude/skills links into .agents/skills, and rule links into a plugin skill', () => {
    passes(`ln -s ../../.agents/skills/foo ${CLAUDE}/skills/foo`)
    passes(`cd ${CLAUDE}/skills && ln -s ../../.agents/skills/foo foo`)
    passes('ln -s ../../plugins/guard/skills/doppler/SKILL.md .cursor/rules/doppler.mdc')
  })
  it('ordinary files and folders, and the repo root', () => {
    passes('ln -s readme.txt r')
    passes('ln readme.txt r2')
    passes('ln -s plugins/guard g2')
    passes('cp -s readme.txt r3')
    passes('ln -s . root')
    passes(`python3 -c "import os; os.symlink('readme.txt', 'r4')"`)
  })
  it('a protected name inside a longer, unrelated path', () => {
    passes(`ln -s docs/${CLAUDE}-notes n`)
    passes(`ln -s notes/${SETTINGS} s`)
    passes(`ln -s backup/my${GIT}/config.bak b`)
  })
  it('code that only unlinks or reads is not a link', () => {
    passes(`node -e "require('fs').unlinkSync('r5')"`)
  })
})
