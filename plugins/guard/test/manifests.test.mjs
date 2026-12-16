import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

// guard ships two manifests: .claude-plugin/plugin.json (Claude Code) and a root plugin.json (Codex).
const GUARD = fileURLToPath(new URL('..', import.meta.url))
const ROOT = join(GUARD, '..', '..')
const read = (p) => JSON.parse(readFileSync(p, 'utf8'))

describe('guard manifests', () => {
  const claude = read(join(GUARD, '.claude-plugin', 'plugin.json'))
  const codex = read(join(GUARD, 'plugin.json'))

  it('the Claude manifest, the Codex manifest and the Claude marketplace agree on name and version', () => {
    assert.equal(codex.name, 'guard')
    assert.equal(claude.name, 'guard')
    assert.equal(codex.version, claude.version, 'bump both')
    const entry = read(join(ROOT, '.claude-plugin', 'marketplace.json')).plugins.find(
      (p) => p.name === 'guard',
    )
    assert.equal(entry?.version, claude.version, '.claude-plugin/marketplace.json guard version')
  })

  it("the Codex manifest declares no hooks: guard's Codex hooks live in the codex-hooks plugin (#472)", () => {
    assert.equal(codex.extensions?.['com.openai']?.hooks, undefined)
    assert.ok(existsSync(join(ROOT, 'plugins', 'codex-hooks', 'hooks', 'codex.json')))
  })

  it('the Codex marketplace lists guard from its folder', () => {
    const file = join(ROOT, '.agents', 'plugins', 'marketplace.json')
    if (!existsSync(file)) return // the public mirror may lay it out elsewhere
    const entry = read(file).plugins.find((p) => p.name === 'guard')
    assert.equal(entry?.source?.path, './plugins/guard')
  })
})
