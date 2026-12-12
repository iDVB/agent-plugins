#!/usr/bin/env node
/**
 * PreToolUse hook for Cloudflare MCP tools: any MCP server whose name says cloudflare (`mcp__*cloudflare*`),
 * so a renamed or re-added server is covered too. On when the repo's guard config turns on the `cloudflare`
 * pack (fleet.config.json `packs`).
 *
 * Why: the Cloudflare MCP servers run with the human's full Cloudflare user rights on every account they
 * can see (prod, dev, state). The agent guard's prod rules only read Bash, so they never applied here.
 * The observability server is for the **dev account only**.
 *
 * How the server picks an account (cloudflare/mcp-server-cloudflare, packages/mcp-common
 * account-manager.ts, since 2026-06): per call. A token with one account is pinned to it; otherwise a
 * `cf-account-id` header from the client config wins, else the tool's `account_id` argument. Nothing is
 * kept between calls. Older servers had `set_active_account` / `accounts_list` and kept the active
 * account server-side; those names are still handled.
 *
 * Rules (fail-closed; this hook only ever denies):
 *   - The account ids come from fleet.config.json (`dev.cloudflareAccountIds`, `prod.cloudflareAccountIds`)
 *     and, if the repo has one, platform.config.json (nearest one up from the project dir): dev =
 *     `lanes.dev.cloudflareAccountId`; every other account id in that file (prod, state, top-level, any
 *     lane or key named *AccountId, ids in R2 endpoints) is off-limits. No dev id: every account-scoped
 *     tool is denied.
 *   - Any call whose input names an off-limits account id anywhere is denied.
 *   - Account-scoped tools need `account_id` (or `accountId`) = the dev id. A call without one is allowed
 *     only after `set_active_account` to dev in this session (older servers); otherwise denied.
 *   - `set_active_account` only to dev (recorded in a per-session state file); `accounts_list` is free.
 *   - Worker source (`workers_get_worker_code`, anything named *_code / *script_content*) is denied.
 *   - Any other tool on a Cloudflare server (bindings, builds, the API server's `execute`, …) is denied.
 *   - Malformed input or an internal error: denied.
 *
 * Residual: a `cf-account-id` header in some client config, or an OAuth grant that covers one account
 * only, makes the server ignore `account_id`. Set no header; grant the observability server the dev
 * account only and that pin is the real enforcement.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { CONFIG } from '../secret-guard/lib/config.mjs'

/** Tools that take no account (docs search, the account list). */
const NO_ACCOUNT_TOOLS = new Set(['search_cloudflare_documentation', 'migrate_pages_to_workers_guide', 'accounts_list'])
/** Read-only, account-scoped tools of the observability server. */
const ACCOUNT_TOOLS = new Set(['workers_list', 'workers_get_worker', 'query_worker_observability', 'observability_keys', 'observability_values'])
/** Worker source code: never, on any account. */
const CODE_TOOL = /(?:^workers_get_worker_code$|_code$|script_content|get_script)/i
const ACCOUNT_ID = /^[0-9a-f]{32}$/i

const ASK = "Ask the human; don't retry another way."

/** Nearest platform.config.json from `start` upward, parsed; null when missing; throws when unreadable. */
export function readPlatformConfig(start) {
  let dir = resolve(start)
  for (let i = 0; i < 40; i++) {
    const path = join(dir, 'platform.config.json')
    if (existsSync(path)) return JSON.parse(readFileSync(path, 'utf8'))
    const up = dirname(dir)
    if (up === dir) return null
    dir = up
  }
  return null
}

/**
 * The dev account id and every other Cloudflare account id the configs name.
 * @param {unknown} config platform.config.json, parsed (or null)
 * @param {{ dev?: { cloudflareAccountIds?: string[] }, prod?: { cloudflareAccountIds?: string[] } }} guard the guard config
 * @returns {{ dev: string | null, offLimits: string[] }}
 */
export function accountsFrom(config, guard = {}) {
  const ok = (x) => typeof x === 'string' && ACCOUNT_ID.test(x)
  const devRaw = (guard.dev?.cloudflareAccountIds ?? []).find(ok) ?? config?.lanes?.dev?.cloudflareAccountId ?? config?.accounts?.dev?.cloudflareAccountId
  const dev = ok(devRaw) ? devRaw.toLowerCase() : null
  const ids = new Set((guard.prod?.cloudflareAccountIds ?? []).filter(ok).map((x) => x.toLowerCase()))
  const walk = (node, key, depth) => {
    if (depth > 10) return
    if (typeof node === 'string') {
      if (/accountid$/i.test(key) && ACCOUNT_ID.test(node)) ids.add(node.toLowerCase())
      for (const m of node.matchAll(/\b([0-9a-f]{32})\.r2\.cloudflarestorage\.com/gi)) ids.add(m[1].toLowerCase())
    } else if (node && typeof node === 'object') {
      for (const [k, v] of Object.entries(node)) if (k !== '$comment') walk(v, k, depth + 1)
    }
  }
  walk(config, '', 0)
  if (dev) ids.delete(dev)
  return { dev, offLimits: [...ids] }
}

