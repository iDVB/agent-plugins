import { spawnSync } from 'node:child_process'

import { resolverAnswer } from '../core/resolver-rules.mjs'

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

/**
 * Runs the resolver for `{ files: [...] }` or `{ url }`. Returns
 * { ok: true, projects: [{name, label?, option?, reviewUrl?}], files: {path: name|null}, stage, rule, picked }
 * (see resolverAnswer), { ok: true, needsPerson } or { ok: false, why }.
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
  return resolverAnswer(parseOutput(r.stdout))
}
