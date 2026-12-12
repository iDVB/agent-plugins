import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

/** `owner/name`: the nearest fleet.config.json `repo`, else what gh says the checkout is. */
export function configRepo(start = process.cwd()) {
  for (let dir = path.resolve(start); ; dir = path.dirname(dir)) {
    const file = path.join(dir, 'fleet.config.json')
    if (fs.existsSync(file)) {
      const repo = JSON.parse(fs.readFileSync(file, 'utf8')).repo
      if (repo) return repo
    }
    if (dir === path.dirname(dir)) break
  }
  return execFileSync('gh', ['repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner'], { encoding: 'utf8' }).trim()
}
