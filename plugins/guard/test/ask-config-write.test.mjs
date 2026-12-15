import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import { checkCommand } from '../secret-guard/lib/agent-guard.mjs'
import { askPrompt } from '../secret-guard/lib/ask-prompt.mjs'

// #324: with guard.askConfigWrites on in the repo config ON DISK, writes to the repo-root fleet config and the tree
// loadout file ask the human (key paths only, never values); everything else stays a deny. Names built from parts.
const CFG = ['fleet', 'config', 'json'].join('.')
const LOADOUT = ['.fleet', ['loadout', 'json'].join('.')].join('/')
const SETTINGS = ['.claude', ['settings', 'json'].join('.')].join('/')
const KEY = 'askConfigWrites'
const VALUE = 'VALUE-THAT-MUST-NOT-SHOW-1234'
const HOOK = join(dirname(fileURLToPath(import.meta.url)), '..', 'secret-guard', 'pretooluse.mjs')

const BASE = realpathSync(mkdtempSync(join(tmpdir(), 'ask-config-')))
after(() => rmSync(BASE, { recursive: true, force: true }))
const git = (args, cwd) => {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' })
  return r.status === 0 ? r.stdout.trim() || null : null
}
const json = (o) => `${JSON.stringify(o, null, 2)}\n`
const ON = { ownerName: 'Smith', board: { reporters: { org: 'o', team: 'team-a' } }, guard: { [KEY]: true, pluginMarketplaces: ['m1'] } }
function repo(name, config, { loadout = true } = {}) {
  const dir = join(BASE, name)
  mkdirSync(join(dir, '.fleet'), { recursive: true })
  mkdirSync(join(dir, 'sub'), { recursive: true })
  git(['init', '-q'], dir)
  if (config) writeFileSync(join(dir, CFG), json(config))
  if (loadout) writeFileSync(join(dir, LOADOUT), json({ loadout: 'base' }))
  return dir
}
const R = repo('on', ON)
const OFF = repo('off', { ownerName: 'Smith', guard: {} })
const OTHER = repo('other', ON)
const LINKED = repo('linked', null)
symlinkSync(join(R, CFG), join(LINKED, CFG))
symlinkSync(OTHER, join(R, 'alias'))
// candidate new contents, next to each repo
writeFileSync(join(R, 'new.json'), json({ ...ON, ownerName: VALUE, branchPrefix: 'feat-' }))
writeFileSync(join(R, 'guard.json'), json({ ...ON, guard: { ...ON.guard, pluginMarketplaces: ['m1', VALUE] } }))
writeFileSync(join(R, 'trust.json'), json({ ...ON, board: { reporters: { org: 'o', team: VALUE } } }))
writeFileSync(join(R, 'keyoff.json'), json({ ...ON, guard: { ...ON.guard, [KEY]: false } }))
writeFileSync(join(R, 'loadout.json'), json({ loadout: VALUE }))
writeFileSync(join(R, 'bad.json'), '{ not json')
writeFileSync(join(R, 'render.json'), json({ ...ON, board: { ...ON.board, render: VALUE } }))
writeFileSync(join(R, 'shots.json'), json({ ...ON, screenshots: { command: VALUE } }))
writeFileSync(join(R, 'loadouts.json'), json({ ...ON, loadouts: { base: { skills: [VALUE] } } }))
writeFileSync(join(R, 'nested.json'), json({ ...ON, extras: { build: { command: VALUE } } }))
writeFileSync(join(OFF, 'keyon.json'), json({ ownerName: 'Smith', guard: { [KEY]: true } }))

const check = (command, cwd = R) => checkCommand(command, { cwd, hookEnv: {}, git })
const prompt = (hit) => askPrompt(hit.asks, { run: () => '{}', cwd: R, gates: null })
function asks(command, expect, cwd = R) {
  const hit = check(command, cwd)
  assert.equal(hit?.decision, 'ask', `${command} → ${JSON.stringify(hit)}`)
  const text = prompt(hit)
  for (const line of expect) assert.ok(text.includes(line), `missing "${line}" in:\n${text}`)
  assert.ok(!text.includes(VALUE), `a value leaked into the prompt:\n${text}`)
  return text
}
function denies(command, cwd = R) {
  const hit = check(command, cwd)
  assert.equal(hit?.decision, 'deny', `${command} → ${JSON.stringify(hit)}`)
  assert.equal(hit.id, 'settings-write', command)
  return hit
}
const hd = (head, body) => `${head} <<'EOF'\n${body}\nEOF`

