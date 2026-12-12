import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

// Context budgets (#219, #235): skill bodies stay small (detail lives in references/), and only the `fleet` router is
// listed to the model; the other fleet skills are person-only commands that cost no listing tokens.
const PLUGINS = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const skills = (plugin) =>
  readdirSync(join(PLUGINS, plugin, 'skills')).map((name) => ({ name, text: readFileSync(join(PLUGINS, plugin, 'skills', name, 'SKILL.md'), 'utf8') }))

test('fleet and guard skill bodies stay under 2.4k chars', () => {
  for (const { name, text } of [...skills('fleet'), ...skills('guard')]) assert.ok(text.length <= 2400, `${name}: ${text.length} chars`)
})

test('only the fleet router is model-invocable; its description stays short', () => {
  for (const { name, text } of skills('fleet')) {
    const front = text.split('---')[1]
    if (name === 'fleet') {
      assert.doesNotMatch(front, /disable-model-invocation/)
      assert.ok(/^description: (.*)$/m.exec(front)[1].length <= 250, 'router description')
    } else assert.match(front, /^disable-model-invocation: true$/m, name)
  }
})
