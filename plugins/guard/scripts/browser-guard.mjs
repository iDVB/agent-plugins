#!/usr/bin/env node
/**
 * PreToolUse + PostToolUse hook for browser tools (Claude in Chrome `mcp__claude-in-chrome__*`, the
 * built-in browser `mcp__Claude_Browser__*` / `mcp__remote-devices__Claude_Browser__*`).
 *
 * An agent working for a person drives their browser as them,
 * on GitHub and on the Cloudflare, Pulumi and Doppler dashboards, token-create forms included. The
 * token handoff: the agent fills the form and stops before Create; the human clicks Create and copies
 * the token; the agent stores it with the secret helper's `set NAME --from-clipboard` and doesn't look at the
 * page until the human has moved on. Refused, because GitHub can't protect them for itself or they
 * would put secret values into the agent's context:
 *
 *   - GitHub's gate settings pages: repo `settings/{rules,environments,secrets,variables,branches,
 *     branch_protection_rules}` and org `settings/{rules,secrets,variables}` (the human changes those).
 *   - Clicks, typing and form input on GitHub PR (`/<o>/<r>/pull/…`) and Actions pages: a button there
 *     merges, approves, dispatches, re-runs or cancels without the human's yes. The agent uses gh,
 *     where the agent guard asks first (with the PR and its gate files). Reading those pages is free.
 *     Clicks on a tab with no URL seen this session wait for tabs_context_mcp or a navigate.
 *   - The Doppler page that lists a config's secret values
 *     (`dashboard.doppler.com/workplace/<id>/projects/<p>/configs/<c>`; its subpages, the project and
 *     token pages are fine).
 *   - On a tab that has been on the Doppler dashboard: JavaScript (it can read values through the
 *     dashboard's API), page text, and console/network reads (API responses carry values). Screenshots,
 *     clicks and typing are fine there; the dashboard masks values on screen.
 *   - A tab whose recorded URL is one of those pages: nothing but navigating away or closing it.
 *   - `data:`, `javascript:` and `blob:` navigation (a page that redirects itself).
 *   - JavaScript off local dev tabs stays read-only (no navigation, clicks, submits, requests, hidden
 *     code); on local dev tabs (localhost, 127.x, [::1], *.localhost, *.test) it may act within the app.
 *     JavaScript on a tab with no URL seen this session is refused (it may be a Doppler tab).
 *   - Tool names the guard doesn't know are refused unless they are on the read-only list.
 *
 * `FLEET_BROWSER_GUARD=off` (or a configured alias) in the session's environment (the human sets it when starting the session;
 * an agent's own shell can't set it for the hook) turns this whole guard off for that session.
 *
 * Tabs are tracked per session in a small state file (tab id → current URL, whether it was ever on
 * the Doppler dashboard). PreToolUse records the URL a navigate asks for; PostToolUse records the URL a
 * tab actually reached when a tool result shows one (redirects, short links, tabs_context). Hosts are
 * lower-cased with trailing dots stripped, and URLs inside query strings / fragments (redirectors such
 * as google.com/url?q=…) are checked too.
 *
 * Residual: a click inside GitHub or Doppler that lands on a refused page is only caught once a later
 * tool result shows the new URL. Documented in the plugin README.
 *
 * Only ever denies. Its own errors deny the risky tools (navigation, interaction) and pass the rest.
 */
import { CONFIG } from '../secret-guard/lib/config.mjs'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export const GITHUB_HOST = /(?:^|\.)github\.com$/i
export const DOPPLER_HOST = /(?:^|\.)dashboard\.doppler\.com$/i
/** GitHub pages that show or change the merge gate. */
const GITHUB_GATE_PAGE = /^\/(?:[^/]+\/[^/]+\/settings\/(?:rules|environments|secrets|variables|branches|branch_protection_rules)|organizations\/[^/]+\/settings\/(?:rules|secrets|variables))(?:\/|$)/i
/**
 * GitHub pages whose buttons merge, approve, dispatch, re-run or cancel: a PR (`/pull/N/…`) and Actions.
 * Clicks and typing there are refused: the agent uses gh, where the agent guard asks the human with
 * the PR's details and gate files (a click can't be named in a prompt). Reading stays free.
 */
