#!/usr/bin/env node
/**
 * loadout add <layer> (#441): an agent that lacks a skill, MCP server or plugin adds the layer to itself and carries
 * on. Loadouts save context; they don't limit what an agent may do, so it never asks around or works around a gap.
 *
 * Inside Herdr it restarts this session in place on `<current>+<layer>` with the conversation kept: a detached helper
 * waits for this turn to end (`herdr agent wait <pane>`), types `/exit`, waits for the agent to leave the pane, then
 * runs `loadout exec <current>+<layer> [--role R] [--coordinator C] -- claude --resume <session id> --name <name>
 * '<first prompt>'` in the same pane (Codex: `-- codex resume <session id> '<prompt>'`). `--resume <id>`, not `-c`, so a
 * busy folder resumes the right session; the first prompt says what was added. Outside Herdr it prints that command
 * for the person.
 *
 * `loadout restart` (#445) is the same restart on the same loadout, e.g. to load a new plugin release. The `--name` is
 * FLEET_AGENT_NAME only (the task it was spawned with), never a name read back from Herdr.
 *
 *   loadout add <layer>                         (loadout.mjs) check the layer, start the helper, say what happens
 *   loadout restart                             (loadout.mjs) the same, on the same loadout
 *   loadout account <id>                        (loadout.mjs, #450) the same for every live session of the repo on
 *                                               another account: one batch helper restarts the others side by side
 *                                               (each when its pane is idle), then the caller's own pane last
 *   node loadout-add.mjs restart <plan.json>    the detached helper
 *   node loadout-add.mjs batch <plan.json>      the detached batch helper ({ batch: [{ pane, command }], selfLast })
 *
 * The relaunch is `loadout exec`, which reads the Claude account choice at that moment (account.mjs, #450), so a pane
 * whose shell still has the old CLAUDE_CONFIG_DIR comes back on the chosen account.
 */
