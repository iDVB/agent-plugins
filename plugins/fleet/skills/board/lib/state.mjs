import fs from 'node:fs'
import path from 'node:path'

/**
 * The board state file (`.fleet/board/<branch>.json`) is written by three scripts: the pane's refresher (groups,
 * updated), the watch (seen, since, replyOffset, replySeen, ghReplies), `board need` (notes) and `board watch` filter flags (filters). Each one patches
 * only its own keys on a fresh read and replaces the file atomically, so none of them overwrites another's keys.
 */
export function readState(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

/** Re-reads the file, applies `fn(state) → patch` (null: no write) and renames a temp file over it. */
export function patchState(file, fn) {
  let s = {}
  try {
    s = readState(file)
  } catch (e) {
    if (e.code !== 'ENOENT') throw e
  }
  const patch = fn(s)
  if (!patch) return s
  const next = { ...s, ...patch }
  for (const [k, v] of Object.entries(patch)) if (v === undefined) delete next[k]
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n')
  fs.renameSync(tmp, file)
  return next
}

/** `.fleet/board/<branch>.json` under the git top level `root`. */
export const defaultStatePath = (root, branch) =>
  path.join(root, '.fleet/board', `${String(branch).replace(/[^A-Za-z0-9._-]/g, '-')}.json`)
