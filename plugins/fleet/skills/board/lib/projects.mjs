import path from 'node:path'

import { labelsForFiles } from './config.mjs'
import { PROJECT_NAME, resolverSettings } from './resolver.mjs'

/**
 * Projects on a multi-project board, from fleet.config.json:
 *
 *   "board": {
 *     "projectField": "Project",                 optional: the single-select field that names a card's project
 *     "projects": {
 *       "<name>": {
 *         "paths": ["apps/api/**"],              files that belong to it (globs: ** any depth, * within a folder)
 *         "label": "api",                        optional: its label (default: the name)
 *         "option": "API",                       optional: its option in the Project field (default: the name)
 *         "reviewUrl": "https://{stage}.api.example.test"   optional: where a stage deploy is reviewed
 *       }
 *     }
 *   }
 *
 * Without `board.projects` a project is the repo's label rule (`labelsForFiles`) and no field is written.
 */
export const DEFAULT_PROJECT_FIELD = 'Project'

export function projectSettings(board = {}) {
  const raw = board.projects ?? {}
  const projects = Object.entries(raw).map(([name, p]) => ({
    name,
    paths: [p?.paths ?? []].flat().map(String),
    label: p?.label ?? name,
    option: p?.option ?? name,
    reviewUrl: p?.reviewUrl ?? null,
  }))
  const resolver = resolverSettings(board)
  return {
    configured: projects.length > 0,
    field: board.projectField ?? DEFAULT_PROJECT_FIELD,
    fieldConfigured: Boolean(board.projectField) || projects.length > 0 || Boolean(resolver),
    projects,
    resolver,
  }
}

/**
 * A project the resolver named, as a project: the board.projects entry it names (by name, label or option), else
 * one whose label and option are the name (or what the resolver gave).
 */
export function projectFromResolver(settings, p) {
  const want = String(p.name).toLowerCase()
  const known = settings.projects.find((x) =>
    [x.name, x.label, x.option].some((v) => String(v).toLowerCase() === want),
  )
  if (known) return known
  return {
    name: p.name,
    paths: [],
    label: p.label ?? p.name,
    option: p.option ?? p.name,
    reviewUrl: p.reviewUrl ?? null,
  }
}

/** A path glob as a RegExp: `**` any depth, `*` and `?` within one folder; a trailing `/` means everything under it. */
export function globRegExp(glob) {
  let g = String(glob).replace(/^\.\//, '')
  if (g.endsWith('/')) g += '**'
  let re = ''
  for (let i = 0; i < g.length; i++) {
    const ch = g[i]
    if (ch === '*' && g[i + 1] === '*') {
      i++
      if (g[i + 1] === '/') {
        i++
        re += '(?:.*/)?'
      } else re += '.*'
    } else if (ch === '*') re += '[^/]*'
    else if (ch === '?') re += '[^/]'
    else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${re}$`)
}

/** How specific a glob is: the length of its text before the first wildcard. */
const specificity = (glob) => String(glob).split(/[*?]/)[0].length

/** The project a repo-relative file belongs to (the most specific matching glob wins), or null. */
export function projectForFile(settings, rel) {
  let best = null
  for (const p of settings.projects)
    for (const g of p.paths)
      if (globRegExp(g).test(rel) || globRegExp(`${g.replace(/\/$/, '')}/**`).test(rel)) {
        const s = specificity(g)
        if (!best || s > best.s) best = { p, s }
      }
  return best?.p ?? null
}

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

/** A review URL pattern as a RegExp: `{stage}` (and any other `{name}`) matches one host label or path part. */
export function reviewUrlRegExp(pattern) {
  const parts = String(pattern).split(/(\{[a-zA-Z]+\})/)
  const re = parts
    .map((p) =>
      /^\{[a-zA-Z]+\}$/.test(p) ? '([^./?#]+)' : p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
    )
    .join('')
  return new RegExp(`^${re.replace(/\/$/, '')}(?:[/?#].*)?$`, 'i')
}

/** The projects whose review URL pattern matches `url`, with the stage it names. */
export function resolveUrl(settings, url) {
  const hits = []
  for (const p of settings.projects) {
    if (!p.reviewUrl) continue
    const m = reviewUrlRegExp(p.reviewUrl).exec(String(url).trim())
    if (m) {
      const names = [...p.reviewUrl.matchAll(/\{([a-zA-Z]+)\}/g)].map((x) => x[1])
      const vars = Object.fromEntries(names.map((n, i) => [n, m[i + 1]]))
      hits.push({ project: p.name, ...(vars.stage ? { stage: vars.stage } : {}) })
    }
  }
  return hits
}

/** A project's review URL for a stage, or null when it has no pattern. Only https URLs come out. */
export function reviewUrlFor(project, stage) {
  if (!project?.reviewUrl) return null
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/.test(String(stage)))
    throw new Error(`stage "${stage}" can't go in a URL (letters, digits, -)`)
  const url = project.reviewUrl.replace(/\{stage\}/g, stage)
  if (!/^https:\/\/[^\s{}]+$/.test(url))
    throw new Error(
      `board.projects.${project.name}.reviewUrl must be an https URL with only {stage}`,
    )
  return url
}

/**
 * The configured project named `want` (by name, label or option, any case), or throws listing them. With a
 * resolver any plain name is a project (the resolver may name projects board.projects doesn't list).
 */
export function findProject(settings, want) {
  const w = String(want).toLowerCase()
  const hit = settings.projects.find((p) =>
    [p.name, p.label, p.option].some((x) => String(x).toLowerCase() === w),
  )
  if (!hit && settings.resolver && PROJECT_NAME.test(String(want)))
    return projectFromResolver(settings, { name: String(want) })
  if (!hit)
    throw new Error(
      `no project "${want}" in board.projects (have: ${settings.projects.map((p) => p.name).join(', ') || 'none'})`,
    )
  return hit
}

/** The project a card belongs to, from its labels: the first configured project whose label it carries. */
export function projectOfLabels(settings, labels = []) {
  const set = new Set(labels)
  return settings.projects.find((p) => set.has(p.label)) ?? null
}

/** A GitHub issue form (YAML) with the Project dropdown, for `.github/ISSUE_TEMPLATE/`. Printed, never written. */
export function issueForm(
  settings,
  { name = 'Card', labels = [], rules = null, cardFields = {} } = {},
) {
  const q = (s) => JSON.stringify(String(s))
  const lines = [
    `name: ${q(name)}`,
    `description: ${q('A card for the board')}`,
    ...(labels.length ? [`labels: [${labels.map(q).join(', ')}]`] : []),
    'body:',
  ]
  if (rules)
    lines.push(
      '  - type: markdown',
      '    attributes:',
      `      value: ${q(`Before you file, read the card rules: \`${rules}\``)}`,
    )
  if (settings.projects.length)
    lines.push(
      '  - type: dropdown',
      '    id: project',
      '    attributes:',
      `      label: ${q(settings.field)}`,
      '      options:',
      ...settings.projects.map((p) => `        - ${q(p.option)}`),
      '    validations:',
      '      required: true',
    )
  for (const f of Object.values(cardFields))
    if (f.options.length)
      lines.push(
        '  - type: dropdown',
        `    id: ${f.key}`,
        '    attributes:',
        `      label: ${q(f.field ?? f.key)}`,
        '      options:',
        ...f.options.map((o) => `        - ${q(o)}`),
      )
  lines.push(
    '  - type: textarea',
    '    id: what',
    '    attributes:',
    `      label: ${q('What happened, and what did you expect?')}`,
    '    validations:',
    '      required: true',
  )
  return `${lines.join('\n')}\n`
}
