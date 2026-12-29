import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { checkPublic, parseDenylist } from '../scripts/check-public.mjs'

const rules = parseDenylist('# comment\n\nacme corp\n')
const folder = (files) => {
  const dir = mkdtempSync(join(tmpdir(), 'check-public-'))
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text)
  return dir
}

test('a clean folder passes', () => {
  assert.deepEqual(checkPublic(folder({ 'a.md': 'hello a@example.com ' + '0'.repeat(32) }), rules), [])
})

test('deny-list terms, home paths, account ids, emails and symlinks fail', () => {
  // built from parts so this file passes its own check
  const dir = folder({
    'a.md': ['Acme Corp', ['', 'Users', 'someone', 'x'].join('/'), '0123456789abcdef'.repeat(2), ['a', 'acme.io'].join('@')].join('\n'),
  })
  symlinkSync('a.md', join(dir, 'link'))
  assert.equal(checkPublic(dir, rules).length, 5)
})

test('the plugins themselves pass the mirror leak check (catches it before the fleet mirror run does)', () => {
  const repo = join(import.meta.dirname, '..', '..', '..')
  const rules = parseDenylist(readFileSync(join(repo, '.github', 'fleet-public-denylist.txt'), 'utf8'))
  assert.deepEqual(checkPublic(join(repo, 'plugins'), rules), [])
})
