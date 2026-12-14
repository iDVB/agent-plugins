// Node-only helpers for the board core (#297): find fleet.config.json on disk, and `gh api` as a transport. A
// Worker imports the package entry (`.`) only and passes its config object and a `fetchTransport`.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

import { readBoardConfig } from './commands.mjs'
import { GitHubError } from './github.mjs'

/** The nearest fleet.config.json above `start`: { root, config } (Node only; the library takes the config as an object). */
export function findConfig(start = process.cwd()) {
  for (let dir = path.resolve(start); ; dir = path.dirname(dir)) {
    const file = path.join(dir, 'fleet.config.json')
    if (fs.existsSync(file)) return { root: dir, config: JSON.parse(fs.readFileSync(file, 'utf8')) }
    if (dir === path.dirname(dir)) return { root: null, config: {} }
  }
}

/** The nearest fleet.config.json above `start`, checked: { root, config, settings, projects, cardFields }. */
export function loadBoardConfig(start = process.cwd()) {
  const { root, config } = findConfig(start)
  return { root, ...readBoardConfig(config) }
}

/** Runs a command; `{ code, stdout, stderr }`. A missing binary is code 127. */
export function runCommand(bin, args, input) {
  const r = spawnSync(bin, args, { input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (r.error?.code === 'ENOENT') return { code: 127, stdout: '', stderr: `${bin}: not found` }
  if (r.error) throw r.error
  return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
}

const parse = (text) => {
  if (!text?.trim()) return null
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

/**
 * `gh api` as a transport: `rest(method, path, body)` and `graphql(query, variables)`. `bin` is `gh`, or
 * `agent-gh` to run the same call as the repo's GitHub App. `run` is injectable for tests.
 */
export function ghTransport({ bin = 'gh', run = runCommand } = {}) {
  function call(args, body, what) {
    const r = run(
      bin,
      ['api', ...args, ...(body === undefined ? [] : ['--input', '-'])],
      body === undefined ? undefined : JSON.stringify(body),
    )
    if (r.code === 0) return parse(r.stdout)
    const status = Number(/HTTP (\d{3})/.exec(r.stderr)?.[1]) || null
    const detail = (r.stderr || r.stdout || '').trim().split('\n')[0]
    throw new GitHubError(`${bin} ${what}: ${detail || `exit ${r.code}`}`, {
      status,
      body: parse(r.stdout),
      code: r.code,
    })
  }
  return {
    bin,
    rest(method, path, body) {
      return call(
        [
          '-X',
          method.toUpperCase(),
          '-H',
          'Accept: application/vnd.github+json',
          path.replace(/^\/+/, ''),
        ],
        body,
        `${method.toUpperCase()} ${path}`,
      )
    },
    graphql(query, variables = {}) {
      const out = call(['graphql'], { query, variables }, 'graphql')
      if (out?.errors?.length)
        throw new GitHubError(out.errors.map((e) => e.message).join('; '), {
          status: 200,
          body: out,
        })
      return out?.data
    },
  }
}
