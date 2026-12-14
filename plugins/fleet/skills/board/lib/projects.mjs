import path from 'node:path'

import { projectForFile } from '../core/projects.mjs'

import { labelsForFiles } from './config.mjs'

export * from '../core/projects.mjs'

/**
 * The owning project or projects of `files` (relative to `root`, or absolute). With `board.projects`:
 * { projects: [names], files: { file: name|null }, unmatched: [files] }. Without: the label rule's labels.
 */
export function resolveFiles(settings, root, files) {
  const rels = files.map((f) =>
    path.relative(root, path.resolve(root, f)).split(path.sep).join('/'),
  )
  if (!settings.configured) {
    const labels = labelsForFiles(root, rels)
    return { by: 'label rule', projects: labels, files: {}, unmatched: [] }
  }
  const byFile = {}
  const names = new Set()
  const unmatched = []
  for (const rel of rels) {
    const p = projectForFile(settings, rel)
    byFile[rel] = p?.name ?? null
    if (p) names.add(p.name)
    else unmatched.push(rel)
  }
  return { by: 'board.projects', projects: [...names], files: byFile, unmatched }
}