describe('ask for repo config writes (#324): key off', () => {
  it('denies every route as before', () => {
    for (const cmd of [`cp keyon.json ${CFG}`, hd(`cat > ${CFG}`, '{}'), hd(`tee ${CFG}`, '{}'), `mv keyon.json ${CFG}`, `cp keyon.json ${LOADOUT}`]) denies(cmd, OFF)
  })
  it('denies a write that would turn the ask on (the key is read from disk)', () => {
    denies(`cp keyon.json ${CFG}`, OFF)
    denies(hd(`cat > ${CFG}`, `{"guard": {"${KEY}": true}}`), OFF)
  })
})

describe('ask for repo config writes (#324): key on, Bash routes that ask', () => {
  it('cp, mv and install of one file onto the repo config ask with a key summary', () => {
    for (const verb of ['cp', 'mv', 'install']) {
      asks(`${verb} new.json ${CFG}`, [`The agent wants to change ${CFG}, this repo's settings for the agent fleet, the board and the guard (${verb} from new.json).`, 'Sections added: branchPrefix.', 'Sections changed: ownerName.', 'read them in the command or its source file', `You are asked because guard.${KEY} is on`])
    }
  })
  it('a quoted heredoc via cat > or tee asks', () => {
    asks(hd(`cat > ${CFG}`, JSON.stringify({ ...ON, packs: ['doppler'] })), ['(a quoted heredoc via cat >)', 'Sections added: packs.'])
    asks(hd(`tee ${CFG}`, JSON.stringify({ ownerName: 'Smith', board: ON.board, guard: ON.guard })), ['(a quoted heredoc via tee)', 'No setting changes: only spacing or key order.'])
  })
  it('from a sub-folder with cd, and the tree loadout file with its loud line', () => {
    asks(`cd sub && cp ../new.json ../${CFG}`, ['Sections changed: ownerName.'])
    asks(`cp loadout.json ${LOADOUT}`, [`The agent wants to change ${LOADOUT}, which picks the skills, MCP servers and zones every new session in this worktree loads`, 'Sections changed: loadout.'])
  })
  it('a guard-section or board-trust change gets the loud line; the opt-in key gets a louder one', () => {
    asks(`cp guard.json ${CFG}`, ['Sections changed: guard.', "⚠ Security-relevant: it changes what the guard blocks, whose board cards agents trust, or a command or loadout that fleet tools run without asking (guard.pluginMarketplaces). Read the values before saying yes."])
    asks(`cp trust.json ${CFG}`, ['⚠ Security-relevant', 'board.reporters.team'])
    asks(`cp keyoff.json ${CFG}`, [`⚠⚠ This changes guard.${KEY}, the setting that lets agents ask to edit this file at all.`])
  })
})

describe('ask for repo config writes (#324): which changes are loud', () => {
  const LOUD = '⚠ Security-relevant'
  it('board hooks, the screenshots command, loadouts and a nested command under any section are loud', () => {
    asks(`cp render.json ${CFG}`, [LOUD, '(board.render)'])
    asks(`cp shots.json ${CFG}`, [LOUD, '(screenshots.command)'])
    asks(`cp loadouts.json ${CFG}`, [LOUD, '(loadouts.base.skills)'])
    asks(`cp nested.json ${CFG}`, [LOUD, '(extras.build.command)'])
  })
  it('an ordinary key stays quiet', () => {
    const text = asks(`cp new.json ${CFG}`, ['Sections changed: ownerName.'])
    assert.ok(!text.includes('⚠'), text)
  })
})

describe('ask for repo config writes (#324): key on, still denied', () => {
  it('writes the guard cannot summarise', () => {
    for (const cmd of [
      `sed -i '' 's/a/b/' ${CFG}`,
      `python3 -c "open('${CFG}','w').write('{}')"`,
      `node -e "require('fs').writeFileSync('${CFG}', '{}')"`,
      `cat > ${CFG} <<EOF\n{"x": "$HOME"}\nEOF`,
      hd(`cat >> ${CFG}`, '{}'),
      hd(`tee -a ${CFG}`, '{}'),
      `echo '{}' | tee ${CFG}`,
      `echo '{}' > ${CFG}`,
      `cp -f new.json ${CFG}`,
      `cp new.json ${CFG} && echo done`,
      `cp $(ls new.json) ${CFG}`,
    ]) denies(cmd)
  })
  it('a source that does not exist or JSON that does not parse denies with the hint', () => {
    assert.match(denies(`cp missing.json ${CFG}`).why, /not an existing file.*Edit\/Write/)
    assert.match(denies(`cp bad.json ${CFG}`).why, /not be valid JSON.*Edit\/Write/)
  })
  it('the same names anywhere but this repo root, symlinks, and the always-denied files', () => {
    denies(`cp new.json sub/${CFG}`)
    denies(`cp new.json ${OTHER}/${CFG}`)
    denies(`cp new.json alias/${CFG}`)
    denies(`cp ${R}/new.json ${CFG}`, LINKED)
    denies(`cp new.json .fleet/diet/${CFG}`)
    denies(`cp new.json ${SETTINGS}`)
    denies(`cp new.json ~/.config/fleet/config.json`)
    denies(`cp new.json ~/.config/fleet/loadouts/x.json`)
  })
})

