import { spawnSync } from 'node:child_process'

import { PROJECT_NAME, resolverText } from '../core/resolver-rules.mjs'

export * from '../core/resolver-rules.mjs'

function parseOutput(stdout) {
  const text = String(stdout ?? '').trim()
  const tries = [
    text,
    text
      .split('\n')
      .filter((l) => l.trim())
      .pop() ?? '',
  ]
  for (const t of tries) {
    try {
      const v = JSON.parse(t)
      if (v && typeof v === 'object' && !Array.isArray(v)) return v
    } catch {}
  }
  return null
}

const bad = (why) => ({ ok: false, why })

function cleanProject(p) {
  const o = typeof p === 'string' ? { name: p } : p
  if (!o || typeof o !== 'object' || typeof o.name !== 'string') return null
  const out = { name: o.name }
  for (const k of ['label', 'option', 'reviewUrl'])
    if (o[k] !== undefined && o[k] !== null) {
      if (typeof o[k] !== 'string') return null
      out[k] = o[k]
    }
  for (const k of ['name', 'label', 'option'])
    if (out[k] !== undefined && !PROJECT_NAME.test(out[k])) return null
  if (out.reviewUrl !== undefined && !/^https:\/\/[^\s]+$/.test(out.reviewUrl)) return null
  return out
}

/**
 * Runs the resolver for `{ files: [...] }` or `{ url }`. Returns
 * { ok: true, projects: [{name, label?, option?, reviewUrl?}], files: {path: name|null}, stage } or { ok: false, why }.
 */
export function runResolver(resolver, root, request, { run = spawnSync } = {}) {
  const args =
    request.url !== undefined ? ['url', String(request.url)] : ['files', ...request.files]
  let r
  try {
    r = run(resolver.argv[0], [...resolver.argv.slice(1), ...args], {
      cwd: root,
      encoding: 'utf8',
      input: JSON.stringify(request),
      timeout: resolver.timeoutMs,
      killSignal: 'SIGKILL',
      maxBuffer: 4 * 1024 * 1024,
    })
  } catch (err) {
    return bad(err.message)
  }
  if (r.error?.code === 'ETIMEDOUT' || (r.signal && r.status === null))
    return bad(`timed out after ${resolver.timeoutMs} ms`)
  if (r.error) return bad(r.error.message)
  if (r.status !== 0) {
    const last = String(r.stderr ?? '')
      .trim()
      .split('\n')
      .pop()
    return bad(`exit ${r.status}${last ? `: ${last.slice(0, 200)}` : ''}`)
  }
  const out = parseOutput(r.stdout)
  if (!out) return bad('no JSON object on stdout')
  if (out.needsPerson !== undefined && out.needsPerson !== null) {
    const reason = resolverText(out.needsPerson)
    return { ok: true, needsPerson: reason ?? 'the resolver asks for a person' }
  }
  if (!Array.isArray(out.projects)) return bad('no "projects" list')
  const projects = []
  for (const p of out.projects) {
    const c = cleanProject(p)
    if (!c) return bad(`bad project ${JSON.stringify(p)?.slice(0, 80)}`)
    if (!projects.some((x) => x.name === c.name)) projects.push(c)
  }
  const files = {}
  if (out.files !== undefined) {
    if (!out.files || typeof out.files !== 'object' || Array.isArray(out.files))
      return bad('"files" is not an object')
    for (const [f, name] of Object.entries(out.files)) {
      if (name === null) {
        files[f] = null
        continue
      }
      if (typeof name !== 'string' || !PROJECT_NAME.test(name)) return bad(`bad project for ${f}`)
      files[f] = name
      if (!projects.some((x) => x.name === name)) projects.push({ name })
    }
  }
  let stage = null
  if (out.stage !== undefined && out.stage !== null) {
    if (typeof out.stage !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/.test(out.stage))
      return bad('bad "stage"')
    stage = out.stage
  }
  return { ok: true, projects, files, stage, rule: resolverText(out.rule) }
}
