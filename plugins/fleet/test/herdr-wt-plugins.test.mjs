import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const HERDR_WT = fileURLToPath(new URL('../bin/herdr-wt', import.meta.url))
const hasZsh = spawnSync('zsh', ['-c', 'true']).status === 0 && spawnSync('jq', ['--version']).status === 0

/**
 * A temp repo, fake marketplaces and stub `herdr` + `claude` that append every call to one log (claude lines carry
 * their folder and whether a config-dir variable was set). Nothing here runs a real install or creates a real tree.
 */
function setup({ allowed = ['good'], always = ['extras', 'odd'], records = [], fail = [] } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'herdr-wt-plug-'))
  const repo = join(root, 'repo')
  const stubs = join(root, 'stubs')
  const home = join(root, 'home')
  for (const d of [repo, stubs, join(home, '.config', 'fleet')]) mkdirSync(d, { recursive: true })
  const git = (...a) => assert.equal(spawnSync('git', a, { cwd: repo }).status, 0, `git ${a.join(' ')}`)
  git('init', '-q', '-b', 'main')
  writeFileSync(join(repo, 'README.md'), 'x\n')
  const files = ['README.md']
  if (allowed) {
    writeFileSync(join(repo, 'fleet.config.json'), JSON.stringify({ guard: { pluginMarketplaces: allowed } }))
    files.push('fleet.config.json')
  }
  git('add', ...files)
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'init')
  writeFileSync(join(home, '.config', 'fleet', 'config.json'), JSON.stringify({ loadouts: { always: { add: { plugins: always } } } }))

  const market = (name, plugins) => {
    const dir = join(root, 'markets', name)
    mkdirSync(join(dir, '.claude-plugin'), { recursive: true })
    writeFileSync(join(dir, '.claude-plugin', 'marketplace.json'), JSON.stringify({ name, plugins }))
    return { name, source: 'github', installLocation: dir }
  }
  const markets = [
    market('good', [{ name: 'fleet', version: '2.0.0', source: './plugins/fleet' }, { name: 'guard', version: '1.0.0', source: './plugins/guard' }, { name: 'extras', version: '0.3.0', source: './plugins/extras' }]),
    market('other', [{ name: 'odd', version: '1.0.0', source: './odd' }]),
  ]
  writeFileSync(join(root, 'markets.json'), JSON.stringify(markets))
  writeFileSync(join(root, 'records.json'), JSON.stringify(records))
  writeFileSync(join(root, 'fail.txt'), fail.join('\n') + '\n')

  const log = join(root, 'calls.log')
  writeFileSync(
    join(stubs, 'herdr'),
    `#!/bin/sh
printf 'herdr %s\\n' "$*" >> '${log}'
case "$1 $2" in
  "worktree open") echo '{"result":{"workspace":{"workspace_id":"w1"},"root_pane":{"pane_id":"w1:p1"},"already_open":false}}' ;;
  "pane get") echo '{"result":{"pane":{}}}' ;;
  "pane read") echo '% ' ;;
  *) echo '{}' ;;
esac
`,
  )
  const init = JSON.stringify({ type: 'system', subtype: 'init', claude_code_version: '9.9.9', tools: ['Bash'], skills: [], plugins: [], mcp_servers: [] })
  writeFileSync(
    join(stubs, 'claude'),
    `#!/bin/sh
[ "$1" = "--version" ] && { echo "9.9.9 (Claude Code)"; exit 0; }
if [ "$1" = "plugin" ]; then
  printf 'claude %s | cwd=%s | cfg=%s\\n' "$*" "$(pwd -P)" "\${CLAUDE_CONFIG_DIR-unset}" >> '${log}'
  case "$2 $3" in
    "marketplace list") cat '${join(root, 'markets.json')}'; exit 0 ;;
    "list --json") cat '${join(root, 'records.json')}'; exit 0 ;;
    "install "*) grep -qxF "$3" '${join(root, 'fail.txt')}' && { echo "Error: network down" >&2; exit 1; }; exit 0 ;;
    *) exit 0 ;;
  esac
fi
echo '${init}'
`,
  )
  chmodSync(join(stubs, 'herdr'), 0o755)
  chmodSync(join(stubs, 'claude'), 0o755)
  const env = { ...process.env, PATH: `${stubs}:${process.env.PATH}`, HOME: home, HERDR_PANE_ID: '', FLEET_ROLE: '', FLEET_COORDINATOR: '' }
  delete env.CLAUDE_CONFIG_DIR
  const run = (...args) => spawnSync('zsh', [HERDR_WT, ...args], { cwd: repo, encoding: 'utf8', env })
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [])
  const plugin = () => calls().filter((c) => c.startsWith('claude plugin'))
  const changes = () => plugin().filter((c) => / plugin (install|uninstall) /.test(c))
  return { root, repo, run, calls, plugin, changes, wt: (n) => join(root, `repo-${n}`) }
}

describe('herdr-wt installs no plugins per tree', { skip: !hasZsh && 'needs zsh and jq' }, () => {
  it('runs no `claude plugin` command: the account\'s user-scope install serves every tree', () => {
    const t = setup()
    const r = t.run('demo')
    assert.equal(r.status, 0, r.stderr)
    assert.equal(t.plugin().length, 0)
    assert.doesNotMatch(r.stderr, /plugins:/)
    assert.ok(t.calls().some((c) => c.startsWith('herdr agent start feat-demo')))
  })

  it('still accepts --no-plugins (a no-op)', () => {
    const t = setup()
    const r = t.run('skip', '--no-plugins')
    assert.equal(r.status, 0, r.stderr)
    assert.equal(t.plugin().length, 0)
  })
})