// The file tools go through the hook itself.
function hook(input, { harness, cwd = R } = {}) {
  const r = spawnSync(process.execPath, [HOOK, ...(harness ? ['--harness', harness] : [])], {
    input: JSON.stringify({ tool_name: input.tool, tool_input: input.args, cwd }),
    encoding: 'utf8',
    env: { ...process.env, CLAUDE_PROJECT_DIR: cwd },
  })
  const out = r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null
  return { decision: out?.permissionDecision ?? 'pass', reason: out?.permissionDecisionReason ?? '' }
}

describe('ask for repo config writes (#324): Edit and Write', () => {
  it('Write and Edit of the repo config ask with the summary; no values', () => {
    const w = hook({ tool: 'Write', args: { file_path: join(R, CFG), content: json({ ...ON, ownerName: VALUE }) } })
    assert.equal(w.decision, 'ask', w.reason)
    assert.match(w.reason, /The agent wants to change fleet\.config\.json, .* \(Write\)\.\n\s+Sections changed: ownerName\.\n\s+Values are not shown here; read them in the change shown with this prompt\./)
    assert.ok(!w.reason.includes(VALUE))
    const e = hook({ tool: 'Edit', args: { file_path: join(R, CFG), old_string: '"team-a"', new_string: `"${VALUE}"` } })
    assert.equal(e.decision, 'ask', e.reason)
    assert.match(e.reason, /board\.reporters\.team/)
    assert.ok(!e.reason.includes(VALUE))
  })
  it('the Edit/Write ask carries the loud line too', () => {
    const w = hook({ tool: 'Write', args: { file_path: join(R, CFG), content: json({ ...ON, screenshots: { command: VALUE } }) } })
    assert.equal(w.decision, 'ask', w.reason)
    assert.match(w.reason, /⚠ Security-relevant: .*\(screenshots\.command\)/)
    assert.ok(!w.reason.includes(VALUE))
  })
  it('a Codex apply_patch onto the config denies (Codex has no ask, and a patch carries only its changed lines)', () => {
    const patch = `*** Begin Patch\n*** Update File: ${join(R, CFG)}\n@@\n-  "ownerName": "Smith",\n+  "ownerName": "Jones",\n*** End Patch`
    const r = hook({ tool: 'apply_patch', args: { command: patch } }, { harness: 'codex' })
    assert.equal(r.decision, 'deny', r.reason)
    assert.match(r.reason, /settings-write/)
  })
  it('denies an Edit it cannot apply, invalid JSON, key off, another repo, a symlink, and on Codex', () => {
    assert.equal(hook({ tool: 'Edit', args: { file_path: join(R, CFG), old_string: 'not there', new_string: 'x' } }).decision, 'deny')
    assert.equal(hook({ tool: 'Write', args: { file_path: join(R, CFG), content: '{ nope' } }).decision, 'deny')
    assert.equal(hook({ tool: 'Write', args: { file_path: join(OFF, CFG), content: '{}' } }, { cwd: OFF }).decision, 'deny')
    assert.equal(hook({ tool: 'Write', args: { file_path: join(OTHER, CFG), content: '{}' } }).decision, 'deny')
    assert.equal(hook({ tool: 'Write', args: { file_path: join(LINKED, CFG), content: '{}' } }, { cwd: LINKED }).decision, 'deny')
    assert.equal(hook({ tool: 'Write', args: { file_path: join(R, SETTINGS), content: '{}' } }).decision, 'deny')
    const codex = hook({ tool: 'Write', args: { file_path: join(R, CFG), content: json(ON) } }, { harness: 'codex' })
    assert.equal(codex.decision, 'deny', 'Codex has no ask: it stays a deny')
  })
})

describe('ask for repo config writes: another worktree of the same repo', () => {
  it('asks for the repo-root config of a sibling worktree, still denies another repo', () => {
    const MAIN = repo('wt-main', ON)
    git(['add', '-A'], MAIN)
    git(['-c', 'user.name=Smith', '-c', 'user.email=s@example.invalid', 'commit', '-qm', 'init'], MAIN)
    const SIB = join(BASE, 'wt-sib')
    git(['worktree', 'add', '-q', '-b', 'feat-x', SIB], MAIN)
    writeFileSync(join(MAIN, 'sib.json'), json({ ...ON, branchPrefix: 'feat-' }))
    asks(`cp sib.json ${SIB}/${CFG}`, ['Sections added: branchPrefix.'], MAIN)
    denies(`cp sib.json ${OTHER}/${CFG}`, MAIN)
  })
})
