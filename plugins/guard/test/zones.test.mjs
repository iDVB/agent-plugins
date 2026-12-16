import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import { checkCommand, checkMcpAccess, mcpServerOf, zoneOf } from '../secret-guard/lib/agent-guard.mjs'
import { mergeZones, zonesOf } from '../secret-guard/lib/config.mjs'

// Zones and the per-loadout MCP check (#258).
const GUARD = join(dirname(fileURLToPath(import.meta.url)), '..')
const PRE = join(GUARD, 'secret-guard', 'pretooluse.mjs')
const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'zones-')))
const MAIL = join(ROOT, 'Mail')
const ZONES = { mail: { paths: [MAIL, join(ROOT, 'data', '*', 'inbox')], mcp: ['mail-server', 'claude_ai_Gmail'] }, finance: { paths: [join(ROOT, 'money')], mcp: ['monarch'] } }

const env = (o = {}) => ({ FLEET_LOADOUT: 'dev', ...o })
const cmd = (command, hookEnv = {}, cwd = ROOT) => checkCommand(command, { cwd, zones: ZONES, hookEnv })

describe('zones config (#258)', () => {
  it('reads zones from a config file: ~ is home, relative paths are the file folder, a trailing /** is dropped', () => {
    const z = zonesOf({ zones: { mail: { paths: ['~/Mail/**', 'data/x/'], mcp: ['m'] }, 'bad name': {}, x: 'no' } }, '/repo', '/h/u')
    assert.deepEqual(z, { mail: { paths: ['/h/u/Mail', '/repo/data/x'], mcp: ['m'] } })
  })

  it('unions zones by name across layers (a layer only adds)', () => {
    const z = mergeZones({ mail: { paths: ['/a'], mcp: ['m'] } }, { mail: { paths: ['/b'], mcp: ['m', 'n'] }, f: { paths: [], mcp: ['x'] } })
    assert.deepEqual(z, { mail: { paths: ['/a', '/b'], mcp: ['m', 'n'] }, f: { paths: [], mcp: ['x'] } })
  })
})

describe('zone paths in shell commands (#258)', () => {
  it('denies a path in a zone the session does not hold; no FLEET_ZONES holds nothing', () => {
    for (const c of [`cat ${MAIL}/a.eml`, 'cat Mail/a.eml', 'cp ./Mail/x /tmp/y', `ls ${ROOT}/data/acme/inbox`, `cat ${ROOT}/money/2026.csv`, `rg x ${ROOT}/{Mail,other}`]) {
      assert.equal(cmd(c, {})?.id, 'zone', c)
    }
    assert.equal(cmd('cat Mail/a.eml', { FLEET_ZONES: 'finance' })?.id, 'zone')
  })

  it('allows the zone to its holder and leaves other paths alone', () => {
    assert.equal(cmd(`cat ${MAIL}/a.eml`, { FLEET_ZONES: 'mail' }), null)
    assert.equal(cmd(`cat ${ROOT}/money/x`, { FLEET_ZONES: 'mail,finance' }), null)
    assert.equal(cmd(`cat ${ROOT}/Mailbox/x`, {}), null)
    assert.equal(cmd(`ls ${ROOT}`, {}), null)
    assert.equal(cmd('echo hi', {}), null)
  })

  it('denies a recursive read or search over a parent of an unheld zone', () => {
    for (const c of [`grep -r token ${ROOT}`, `find ${ROOT} -name '*.eml' -exec cat {} \\;`, `tar czf /tmp/x.tgz ${ROOT}`, `find ${ROOT} | xargs cat`]) {
      assert.equal(cmd(c, {})?.id, 'zone', c)
    }
    assert.equal(cmd(`grep -r token ${ROOT}`, { FLEET_ZONES: 'mail,finance' }), null)
  })

  it('zoneOf: inside, parent, glob segments both ways', () => {
    const z = { env: {}, zones: ZONES, held: new Set() }
    assert.deepEqual(zoneOf(`${MAIL}/x`, ROOT, z), { zone: 'mail', text: `${MAIL}/x`, ancestor: false })
    assert.equal(zoneOf(ROOT, ROOT, z)?.ancestor, true)
    assert.equal(zoneOf(`${ROOT}/M*/x`, ROOT, z)?.zone, 'mail')
    assert.equal(zoneOf(`${ROOT}/data/acme/inbox/1`, ROOT, z)?.zone, 'mail')
    assert.equal(zoneOf(`${ROOT}/data/acme/sent/1`, ROOT, z), null)
    assert.equal(zoneOf('https://example.com/Mail', ROOT, z), null)
  })
})

