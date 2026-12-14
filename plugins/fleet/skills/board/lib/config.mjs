import fs from 'node:fs'
import path from 'node:path'

export * from '../core/config.mjs'

export { findConfig } from '../core/node.mjs'

/**
 * The project label for each file (the repo's label rule): the nearest package.json `name` without its
 * `@scope/`; under `plugins/<name>/`, the plugin's name; anything else `repo`. Returns the distinct labels.
 */
export function labelsForFiles(root, files) {
  const labels = new Set()
  for (const f of files) {
    const rel = path.relative(root, path.resolve(root, f))
    const parts = rel.split(path.sep)
    if (parts[0] === 'plugins' && parts.length > 2) {
      labels.add(parts[1])
      continue
    }
    let label = 'repo'
    for (
      let dir = path.dirname(path.resolve(root, rel));
      dir.startsWith(root) && dir !== root;
      dir = path.dirname(dir)
    ) {
      const pkg = path.join(dir, 'package.json')
      if (fs.existsSync(pkg)) {
        const name = JSON.parse(fs.readFileSync(pkg, 'utf8')).name
        if (name) label = name.replace(/^@[^/]+\//, '')
        break
      }
    }
    labels.add(label)
  }
  return [...labels]
}
