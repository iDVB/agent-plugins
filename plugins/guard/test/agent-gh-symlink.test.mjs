// #382: agent-gh reached through a symlinked plugins folder runs (it used to exit 0 and print nothing).
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const guard = path.resolve(fileURLToPath(import.meta.url), '../..')

test('bin/agent-gh prints its usage through a symlinked plugins folder', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-gh-link-'))
  fs.symlinkSync(path.dirname(guard), path.join(dir, 'plugins'))
  const r = spawnSync(path.join(dir, 'plugins', 'guard', 'bin', 'agent-gh'), ['--help'], {
    encoding: 'utf8',
  })
  assert.match(`${r.stdout}${r.stderr}`, /usage: agent-gh/)
})

test('guard isMain: true by link, false for a module node did not start on', async () => {
  const helper = path.join(guard, 'tools', 'lib', 'is-main.mjs')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-is-main-'))
  fs.writeFileSync(
    path.join(dir, 'probe.mjs'),
    `import { isMain } from ${JSON.stringify(helper)}\nconsole.log(isMain(import.meta.url))\n`,
  )
  fs.symlinkSync(dir, `${dir}-link`)
  const r = spawnSync(process.execPath, [path.join(`${dir}-link`, 'probe.mjs')], {
    encoding: 'utf8',
  })
  assert.equal(r.stdout.trim(), 'true')
  const { isMain } = await import(helper)
  assert.equal(isMain(pathToFileURL(helper).href), false)
})
