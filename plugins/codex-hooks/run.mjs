#!/usr/bin/env node
// Runs one hook script of the newest installed fleet, guard or extras for Codex (#472).
//   node run.mjs <plugin> <script relative to that plugin> [args…]
// Codex trusts hooks by the whole plugin's contents, so every fleet/guard release used to need a re-trust, and until
// then the guard silently didn't run. This plugin holds only the hook list and this file, which don't change between
// releases: trust it once. The scripts it runs come from the plugins installed beside it
// (<CODEX_HOME>/plugins/cache/<marketplace>/<plugin>/<version>), the newest version first. A plugin switched off in
// config.toml (`enabled = false`) is skipped. Any problem exits 0 so a hook never blocks Codex.
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const [plugin, script, ...args] = process.argv.slice(2)
const here = dirname(fileURLToPath(import.meta.url))
// <cache>/<marketplace>/codex-hooks/<version>/run.mjs
const marketDir = dirname(dirname(here))
const market = marketDir.split(/[\\/]/).pop()

const cmp = (a, b) => {
  const pa = a.split(/[.-]/).map((x) => (Number.isNaN(Number(x)) ? x : Number(x)))
  const pb = b.split(/[.-]/).map((x) => (Number.isNaN(Number(x)) ? x : Number(x)))
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if (pa[i] === pb[i]) continue
    if (pa[i] === undefined) return -1
    if (pb[i] === undefined) return 1
    return typeof pa[i] === 'number' && typeof pb[i] === 'number' ? pa[i] - pb[i] : String(pa[i]) < String(pb[i]) ? -1 : 1
  }
  return 0
}

function switchedOff() {
  const home = process.env.CODEX_HOME || join(process.env.HOME || '', '.codex')
  let text = ''
  try {
    text = readFileSync(join(home, 'config.toml'), 'utf8')
  } catch {
    return false
  }
  const head = `[plugins."${plugin}@${market}"]`
  const at = text.indexOf(head)
  if (at < 0) return true // not installed for Codex: nothing to run
  const body = text.slice(at + head.length).split(/^\s*\[/m)[0]
  return /^\s*enabled\s*=\s*false\b/m.test(body)
}

function main() {
  if (!plugin || !script || switchedOff()) return 0
  let versions = []
  try {
    versions = readdirSync(join(marketDir, plugin)).sort(cmp)
  } catch {
    return 0
  }
  const root = versions.length ? join(marketDir, plugin, versions[versions.length - 1]) : null
  if (!root || !existsSync(join(root, script))) return 0
  spawnSync(process.execPath, [join(root, script), ...args], {
    stdio: 'inherit',
    env: { ...process.env, PLUGIN_ROOT: root, CLAUDE_PLUGIN_ROOT: root },
  })
  return 0
}

// Like the hooks this replaces (`…; exit 0`): the answer is on stdout, never in the exit code.
main()
process.exitCode = 0