const GITHUB_ACTION_PAGE = /^\/[^/]+\/[^/]+\/(?:pull\/|actions(?:\/|$))/i
/** A Doppler config's own page, which lists its secret values; its subpages (access, logs, …) do not. */
const DOPPLER_CONFIG_PAGE = /\/projects\/[^/?#]+\/configs\/[^/?#]+\/?$/i
/** Tools and `computer` actions that return page content (a screenshot or text). */
const READ_ACTIONS = new Set(['screenshot', 'wait', 'scroll', 'zoom', 'scroll_to', 'hover'])
/** Tools that read a page's text, DOM or traffic (not just pixels): refused on Doppler tabs. */
const TEXT_READ_TOOLS = new Set(['read_page', 'get_page_text', 'find', 'read_console_messages', 'read_network_requests'])
const HOSTS_IN_CODE = /github\.com|dash\.cloudflare\.com|api\.cloudflare\.com|app\.pulumi\.com|api\.pulumi\.com|dashboard\.doppler\.com|api\.doppler\.com/i
/** JavaScript that leaves the page, acts on it, sends requests, or hides what it does. */
const JS_ACTS = /\b(?:location|open\s*\(|assign\s*\(|replace\s*\(\s*['"`]?\s*(?:https?:|\/)|href\s*=|submit\s*\(|requestSubmit|click\s*\(|dispatchEvent|fetch\s*\(|XMLHttpRequest|sendBeacon|WebSocket|EventSource|navigation\s*\.|history\s*\.|document\s*\.\s*write|eval\s*\(|Function\s*\(|atob\s*\(|fromCharCode|unescape\s*\(|decodeURI(?:Component)?\s*\(|import\s*\(|setTimeout\s*\(\s*['"`]|setInterval\s*\(\s*['"`]|postMessage|\.action\s*=|innerHTML\s*=|outerHTML\s*=|insertAdjacentHTML|createElement\s*\(\s*['"`]script|srcdoc)/
const BAD_SCHEMES = /^\s*(?:data|javascript|blob|vbscript|filesystem):/i
/** Code that hides what it runs or loads: refused even on local tabs. */
const JS_HIDDEN = /\b(?:eval\s*\(|Function\s*\(|atob\s*\(|fromCharCode|unescape\s*\(|decodeURI(?:Component)?\s*\(|import\s*\(|setTimeout\s*\(\s*['"`]|setInterval\s*\(\s*['"`]|document\s*\.\s*write|createElement\s*\(\s*['"`]script|srcdoc)|['"`]\s*(?:data|javascript|blob|vbscript|filesystem):/i
/** Navigation sinks whose target must be a readable local or relative literal on local tabs. */
const JS_NAV_SINK = /(?:\blocation\s*(?:\.\s*href\s*)?=(?!=)|\blocation\s*\.\s*(?:assign|replace)\s*\(|\bopen\s*\(|\bnavigation\s*\.\s*navigate\s*\(|\.\s*(?:href|action|formAction)\s*=(?!=))\s*/g

/** Did the human turn the whole guard off for this session (`FLEET_BROWSER_GUARD=off` or an alias)? */
export function guardOff(env = process.env) {
  return ['FLEET_BROWSER_GUARD', ...CONFIG.browserGuardEnv].some((n) => String(env?.[n] ?? '').trim().toLowerCase() === 'off')
}

/** Why this URL is refused (a GitHub gate settings page, a Doppler secrets page), or null. @param {URL | null} url */
export function forbiddenPage(url) {
  if (!url) return null
  if (GITHUB_HOST.test(url.hostname) && (GITHUB_GATE_PAGE.test(url.pathname) || GITHUB_GATE_PAGE.test(safeDecode(url.pathname)))) {
    return `browser-guard: ${url.hostname}${url.pathname} is a GitHub rules/environments/secrets/variables/branches settings page (the merge gate); only the human changes those. Read them with \`gh api\` (GET) instead.`
  }
  if (DOPPLER_HOST.test(url.hostname) && (DOPPLER_CONFIG_PAGE.test(url.pathname) || DOPPLER_CONFIG_PAGE.test(safeDecode(url.pathname)))) {
    return 'browser-guard: this Doppler page lists a config\'s secret values. Read names with the secret helper; the config\'s subpages (access, logs, syncs), the project page and the token pages are fine.'
  }
  return null
}

/** A local dev host: localhost, *.localhost, 127.x.x.x, [::1], 0.0.0.0, *.test. */
export function isLocalHost(hostname) {
  const h = String(hostname ?? '').toLowerCase().replace(/\.+$/, '')
  return h === 'localhost' || h.endsWith('.localhost') || /^127(?:\.\d{1,3}){3}$/.test(h) || h === '[::1]' || h === '::1' || h === '0.0.0.0' || /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.test$/.test(h)
}

/** Why this JavaScript is refused on a local dev tab, or null. */
function localJsVerdict(code) {
  if (HOSTS_IN_CODE.test(code)) return 'browser-guard: this JavaScript names GitHub/Cloudflare/Pulumi/Doppler; on a local tab it may only reach local URLs.'
  if (JS_HIDDEN.test(code)) return 'browser-guard: no eval/atob/Function/import()/string timers or data:/javascript: URLs in browser JavaScript (the guard must be able to read what it does).'
  for (const m of code.matchAll(/(?:[a-z][a-z0-9+.-]*:)?\/\/[^\s'"`)<>]+/gi)) {
    const url = /^[a-z]/i.test(m[0]) ? parseUrl(m[0]) : parseUrl(`https:${m[0]}`)
    if (/^[a-z]/i.test(m[0]) && !/^https?:/i.test(m[0])) continue // e.g. a namespace string, not a URL
    if (!url || !isLocalHost(url.hostname)) return `browser-guard: JavaScript on a local tab may only reach local URLs (${m[0]} is not).`
  }
  for (const m of code.matchAll(JS_NAV_SINK)) {
    const rest = code.slice(m.index + m[0].length)
    const lit = /^(['"`])([^'"`]*)\1/.exec(rest)
    const target = lit?.[2]
    if (lit === null || (lit[1] === '`' && target.includes('${'))) return 'browser-guard: navigation in JavaScript needs a literal local or relative URL the guard can read (not a variable or expression).'
    if (/^\/\//.test(target) || (/^[a-z][a-z0-9+.-]*:/i.test(target) && !(parseUrl(target) && /^https?:$/.test(parseUrl(target).protocol) && isLocalHost(parseUrl(target).hostname)))) {
      return `browser-guard: JavaScript on a local tab may only navigate within local URLs (${target} is not).`
    }
  }
  return null
}

/** Browser tools that only read (no navigation, no input): unknown names outside this list are refused. */
const READ_ONLY_TOOLS = new Set([
  'tabs_context_mcp', 'tabs_context', 'tabs_close_mcp', 'read_page', 'get_page_text', 'find', 'read_console_messages',
  'read_network_requests', 'gif_creator', 'resize_window', 'list_connected_browsers', 'select_browser', 'switch_browser',
  'shortcuts_list', 'screenshot', 'get_url', 'list_tabs',
  // the built-in browser (mcp__Claude_Browser__*): request_access asks the human to approve a site
  'tabs_close', 'request_access',
])
/** Tools whose result holds page text, which a hostile page controls. */
const PAGE_TEXT_TOOLS = new Set(['read_page', 'get_page_text', 'find', 'read_console_messages', 'read_network_requests', 'javascript_tool'])
/** Tools that open or move a tab to a URL. */
const NAV_TOOLS = new Set(['navigate', 'tabs_create_mcp', 'tabs_create', 'preview_start'])
/** Tools this guard has rules for (`decide` below). */
const GUARDED_TOOLS = new Set([...NAV_TOOLS, 'computer', 'javascript_tool', 'form_input', 'file_upload', 'upload_image', 'browser_batch'])

/** @param {string} raw */
export function parseUrl(raw) {
  if (!raw || raw === 'back' || raw === 'forward') return null
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`)
    url.hostname = url.hostname.toLowerCase().replace(/\.+$/, '')
    return url
  } catch {
    return null
  }
}

/**
 * The URL and every URL nested in its query values or fragment (redirectors: google.com/url?q=…,
 * l.facebook.com/l.php?u=…, t.co, …), up to a few levels.
 * @param {URL} url
 * @returns {URL[]}
 */
export function urlsIn(url, depth = 0) {
  const out = [url]
  if (depth > 3) return out
  const values = [...url.searchParams.values(), url.hash.replace(/^#/, '')]
  for (const value of values) {
    for (const candidate of [value, safeDecode(value)]) {
      const m = /(?:https?:\/\/|^(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+\.?\/)[^\s"'<>]*/i.exec(candidate)
      if (!m) continue
      const nested = parseUrl(m[0])
      if (nested) out.push(...urlsIn(nested, depth + 1))
    }
  }
  return out
}

function safeDecode(v) {
  try {
    return decodeURIComponent(v)
  } catch {
    return v
  }
}

const shortName = (tool) => String(tool).replace(/^mcp__.*?__(?:Claude_Browser__)?/, '')

/** Record a URL a tab is (now) on: the Doppler mark sticks for the session (`back` could return). */
function record(tab, url, flagsOnly = false) {
  if (!flagsOnly) tab.url = url.href
  for (const u of urlsIn(url)) {
    if (DOPPLER_HOST.test(u.hostname)) tab.doppler = true
    if (GITHUB_HOST.test(u.hostname)) tab.github = true
  }
}

/**
 * @param {string} toolName
 * @param {Record<string, any>} input
 * @param {{ tabs: Record<string, { url?: string, doppler?: boolean, github?: boolean }> }} state mutated: navigation records
 * @param {Record<string, string | undefined>} [env] the hook's environment
 * @returns {string | null} deny reason
 */
export function decide(toolName, input = {}, state = { tabs: {} }, env = process.env) {
  if (guardOff(env)) return null
  const tool = shortName(toolName)
  if (tool === 'browser_batch') {
    for (const item of input.actions ?? []) {
      const reason = decide(String(item?.name ?? ''), item?.input ?? {}, state, env)
      if (reason) return reason
    }
    return null
  }
  if (!GUARDED_TOOLS.has(tool) && !READ_ONLY_TOOLS.has(tool)) {
    return `browser-guard: ${tool} is a browser tool the guard has no rule for, so it is refused (fail-closed). Use navigate/computer/read_page/get_page_text, or ask the human.`
  }
  const tabKey = input.tabId === undefined || input.tabId === null ? null : String(input.tabId)
  const tab = tabKey ? (state.tabs[tabKey] ??= {}) : null
  // A tab sitting on a refused page: nothing but leaving or closing it.
  if (tab?.url && !NAV_TOOLS.has(tool) && !/^tabs_close|^tabs_context/.test(tool)) {
    const why = forbiddenPage(parseUrl(tab.url))
    if (why) return `${why} Navigate this tab elsewhere (or close it) to continue.`
  }

  if (NAV_TOOLS.has(tool)) {
    const raw = typeof input.url === 'string' ? input.url : ''
    if (tool === 'navigate' && (raw === 'back' || raw === 'forward')) return null // tab keeps its marks
    if (!raw) return null
    if (BAD_SCHEMES.test(raw)) return 'browser-guard: data:, javascript: and blob: URLs are refused (the page could redirect itself as the human). Navigate to an http(s) URL.'
    const url = parseUrl(raw)
    if (!url) return null
    for (const u of urlsIn(url)) {
      const why = forbiddenPage(u)
      if (why) return why
    }
    if (tab) record(tab, url)
    return null
  }

  const acts = (tool === 'computer' && !READ_ACTIONS.has(String(input.action))) || ['form_input', 'file_upload', 'upload_image'].includes(tool)
  const here = tab?.url ? parseUrl(tab.url) : null
  if (acts && !here) {
    return 'browser-guard: this tab has no URL recorded in this session (it may be a GitHub PR or Actions page). Run tabs_context_mcp or navigate it first (with its tabId), then click or type.'
  }
  if (acts && here && GITHUB_HOST.test(here.hostname) && GITHUB_ACTION_PAGE.test(here.pathname)) {
    return `browser-guard: ${here.hostname}${here.pathname} is a PR or Actions page, where a click can merge, approve, dispatch, re-run or cancel without the human's yes. Read the page freely, but act with gh (gh pr merge / gh pr review / gh workflow run / gh run rerun|cancel): the agent guard asks the human first and shows the PR and its gate files.`
  }
  const onDoppler = Boolean(tab?.doppler)
  const dopplerWhy = 'browser-guard: this tab has been on the Doppler dashboard, where page text, network/console reads and JavaScript can carry secret values. Use screenshots, clicks and typing there, or a tab that has never been on dashboard.doppler.com.'
  if (onDoppler && TEXT_READ_TOOLS.has(tool)) return dopplerWhy
  if (tool === 'javascript_tool') {
    const code = String(input.text ?? input.code ?? '')
    if (onDoppler || /dashboard\.doppler\.com|api\.doppler\.com/i.test(code)) return dopplerWhy
    const unseen = !tab || tab.url === undefined
    if (unseen) return 'browser-guard: this tab has no URL recorded in this session (it may be a Doppler tab), so no JavaScript yet. Run tabs_context_mcp or navigate it first (with its tabId).'
    // R3-4: local dev tabs (UI state testing) may act, within the app
    const here = parseUrl(tab.url)
    if (here && /^https?:$/.test(here.protocol) && isLocalHost(here.hostname) && !tab.github) return localJsVerdict(code)
    if (HOSTS_IN_CODE.test(code)) return 'browser-guard: this JavaScript names GitHub/Cloudflare/Pulumi/Doppler hosts; use navigate and the computer tool to act on those sites.'
    if (JS_ACTS.test(code)) return 'browser-guard: JavaScript here is read-only (no navigation, clicks, submits, requests, eval/atob). Use navigate / computer for actions.'
    return null
  }
  return null
}

/**
 * PostToolUse: record where tabs really are, from the tool's result text (navigate's final URL after
 * redirects, tabs_context's tab list, any result that names the tab's URL).
 * @param {string} toolName
 * @param {Record<string, any>} input
 * @param {unknown} response the tool_response (string, content blocks or an object)
 * @param {{ tabs: Record<string, any> }} state mutated
 */
export function observe(toolName, input = {}, response = '', state = { tabs: {} }) {
  const text = typeof response === 'string' ? response : JSON.stringify(response ?? '')
  const flat = text.replace(/\\"/g, '"').replace(/\\\//g, '/')
  // Results that carry page text (or anything a page can influence) may contain a forged tab list
  // or "Current URL": from those, only the sticky Doppler/GitHub marks are taken, never a tab's
  // current URL.
  const names = shortName(toolName) === 'browser_batch' ? (input?.actions ?? []).map((a) => shortName(String(a?.name ?? ''))) : [shortName(toolName)]
  const pageText = names.some((n) => PAGE_TEXT_TOOLS.has(n) || !(GUARDED_TOOLS.has(n) || READ_ONLY_TOOLS.has(n)))
  const rec = (tab, url) => record(tab, url, pageText)
  // tabs_context-style lists: {"tabId": 12, ..., "url": "…"}
  for (const m of flat.matchAll(/"(?:tabId|id)"\s*:\s*(\d+)[^{}]*?"url"\s*:\s*"([^"]+)"/g)) {
    const url = parseUrl(m[2])
    if (url) rec((state.tabs[m[1]] ??= {}), url)
  }
  for (const m of flat.matchAll(/"url"\s*:\s*"([^"]+)"[^{}]*?"(?:tabId|id)"\s*:\s*(\d+)/g)) {
    const url = parseUrl(m[1])
    if (url) rec((state.tabs[m[2]] ??= {}), url)
  }
  // The "Tab Context" footer Claude in Chrome adds to results:  • tabId 12: "title" ("https://…")
  for (const m of flat.matchAll(/\btabId\s+(\d+):\s*"[^\n]*?"\s*\("([^"\s]+)"\)/g)) {
    const url = parseUrl(m[2])
    if (url) rec((state.tabs[m[1]] ??= {}), url)
  }
  // A new tab (preview_start / tabs_create with a url): its id is only in the result.
  if (NAV_TOOLS.has(shortName(toolName)) && shortName(toolName) !== 'navigate' && typeof input?.url === 'string') {
    const m = /\btab_?id\b["']?\s*[:=]\s*(\d+)/i.exec(flat) ?? /\btab\s+#?(\d+)\b/i.exec(flat)
    const url = parseUrl(input.url)
    if (m && url) rec((state.tabs[m[1]] ??= {}), url)
  }
  // The acted-on tab: any URL the result reports for it (Navigated to …, url: …, Current URL: …).
  const tabKey = input?.tabId === undefined || input?.tabId === null ? null : String(input.tabId)
  if (!tabKey) return
  const tab = (state.tabs[tabKey] ??= {})
  for (const m of flat.matchAll(/(?:navigated to|redirected to|current url|\burl)\s*[:=]?\s*"?(https?:\/\/[^\s"'<>)\]]+)/gi)) {
    const url = parseUrl(m[1])
    if (url) rec(tab, url)
  }
}

const RISKY = /(?:navigate|tabs_create(?:_mcp)?|preview_start|computer|form_input|javascript_tool|file_upload|upload_image|browser_batch)$/

function statePath(sessionId) {
  const dir = join(tmpdir(), `fleet-browser-guard-${userInfo().uid}`)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return join(dir, `${String(sessionId || 'nosession').replace(/[^\w-]/g, '_')}.json`)
}

async function main() {
  let raw = ''
  for await (const chunk of process.stdin) raw += chunk
  let event = {}
  let tool = ''
  const post = () => event.hook_event_name === 'PostToolUse'
  try {
    event = JSON.parse(raw || '{}')
    tool = String(event.tool_name ?? '')
    const path = statePath(event.session_id)
    let state = { tabs: {} }
    try {
      state = JSON.parse(readFileSync(path, 'utf8'))
    } catch {}
    if (post()) observe(tool, event.tool_input ?? {}, event.tool_response, state)
    else {
      const reason = decide(tool, event.tool_input ?? {}, state)
      if (reason) return deny(reason)
    }
    const tmp = `${path}.${process.pid}`
    writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 })
    renameSync(tmp, path)
  } catch (error) {
    if (!post() && (RISKY.test(tool) || !READ_ONLY_TOOLS.has(shortName(tool)))) deny(`browser-guard: internal error (${error instanceof Error ? error.message : error}); denied (fail-closed).`)
  }
}

function deny(reason) {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }))
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main()