/** Every tool name the rules know (to split Antigravity's `mcp_<server>_<tool>`, where `_` also joins words). */
const KNOWN_TOOLS = [...NO_ACCOUNT_TOOLS, ...ACCOUNT_TOOLS, 'set_active_account']

/**
 * The tool's own name, without `mcp__<server>__` (Claude, Codex). Antigravity names MCP tools
 * `mcp_<server>_<tool>` (the agy adapter passes `mcp__<server>_<tool>`), so a known tool name at the end is
 * taken as the tool; any other name stays whole and falls to the fail-closed rules.
 */
export const shortName = (toolName) => {
  const name = String(toolName)
  if (/^mcp__.*?__/.test(name)) return name.replace(/^mcp__.*?__/, '')
  return KNOWN_TOOLS.find((t) => name.endsWith(`_${t}`)) ?? name
}

/** Is this (Claude-shaped) tool name a Cloudflare MCP tool? Same test as the hooks.json matcher. */
export const isCloudflareTool = (toolName) => /^mcp__.*[Cc]loudflare/.test(String(toolName))

/**
 * @param {string} toolName
 * @param {unknown} input the tool_input
 * @param {{ dev: string | null, offLimits: string[] }} accounts
 * @param {{ activeAccount?: string }} state per-session; mutated when set_active_account to dev is allowed
 * @returns {string | null} deny reason
 */
export function decide(toolName, input, accounts, state = {}) {
  const tool = shortName(toolName)
  const label = `cloudflare-mcp-guard: ${toolName}`
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return `${label} was denied: its input isn't an object the guard can read (fail-closed). ${ASK}`
  }
  const text = JSON.stringify(input).toLowerCase()
  const named = accounts.offLimits.find((id) => text.includes(id))
  if (named) {
    return `${label} was denied: its input names Cloudflare account ${named}, which is not the dev account (prod and the state account are off-limits to agents). ${ASK}`
  }
  if (CODE_TOOL.test(tool)) {
    return `${label} was denied: agents don't read deployed Worker source through the Cloudflare MCP (it runs with the human's rights on every account). Read the code in the repo. ${ASK}`
  }
  if (NO_ACCOUNT_TOOLS.has(tool)) return null

  const dev = accounts.dev
  if (!dev) {
    return `${label} was denied: no dev Cloudflare account id was found (dev.cloudflareAccountIds in fleet.config.json, or lanes.dev.cloudflareAccountId in platform.config.json), so the guard can't tell dev from prod (fail-closed). ${ASK}`
  }
  if (tool === 'set_active_account') {
    // Every value it passes (activeAccountId, account_id, …) must be the dev id.
    const values = Object.values(input)
    if (values.length > 0 && values.every((v) => typeof v === 'string' && v.toLowerCase() === dev)) {
      state.activeAccount = dev
      return null
    }
    return `${label} was denied: the Cloudflare MCP may only use the dev account (${dev}), not ${JSON.stringify(input)}. ${ASK}`
  }

  if (!ACCOUNT_TOOLS.has(tool)) {
    return `${label} was denied: the guard has no rule for this Cloudflare MCP tool, so it is refused (fail-closed; only the observability server's read tools on the dev account are allowed). ${ASK}`
  }
  const explicit = input.account_id ?? input.accountId
  if (explicit !== undefined) {
    if (typeof explicit === 'string' && explicit.toLowerCase() === dev) return null
    return `${label} was denied: account_id must be the dev account (${dev}), not ${JSON.stringify(explicit)}. ${ASK}`
  }
  if (state.activeAccount === dev) return null
  return `${label} was denied: it names no account, and the server would pick one itself (possibly prod). Pass account_id: "${dev}" (the dev account). ${ASK}`
}

function statePath(sessionId) {
  const dir = join(tmpdir(), `cloudflare-mcp-guard-${userInfo().uid}`)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return join(dir, `${String(sessionId || 'nosession').replace(/[^\w-]/g, '_')}.json`)
}

function deny(reason) {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }))
}

async function main() {
  let raw = ''
  for await (const chunk of process.stdin) raw += chunk
  let tool = 'a Cloudflare MCP tool'
  if (!CONFIG.packs.includes('cloudflare')) return
  try {
    const event = JSON.parse(raw)
    tool = String(event.tool_name ?? tool)
    const config = readPlatformConfig(process.env.CLAUDE_PROJECT_DIR || event.cwd || process.cwd())
    const path = statePath(event.session_id)
    let state = {}
    try {
      state = JSON.parse(readFileSync(path, 'utf8'))
    } catch {}
    const before = state.activeAccount
    const reason = decide(tool, event.tool_input, accountsFrom(config, CONFIG), state)
    if (reason) return deny(reason)
    if (state.activeAccount !== before) {
      const tmp = `${path}.${process.pid}`
      writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 })
      renameSync(tmp, path)
    }
  } catch (error) {
    deny(`cloudflare-mcp-guard: ${tool} was denied: internal error (${error instanceof Error ? error.message : error}), fail-closed. ${ASK}`)
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main()