import { execFileSync, spawn } from 'node:child_process'
import { readFileSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { isMain } from './lib/is-main.mjs'

const SELF = fileURLToPath(import.meta.url)
const LOADOUT_BIN = fileURLToPath(new URL('../bin/loadout', import.meta.url))
/** Longest wait for the current turn to end before giving up (the turn that ran `loadout add` may still be busy). */
export const TURN_MS = 30 * 60 * 1000
/** Longest wait for the agent to leave the pane after `/exit`. */
export const EXIT_MS = 30000
const STEP_MS = 1000

const q = (s) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${String(s).replace(/'/g, `'"'"'`)}'`)

/** Which harness runs this session, and its session id (null when it can't be told). */
export function sessionOf(env = process.env) {
  const codex = env.FLEET_HARNESS === 'codex' || (!env.CLAUDECODE && Boolean(env.CODEX_THREAD_ID || env.CODEX_SESSION_ID))
  const id = codex ? env.CODEX_THREAD_ID || env.CODEX_SESSION_ID : env.CLAUDE_CODE_SESSION_ID
  return { harness: codex ? 'codex' : 'claude', id: id && /^[\w.-]+$/.test(id) ? id : null }
}

/**
 * What the restart runs: the loadout, the command line typed into the pane, the first prompt. No `layer`: the same
 * loadout (`loadout restart`).
 * @param {{ current: string, layer?: string|null, id: string, harness: 'claude'|'codex', name?: string|null, role?: string|null, coordinator?: string|null, bin?: string }} p
 */
export function plan({ current, layer = null, id, harness, name = null, role = null, coordinator = null, bin = LOADOUT_BIN, account = null }) {
  const loadout = layer ? `${current}+${layer}` : current
  const prompt = layer
    ? `Restarted on loadout ${loadout}: added ${layer} (loadout add). Your conversation is kept; carry on with the task.`
    : account
      ? `Restarted on the Claude account ${account} (loadout account), same loadout ${loadout}. Your conversation is kept; carry on with the task.`
      : `Restarted on loadout ${loadout} (loadout restart), so this session runs the plugin versions installed now. Your conversation is kept; carry on with the task.`
  const exec = [bin, 'exec', loadout, ...(role ? ['--role', role] : []), ...(coordinator ? ['--coordinator', coordinator] : []), '--']
  const tail = harness === 'codex' ? ['codex', 'resume', id, prompt] : ['claude', '--resume', id, ...(name ? ['--name', name] : []), prompt]
  return { loadout, prompt, command: [...exec, ...tail].map(q).join(' ') }
}

export const herdrDefault = (args, timeout = 10000) => execFileSync('herdr', args, { encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'] })
const pause = (ms) => new Promise((r) => setTimeout(r, ms))

/** The pane from `herdr pane get` (`agent` is set while an agent runs there), or null. */
export function paneInfo(pane, herdr = herdrDefault) {
  try {
    return JSON.parse(herdr(['pane', 'get', pane]))?.result?.pane ?? null
  } catch {
    return null
  }
}

const agentOn = (pane, herdr) => Boolean(paneInfo(pane, herdr)?.agent)

/**
 * The helper: wait for the turn to end, `/exit`, wait for the agent to go, start the new launch. Returns a short status
 * word; never throws.
 * @param {{ pane: string, command: string }} p
 */
export async function restart({ pane, command }, { herdr = herdrDefault, sleep = pause, turnMs = TURN_MS, exitMs = EXIT_MS, settleMs = 3000 } = {}) {
  try {
    // the turn that ran `loadout add` is still working; give it a moment to be seen as working, then wait it out
    await sleep(settleMs)
    herdr(['agent', 'wait', pane, '--until', 'idle', '--until', 'done', '--timeout', String(turnMs)], turnMs + 5000)
  } catch {
    return 'turn-timeout'
  }
  try {
    herdr(['pane', 'run', pane, '/exit'])
  } catch {
    return 'exit-failed'
  }
  for (let waited = 0; agentOn(pane, herdr); waited += STEP_MS) {
    if (waited >= exitMs) return 'still-running'
    await sleep(STEP_MS)
  }
  await sleep(STEP_MS) // the shell prompt comes back after the agent leaves
  try {
    herdr(['pane', 'run', pane, command])
  } catch {
    return 'launch-failed'
  }
  return 'restarted'
}

/** Start the helper detached, so it outlives this command (and this session). */
export function detach(planFile, env = process.env) {
  const child = spawn(process.execPath, [SELF, 'restart', planFile], { detached: true, stdio: 'ignore', env })
  child.unref()
}

/** Restart one pane in a child helper process; resolves with its exit code. */
function childRestart(p) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [SELF, 'restart-json', JSON.stringify(p)], { stdio: 'ignore' })
    child.on('exit', (code) => done(code ?? 1))
    child.on('error', () => done(1))
  })
}

/**
 * The batch helper (#450): the others side by side (each waits for its own pane to be idle), then the last one (the
 * caller's pane) when `selfLast`. Returns the status words, in order.
 * @param {{ batch: { pane: string, command: string }[], selfLast?: boolean }} b
 */
export async function runBatch({ batch = [], selfLast = false }, { one = childRestart, self = (p) => restart(p) } = {}) {
  const list = batch.filter((p) => p?.pane && p?.command)
  const last = selfLast ? list.pop() : null
  const out = await Promise.all(list.map(one))
  if (last) out.push(await self(last))
  return out
}

/** Start the batch helper detached. */
export function detachBatch(planFile, env = process.env) {
  const child = spawn(process.execPath, [SELF, 'batch', planFile], { detached: true, stdio: 'ignore', env })
  child.unref()
}

if (isMain(import.meta.url) && process.argv[2] === 'restart-json') {
  let p = null
  try {
    p = JSON.parse(process.argv[3])
  } catch {}
  process.exitCode = p?.pane && p?.command && (await restart(p)) === 'restarted' ? 0 : 1
}

if (isMain(import.meta.url) && process.argv[2] === 'batch') {
  let b = null
  try {
    b = JSON.parse(readFileSync(process.argv[3], 'utf8'))
    rmSync(process.argv[3], { force: true })
  } catch {}
  if (b?.batch) await runBatch(b)
}

if (isMain(import.meta.url) && process.argv[2] === 'restart') {
  const file = process.argv[3]
  let p = null
  try {
    p = JSON.parse(readFileSync(file, 'utf8'))
    rmSync(file, { force: true })
  } catch {}
  if (p?.pane && p?.command) await restart(p)
}
