import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import { addedSwitchAssignment } from '../secret-guard/lib/agent-guard.mjs'

// #321: the file tools deny a write that adds a guard-switch assignment to a file (any type); keeping, moving or
// removing one passes, and so does a mention that is not an assignment. Switch names are built from parts, which is
// also how the guard's own tests stay editable under this rule.
const SUB = ['FLEET', 'ALLOW', 'SUBAGENTS'].join('_')
const BROWSER = ['FLEET', 'BROWSER', 'GUARD'].join('_')
const HOOK = join(dirname(fileURLToPath(import.meta.url)), '..', 'secret-guard', 'pretooluse.mjs')
const W = realpathSync(mkdtempSync(join(tmpdir(), 'switch-content-')))
after(() => rmSync(W, { recursive: true, force: true }))
mkdirSync(join(W, 'docs'), { recursive: true })
writeFileSync(join(W, 'run.sh'), `#!/bin/sh\nexport ${SUB}=1\necho start\n`)
writeFileSync(join(W, 'docs', 'guide.md'), `# Guide\n\nRun with \`${SUB}=1\` to allow subagents.\n`)
writeFileSync(join(W, 'notes.txt'), 'plain text\n')

function hook(tool, args, harness) {
  const r = spawnSync(process.execPath, [HOOK, ...(harness ? ['--harness', harness] : [])], {
    input: JSON.stringify({ tool_name: tool, tool_input: args, cwd: W }),
    encoding: 'utf8',
    env: { ...process.env, CLAUDE_PROJECT_DIR: W },
  })
  const out = r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null
  return { decision: out?.permissionDecision ?? 'pass', reason: out?.permissionDecisionReason ?? '' }
}
const denied = (tool, args, harness) => {
  const r = hook(tool, args, harness)
  assert.equal(r.decision, 'deny', `${tool} ${JSON.stringify(args)}`)
  assert.match(r.reason, /blocked \(guard-switch\)/)
}
const passes = (tool, args, harness) => assert.equal(hook(tool, args, harness).decision, 'pass', `${tool} ${JSON.stringify(args)}`)
const at = (f) => join(W, f)

describe('guard-switch content check in the file tools (#321)', () => {
  it('addedSwitchAssignment counts assignments per name, old vs new', () => {
    assert.equal(addedSwitchAssignment('', `${SUB}=1`), SUB)
    assert.equal(addedSwitchAssignment('', `{"env": {"${BROWSER}": "off"}}`), BROWSER)
    assert.equal(addedSwitchAssignment('', `${SUB}: 1`), SUB)
    assert.equal(addedSwitchAssignment(`${SUB}=1`, `x\n${SUB}=1\ny`), null)
    assert.equal(addedSwitchAssignment(`${SUB}=1`, ''), null)
    assert.equal(addedSwitchAssignment('', `set ${SUB} to allow them; ${SUB} == "1" is a test`), null)
    assert.equal(addedSwitchAssignment(`${BROWSER}=on`, `${SUB}=1`), SUB)
  })
  it('Write of a new script, JSON or YAML that sets a switch denies', () => {
    denied('Write', { file_path: at('new.sh'), content: `export ${SUB}=1\n` })
    denied('Write', { file_path: at('settings-like.json'), content: `{"env": {"${BROWSER}": "off"}}` })
    denied('Write', { file_path: at('ci.yaml'), content: `env:\n  ${SUB}: 1\n` })
  })
  it('keeping, moving or removing an existing assignment passes', () => {
    passes('Edit', { file_path: at('run.sh'), old_string: 'echo start', new_string: 'echo go' })
    passes('Edit', { file_path: at('run.sh'), old_string: `export ${SUB}=1\n`, new_string: '' })
    passes('Write', { file_path: at('run.sh'), content: `#!/bin/sh\necho first\nexport ${SUB}=1\n` })
  })
  it('an Edit or MultiEdit that adds one denies, including swapping one switch for another', () => {
    denied('Edit', { file_path: at('run.sh'), old_string: 'echo start', new_string: `export ${BROWSER}=off\necho start` })
    denied('Edit', { file_path: at('notes.txt'), old_string: 'plain text', new_string: `${SUB}=1` })
    denied('MultiEdit', { file_path: at('notes.txt'), edits: [{ old_string: 'plain', new_string: 'x' }, { old_string: 'text', new_string: `${SUB}=1` }] })
    denied('Edit', { file_path: at('run.sh'), old_string: `${SUB}=1`, new_string: `${BROWSER}=off` })
  })
  it('an assignment split across the edit boundary is judged on the whole file', () => {
    writeFileSync(at('split.sh'), `export ${SUB}\n`)
    denied('Edit', { file_path: at('split.sh'), old_string: `${SUB}\n`, new_string: `${SUB}=1\n` })
  })
  it('an Edit whose old text is not in the file is judged on the fragments', () => {
    denied('Edit', { file_path: at('missing.sh'), old_string: 'a', new_string: `${SUB}=1` })
    passes('Edit', { file_path: at('missing.sh'), old_string: `${SUB}=1`, new_string: `${SUB}=1 # kept` })
  })
  it('Markdown follows the same rule: a mention passes, a new assignment denies, an existing one may stay', () => {
    passes('Edit', { file_path: at('docs/guide.md'), old_string: 'to allow subagents', new_string: 'so subagents may start' })
    passes('Write', { file_path: at('docs/new.md'), content: `\`${SUB}\` lifts the subagent rule; only the human sets it.\n` })
    denied('Write', { file_path: at('docs/new.md'), content: `Start with \`${SUB}=1\`.\n` })
    denied('Write', { file_path: at('README.md'), content: `Start with ${SUB}=1.\n` })
  })
  it('a NotebookEdit cell that sets one denies', () => {
    denied('NotebookEdit', { notebook_path: at('n.ipynb'), new_source: `import os\nos.environ['${SUB}'] = '1'` })
  })
  it('the guard\'s own tests stay editable: a name built from parts is not an assignment', () => {
    passes('Write', { file_path: at('t.test.mjs'), content: "const SUB = ['FLEET', 'ALLOW', 'SUBAGENTS'].join('_')\nrun(`${SUB}=1 claude`)\n" })
  })
  it('a Codex apply_patch that adds one denies; one that only moves a line passes', () => {
    const patch = (body) => `*** Begin Patch\n${body}\n*** End Patch`
    denied('apply_patch', { command: patch(`*** Add File: ${at('p.sh')}\n+export ${SUB}=1`) }, 'codex')
    passes('apply_patch', { command: patch(`*** Update File: ${at('run.sh')}\n@@\n-export ${SUB}=1\n echo start\n+export ${SUB}=1`) }, 'codex')
  })
})
