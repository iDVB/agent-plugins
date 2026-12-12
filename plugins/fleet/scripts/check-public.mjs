#!/usr/bin/env node
/**
 * Leak check for the published folder: fails if any file name or content matches the deny list (kept
 * outside the folder, never published) or one of the generic shapes below.
 *
 *   node scripts/check-public.mjs <denylist file> [folder]
 */
import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** Shapes that name a machine, an account or a person whatever the deny list says. */
export const GENERIC = [
  ['home path', /\/Users\/(?![*<$])|\/home\/(?!(?:runner|user)\b)[a-z][\w.-]*\//],
  // all-one-character ids are obvious fakes in tests
  ['account id', /(?<![0-9a-f])(?!([0-9a-f])\1{31}(?![0-9a-f]))[0-9a-f]{32}(?![0-9a-f])/i],
  ['email', /\b[\w.+-]+@(?!(?:example\.(?:com|org)|github\.com|anthropic\.com)\b)[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|org|net|io|dev|ca|co|ai|app)\b/i],
]

export function parseDenylist(text) {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .map((l) => [l, new RegExp(l, 'i')])
}

function files(dir, out = []) {
  for (const name of readdirSync(dir).sort()) {
    if (name === '.git' || name === 'node_modules' || name === '.DS_Store') continue
    const path = join(dir, name)
    const stat = lstatSync(path)
    if (stat.isDirectory()) files(path, out)
    else out.push({ path, link: stat.isSymbolicLink() })
  }
  return out
}

/** @returns {string[]} one line per finding */
export function checkPublic(root, rules) {
  const found = []
  const all = [...rules, ...GENERIC]
  for (const { path, link } of files(root)) {
    const rel = relative(root, path)
    if (link) {
      found.push(`${rel}: symlink (publish regular files only)`)
      continue
    }
    for (const [label, re] of all) if (re.test(rel)) found.push(`${rel}: file name matches ${label}`)
    readFileSync(path, 'utf8')
      .split('\n')
      .forEach((line, i) => {
        for (const [label, re] of all) if (re.test(line)) found.push(`${rel}:${i + 1}: ${label}`)
      })
  }
  return found
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [list, folder] = process.argv.slice(2)
  if (!list) {
    console.error('usage: check-public.mjs <denylist file> [folder]')
    process.exit(2)
  }
  const rules = parseDenylist(readFileSync(list, 'utf8'))
  if (rules.length === 0) {
    console.error('check-public: the deny list is empty; refusing to pass')
    process.exit(2)
  }
  const root = resolve(folder ?? join(dirname(fileURLToPath(import.meta.url)), '..'))
  const found = checkPublic(root, rules)
  if (found.length) {
    console.error(found.join('\n'))
    console.error(`check-public: ${found.length} finding(s); nothing may be published`)
    process.exit(1)
  }
  console.log(`check-public: ${files(root).length} files clean (${rules.length} deny rules + ${GENERIC.length} shapes)`)
}
