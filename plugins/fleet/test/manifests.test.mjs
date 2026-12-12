import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

// Each plugin can ship two manifests: .claude-plugin/plugin.json (Claude Code) and a root plugin.json (Codex).
const PLUGINS = fileURLToPath(new URL('../..', import.meta.url))
const ROOT = join(PLUGINS, '..')
const read = (p) => JSON.parse(readFileSync(p, 'utf8'))

describe('Claude and Codex manifests', () => {
  const claudeMarket = read(join(ROOT, '.claude-plugin', 'marketplace.json'))
  const codexMarketFile = join(ROOT, '.agents', 'plugins', 'marketplace.json')

  it('a plugin with a root plugin.json has the same name and version as its Claude manifest', () => {
    for (const { name } of claudeMarket.plugins) {
      const codex = join(PLUGINS, name, 'plugin.json')
      if (!existsSync(codex)) continue
      const c = read(join(PLUGINS, name, '.claude-plugin', 'plugin.json'))
      const x = read(codex)
      assert.equal(x.name, c.name, `${name}: name`)
      assert.equal(x.version, c.version, `${name}: version (bump both)`)
    }
  })

  it('the Codex marketplace lists only plugins that exist, with a Codex manifest and hooks file in place', () => {
    if (!existsSync(codexMarketFile)) return
    const m = read(codexMarketFile)
    assert.equal(m.name, claudeMarket.name)
    for (const p of m.plugins) {
      const path = typeof p.source === 'string' ? p.source : p.source.path
      assert.match(path, /^\.\/plugins\/[\w-]+$/)
      const dir = join(ROOT, path)
      const manifest = read(join(dir, 'plugin.json'))
      const hooks = manifest.extensions?.['com.openai']?.hooks
      if (typeof hooks === 'string')
        assert.ok(existsSync(join(dir, hooks)), `${p.name}: ${hooks} missing`)
    }
  })
})
