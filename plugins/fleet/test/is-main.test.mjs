// #382: scripts reached through a symlinked plugins folder still run their main.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { createClient, writerTransport } from '../skills/board/core/github.mjs'

const fleet = path.resolve(fileURLToPath(import.meta.url), '../..')
const plugins = path.dirname(fleet)

/** A temp folder whose `plugins` is a symlink to this repo's plugins folder, as a second Claude bucket has it. */
function linked() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'is-main-'))
  fs.symlinkSync(plugins, path.join(dir, 'plugins'))
  return path.join(dir, 'plugins', 'fleet')
}

const run = (file, args) => {
  try {
    return execFileSync(file, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (err) {
    return `${err.stdout}${err.stderr}`
  }
}

test('bin/loadout prints through a symlinked plugins folder', () => {
  assert.match(run(path.join(linked(), 'bin', 'loadout'), ['--help']), /usage: loadout/)
})

test('a script run by node through the symlink runs its main', () => {
  const out = run(process.execPath, [path.join(linked(), 'scripts', 'check-public.mjs')])
  assert.match(out, /usage|check-public/i)
})

test('isMain: true for the script node ran, by link or by real path; false for a module node did not start on', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'is-main-unit-'))
  const helper = path.join(fleet, 'scripts', 'lib', 'is-main.mjs')
  fs.writeFileSync(
    path.join(dir, 'probe.mjs'),
    `import { isMain } from ${JSON.stringify(helper)}\nconsole.log(isMain(import.meta.url))\n`,
  )
  fs.symlinkSync(dir, `${dir}-link`)
  assert.equal(run(process.execPath, [path.join(dir, 'probe.mjs')]).trim(), 'true')
  assert.equal(run(process.execPath, [path.join(`${dir}-link`, 'probe.mjs')]).trim(), 'true')
  const { isMain } = await import(helper)
  assert.equal(isMain(pathToFileURL(helper).href), false)
})

test('no plugin script keeps the URL-compare main check', () => {
  const bad = []
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) {
        if (e.name !== 'node_modules' && e.name !== 'test') walk(p)
      } else if (/\.m?js$/.test(e.name)) {
        const s = fs.readFileSync(p, 'utf8')
        if (
          /import\.meta\.url === (pathToFileURL\(process\.argv|`file:\/\/\$\{process\.argv)/.test(s)
        )
          bad.push(path.relative(plugins, p))
      }
    }
  }
  walk(plugins)
  assert.deepEqual(bad, [])
})

test('board: a write that returns nothing names agent-gh, not a TypeError on html_url', async () => {
  const empty = { bin: 'agent-gh', rest: () => null, graphql: () => null }
  const person = { bin: 'gh', rest: () => null, graphql: () => null }
  const client = createClient({ read: person, write: writerTransport({ agent: empty, person }) })
  await assert.rejects(
    client.comment('o/r', 5, 'hi'),
    /agent-gh returned nothing for POST \/repos\/o\/r\/issues\/5\/comments/,
  )
  await assert.rejects(
    client.createIssue('o/r', { title: 't', body: 'b' }),
    /agent-gh returned nothing for POST \/repos\/o\/r\/issues/,
  )
})
