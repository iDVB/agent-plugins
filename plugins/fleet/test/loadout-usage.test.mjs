import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { main, parseMcp, slugOf, usage } from '../scripts/loadout-usage.mjs'

const NOW = Date.parse('2026-12-12T12:00:00Z')
const day = (n) => new Date(NOW - n * 86400000).toISOString()
const SECRET = 'do-not-print-this-text'
const tool = (name, input, ago = 1) => JSON.stringify({ type: 'assistant', timestamp: day(ago), message: { content: [{ type: 'text', text: SECRET }, { type: 'tool_use', id: 'x', name, input }] } })
const typed = (cmd, ago = 1) => JSON.stringify({ type: 'user', timestamp: day(ago), message: { content: `<command-name>/${cmd}</command-name>\n<command-args>${SECRET}</command-args>` } })
const result = JSON.stringify({ type: 'user', timestamp: day(1), message: { content: [{ type: 'tool_result', tool_use_id: 'x', content: SECRET }] } })

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'fleet-usage-'))
  const repo = '/work/repo'
  const tree = '/work/repo-feat.x'
  const dir = (p) => join(home, 'projects', slugOf(p))
  mkdirSync(join(dir(repo), 's1', 'subagents'), { recursive: true })
  mkdirSync(dir(tree), { recursive: true })
  writeFileSync(
    join(dir(repo), 's1.jsonl'),
    [
      typed('fleet:tree'),
      tool('Skill', { skill: 'cloudflare-platform', args: SECRET }),
      tool('Bash', { command: SECRET }),
      result,
      tool('mcp__plugin_acmemem_acmemem__memory_recall', { query: SECRET }),
      tool('mcp__cloudflare-docs__search_cloudflare_documentation', { query: SECRET }),
      tool('Skill', { skill: 'old-skill' }, 45),
      'not json',
    ].join('\n'),
  )
  writeFileSync(join(dir(repo), 's1', 'subagents', 'agent-a.jsonl'), [tool('Read', { file_path: SECRET }), tool('Skill', { skill: `${SECRET} with spaces` })].join('\n'))
  writeFileSync(
    join(dir(repo), 's2.jsonl'),
    [tool('Skill', { skill: 'cloudflare-platform' }), tool('Skill', { skill: 'cloudflare-platform' }), tool('Agent', { subagent_type: 'security:scanner', prompt: SECRET })].join('\n'),
  )
  writeFileSync(join(dir(tree), 's3.jsonl'), [tool('mcp__plugin_acmemem_acmemem__memory_remember', {}), typed('compact')].join('\n'))
  // A transcript last touched 60 days ago is skipped without reading.
  writeFileSync(join(dir(repo), 'old.jsonl'), tool('Skill', { skill: 'ancient' }, 60))
  utimesSync(join(dir(repo), 'old.jsonl'), new Date(NOW - 60 * 86400000), new Date(NOW - 60 * 86400000))
  // Another repo's folder is never read.
  mkdirSync(dir('/work/other'), { recursive: true })
  writeFileSync(join(dir('/work/other'), 's9.jsonl'), tool('Skill', { skill: 'elsewhere' }))
  return { home, repo, tree }
}

const row = (u, kind, name) => u.items[kind].find((r) => r.name === name)

test('slug and MCP names', () => {
  assert.equal(slugOf('/home/user/my.repo'), '-home-user-my-repo')
  assert.deepEqual(parseMcp('mcp__plugin_acmemem_acmemem__memory_recall'), { server: 'plugin_acmemem_acmemem', tool: 'memory_recall', plugin: 'acmemem' })
  assert.deepEqual(parseMcp('mcp__cloudflare-docs__search'), { server: 'cloudflare-docs', tool: 'search', plugin: null })
  assert.equal(parseMcp('Bash'), null)
})

test('counts calls and sessions per name over every given path, within the window', () => {
  const { home, repo, tree } = fixture()
  const u = usage({ paths: [repo, tree], days: 30, env: { CLAUDE_CONFIG_DIR: home }, now: NOW })
  assert.equal(u.sessions, 3)
  assert.deepEqual(row(u, 'skills', 'cloudflare-platform'), { name: 'cloudflare-platform', calls: 3, sessions: 2 })
  assert.equal(u.items.skills[0].name, 'cloudflare-platform', 'most sessions first')
  assert.equal(row(u, 'skills', 'old-skill'), undefined, 'entry older than the window')
  assert.equal(row(u, 'skills', 'ancient'), undefined, 'file older than the window')
  assert.equal(row(u, 'skills', 'elsewhere'), undefined, 'other repo')
  assert.deepEqual(row(u, 'skills', '(unnamed)'), { name: '(unnamed)', calls: 1, sessions: 1 }, 'non-name input is not echoed')
  assert.deepEqual(row(u, 'commands', 'fleet:tree'), { name: 'fleet:tree', calls: 1, sessions: 1 })
  assert.ok(row(u, 'commands', 'compact'))
  assert.deepEqual(row(u, 'mcp', 'plugin_acmemem_acmemem'), { name: 'plugin_acmemem_acmemem', calls: 2, sessions: 2 })
  assert.ok(row(u, 'mcpTools', 'mcp__cloudflare-docs__search_cloudflare_documentation'))
  assert.deepEqual(row(u, 'plugins', 'acmemem'), { name: 'acmemem', calls: 2, sessions: 2 })
  assert.ok(row(u, 'plugins', 'fleet'), 'typed plugin command')
  assert.ok(row(u, 'plugins', 'security'), 'plugin agent')
  assert.deepEqual(row(u, 'agents', 'security:scanner'), { name: 'security:scanner', calls: 1, sessions: 1 })
  assert.deepEqual(row(u, 'tools', 'Read'), { name: 'Read', calls: 1, sessions: 1 }, 'subagent counts toward its session')
  assert.equal(row(u, 'tools', 'Skill').calls, 4)
})

test('output carries names and counts only, never message or input text', () => {
  const { home, repo, tree } = fixture()
  for (const flags of [[], ['--json']]) {
    let text = ''
    main(['--path', repo, '--path', tree, ...flags], { env: { CLAUDE_CONFIG_DIR: home }, out: (s) => (text += s) })
    assert.doesNotMatch(text, new RegExp(SECRET))
    assert.match(text, /cloudflare-platform/)
  }
})

test('default paths are the repo worktrees from git; --this-tree keeps only cwd', () => {
  const { home, repo, tree } = fixture()
  const run = () => ({ status: 0, stdout: `worktree ${repo}\nHEAD abc\n\nworktree ${tree}\nHEAD def\n` })
  let text = ''
  main(['--days', '3650'], { env: { CLAUDE_CONFIG_DIR: home }, cwd: tree, run, out: (s) => (text = s) })
  assert.match(text, /^\d+ sessions in 2 path\(s\)/)
  main(['--this-tree', '--days', '3650'], { env: { CLAUDE_CONFIG_DIR: home }, cwd: tree, run, out: (s) => (text = s) })
  assert.match(text, /^1 sessions in 1 path\(s\)/)
  assert.throws(() => main(['--days', 'x'], { env: { CLAUDE_CONFIG_DIR: home }, out() {} }), /positive number/)
})
