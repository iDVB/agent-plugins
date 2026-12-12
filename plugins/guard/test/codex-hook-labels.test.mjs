import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { it } from 'node:test'

// Codex's /hooks list names a hook by its statusMessage ("Unnamed hook" without one), and the person trusts each
// hook there by name.
it('every Codex hook has a statusMessage label naming its plugin', () => {
  const file = new URL('../hooks/codex.json', import.meta.url)
  const plugin = JSON.parse(readFileSync(new URL('../plugin.json', import.meta.url), 'utf8')).name
  for (const [event, groups] of Object.entries(JSON.parse(readFileSync(file, 'utf8')).hooks))
    for (const group of groups)
      for (const hook of group.hooks)
        assert.match(hook.statusMessage ?? '', new RegExp(`^${plugin}: \\S`), `${event}: ${hook.command}`)
})