describe('MCP servers: zones and FLEET_MCP (#258)', () => {
  const access = (tool, hookEnv) => checkMcpAccess(tool, { hookEnv, zones: ZONES })

  it('names the server of a tool', () => {
    assert.equal(mcpServerOf('mcp__plugin_memory_mem__search'), 'plugin_memory_mem')
    assert.equal(mcpServerOf('mcp__remote-devices__Claude_Browser__click'), 'remote-devices')
    assert.equal(mcpServerOf('Read'), null)
  })

  it('denies a zone server to a session that does not hold the zone, loadout or not', () => {
    assert.equal(access('mcp__mail-server__send', {})?.id, 'zone')
    assert.equal(access('mcp__claude_ai_Gmail__search', env({ FLEET_MCP: '*' }))?.id, 'zone')
    assert.equal(access('mcp__mail-server__send', { FLEET_ZONES: 'mail' }), null)
  })

  it('on a loadout with FLEET_MCP, allows only the listed servers', () => {
    assert.equal(access('mcp__docs__q', env({ FLEET_MCP: 'docs,plugin_memory_mem' })), null)
    assert.equal(access('mcp__plugin_memory_mem__q', env({ FLEET_MCP: 'docs,plugin_memory_mem' })), null)
    assert.equal(access('mcp__other__q', env({ FLEET_MCP: 'docs' }))?.id, 'loadout-mcp')
    assert.equal(access('mcp__docs__q', env({ FLEET_MCP: '' }))?.id, 'loadout-mcp')
    assert.match(access('mcp__other__q', env({ FLEET_MCP: '' })).why, /no servers/)
    // the +artifact loadout lists the built-in claude-artifacts server (#436)
    assert.equal(access('mcp__claude-artifacts__publish', env({ FLEET_MCP: 'claude-artifacts,claude-in-chrome' })), null)
    assert.equal(access('mcp__claude-artifacts__publish', env({ FLEET_MCP: 'claude-in-chrome' }))?.id, 'loadout-mcp')
    // listed by its display name: compared in tool-name form
    assert.equal(access('mcp__claude_ai_Google_Drive__x', env({ FLEET_MCP: 'claude.ai Google Drive' })), null)
  })

  it('does not limit a session without a loadout or from a launcher older than FLEET_MCP', () => {
    assert.equal(access('mcp__other__q', { FLEET_MCP: 'docs' }), null)
    assert.equal(access('mcp__other__q', env()), null)
  })
})

describe('the PreToolUse hook (#258)', () => {
  const repo = join(ROOT, 'repo')
  mkdirSync(join(repo, 'Mail'), { recursive: true })
  writeFileSync(join(repo, 'fleet.config.json'), JSON.stringify({ zones: { mail: { paths: ['Mail'], mcp: ['mail-server'] } } }))
  const pre = (tool_name, tool_input, extra = {}) => {
    const out = execFileSync(process.execPath, [PRE], {
      input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name, tool_input, cwd: repo }),
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: ROOT, CLAUDE_PROJECT_DIR: repo, ...extra },
    })
    return out.trim() === '' ? {} : (JSON.parse(out).hookSpecificOutput ?? {})
  }

  it('denies the file tools in an unheld zone and allows them to the holder', () => {
    assert.equal(pre('Read', { file_path: join(repo, 'Mail', 'a.eml') }).permissionDecision, 'deny')
    assert.equal(pre('Write', { file_path: join(repo, 'Mail', 'b.eml'), content: 'x' }).permissionDecision, 'deny')
    assert.equal(pre('Glob', { pattern: 'Mail/**' }).permissionDecision, 'deny')
    assert.equal(pre('Grep', { pattern: 'x' }).permissionDecision, 'deny') // a search over the repo walks into Mail
    assert.match(pre('Read', { file_path: join(repo, 'Mail', 'a.eml') }).permissionDecisionReason, /zone "mail"/)
    assert.equal(pre('Read', { file_path: join(repo, 'Mail', 'a.eml') }, { FLEET_ZONES: 'mail' }).permissionDecision, undefined)
    assert.equal(pre('Read', { file_path: join(repo, 'fleet.config.json') }).permissionDecision, undefined)
  })

  it('denies shell commands and MCP tools by the same rules', () => {
    assert.equal(pre('Bash', { command: 'cat Mail/a.eml' }).permissionDecision, 'deny')
    assert.equal(pre('mcp__mail-server__send', {}).permissionDecision, 'deny')
    assert.equal(pre('mcp__mail-server__send', {}, { FLEET_ZONES: 'mail' }).permissionDecision, undefined)
    assert.equal(pre('mcp__docs__q', {}, { FLEET_LOADOUT: 'dev', FLEET_MCP: 'other' }).permissionDecision, 'deny')
    assert.equal(pre('mcp__docs__q', {}, { FLEET_LOADOUT: 'dev', FLEET_MCP: 'docs' }).permissionDecision, undefined)
  })
})
