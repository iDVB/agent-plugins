/**
 * loadout setup — the portable `claude()` line for hand-started sessions (#256).
 *
 *   loadout setup shell [--shell zsh|bash|fish]      print the lines (nothing written)
 *   loadout setup status [--shell s] [--rc file]     what is in the rc now, and which fleet the launcher would use
 *   loadout setup write [--shell s] [--rc file] [--yes]   copy the launcher, add or replace the rc block
 *   loadout setup off [--shell s] [--rc file] [--yes]     remove the rc block and the launcher copy
 *
 * write also adds what this account is missing for the plugins, once per machine: the marketplace and user-scope
 * installs of fleet, guard and extras (Claude Code, and Codex where it is set up), through `fleet-update --keep`, so an
 * account already on a release stays on it. status shows them.
 *
 * Without --yes, write and off only show what they would change. The rc block sits between marker lines; an older
 * fleet `claude()` line (a hard-coded `…/plugins/fleet/bin/loadout exec` one) is replaced in place.
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { installRepoPlugins, missingRepoPlugins, repoFacts, repoRootOf, teamWarnings } from './loadout-team.mjs'
import { CODEX_PLUGINS, PLUGINS, claudeDir, codexDir, ownMarketplace, parseArgs as updateArgs, readClaude, readCodex, update } from './update.mjs'

export const BEGIN = '# >>> fleet loadout >>>'
export const END = '# <<< fleet loadout <<<'
const HERE = dirname(fileURLToPath(import.meta.url))
export const LAUNCHER_SRC = resolve(
  fileURLToPath(import.meta.url),
  '..',
  '..',
  'bin',
  'fleet-claude.mjs',
)
const SHELLS = ['zsh', 'bash', 'fish']
// A fleet claude() line written by hand or by an older `loadout setup shell`.
const OLD_LINE =
  /^\s*(claude\s*\(\)\s*\{|function\s+claude\b).*(plugins\/fleet\/bin\/loadout\b|fleet-claude)/

export function detectShell(env = process.env) {
  const s = basename(env.SHELL ?? '')
  return SHELLS.includes(s) ? s : 'zsh'
}

export function rcFile(shell, home = homedir()) {
  if (shell === 'fish') return join(home, '.config', 'fish', 'config.fish')
  if (shell === 'bash') return join(home, '.bashrc')
  return join(home, '.zshrc')
}

/** The stable launcher copy, as written in the rc ($HOME-relative when it can be) and as an absolute path. */
export function launcherPath(env = process.env, home = homedir()) {
  const abs = join(env.XDG_DATA_HOME || join(home, '.local', 'share'), 'fleet', 'fleet-claude.mjs')
  const inRc = abs.startsWith(`${home}/`) ? `$HOME/${abs.slice(home.length + 1)}` : abs
  return { abs, inRc }
}

/** The name an existing `claude` function (an account shim, say) is kept under (#285). */
export const PREV = '__fleet_claude_prev'

/**
 * The managed block for one shell. With no `claude` function defined before it, `claude` runs the launcher (plain
 * `claude` when the launcher or node is gone). With one (an account shim from ~/.zshenv, say), the block keeps it as
 * `__fleet_claude_prev` and launches through it: the launcher prints only the loadout's env and args (`--emit`), the
 * function applies them in a subshell (fish: function-scoped variables) and calls the kept function, so the shim
 * still picks the account, config dir and binary. Any failure calls the kept function with the original args.
 */
export function block(shell, inRc) {
  const q = `"${inRc}"`
  let body
  if (shell === 'fish') {
    body = [
      `if functions -q claude; and not functions claude | string match -q '*fleet-claude.mjs*'; functions -e ${PREV}; functions -c claude ${PREV}; end`,
      `if functions -q ${PREV}`,
      `  function claude`,
      `    set -l fc`,
      `    if test -f ${q}; and command -q node; set fc (node ${q} --emit=fish -- $argv | string split0); end`,
      `    if test (count $fc) -eq 0; ${PREV} $argv; return; end`,
      `    set -l n $fc[1]; set -e fc[1]`,
      `    while test $n -gt 0; set -l kv (string split -m1 = -- $fc[1]); set -fx $kv[1] $kv[2..-1]; set -e fc[1]; set n (math $n - 1); end`,
      `    ${PREV} $fc`,
      `  end`,
      `else`,
      `  function claude; if test -f ${q}; and command -q node; node ${q} $argv; else; command claude $argv; end; end`,
      `end`,
    ]
  } else {
    const keep =
      shell === 'bash'
        ? `if declare -F claude >/dev/null && [[ "$(declare -f claude)" != *fleet-claude.mjs* ]]; then __fc="$(declare -f claude)"; eval "${PREV}\${__fc#claude}"; unset __fc; fi`
        : `if (( $+functions[claude] )) && [[ "$functions[claude]" != *fleet-claude.mjs* ]]; then functions -c claude ${PREV}; fi`
    const has = shell === 'bash' ? `declare -F ${PREV} >/dev/null` : `(( $+functions[${PREV}] ))`
    body = [
      keep,
      `if ${has}; then`,
      `  claude() { local fc; if [ -f ${q} ] && command -v node >/dev/null 2>&1 && fc="$(node ${q} --emit=sh -- "$@")"; then (eval "$fc"; ${PREV} "$@"); else ${PREV} "$@"; fi; }`,
      `else`,
      `  claude() { if [ -f ${q} ] && command -v node >/dev/null 2>&1; then node ${q} "$@"; else command claude "$@"; fi; }`,
      `fi`,
    ]
  }
  return [
    BEGIN,
    '# Hand-started Claude sessions start on the fleet loadout (/fleet:loadout). `command claude` skips it.',
    '# A claude function defined before this block (an account shim) is kept and fleet launches through it.',
    ...body,
    END,
  ].join('\n')
}

/** rc text → { text, changed, found: 'block'|'old'|null } with the block added or replaced. */
export function addBlock(rc, blk) {
  const lines = rc.split('\n')
  const b = lines.indexOf(BEGIN)
  const e = b >= 0 ? lines.indexOf(END, b) : -1
  if (b >= 0 && e > b) {
    const next = [...lines.slice(0, b), ...blk.split('\n'), ...lines.slice(e + 1)].join('\n')
    return { text: next, changed: next !== rc, found: 'block' }
  }
  const old = lines.findIndex((l) => OLD_LINE.test(l))
  if (old >= 0) {
    // Drop the old line and a fleet comment right above it (the two that `setup shell` used to print).
    let start = old
    while (start > 0 && /^#.*(loadout|`command claude`)/.test(lines[start - 1])) start--
    const kept = lines.filter((l, i) => i < start || (i > old && !OLD_LINE.test(l)))
    kept.splice(start, 0, ...blk.split('\n'))
    return { text: kept.join('\n'), changed: true, found: 'old' }
  }
  const sep = rc === '' ? '' : rc.endsWith('\n') ? '\n' : '\n\n'
  return { text: `${rc}${sep}${blk}\n`, changed: true, found: null }
}

/** rc text → { text, changed } with the block and any old fleet line removed. */
export function removeBlock(rc) {
  const lines = rc.split('\n')
  const b = lines.indexOf(BEGIN)
  const e = b >= 0 ? lines.indexOf(END, b) : -1
  let kept = b >= 0 && e > b ? [...lines.slice(0, b), ...lines.slice(e + 1)] : lines
  kept = kept.filter((l) => !OLD_LINE.test(l))
  if (b > 0 && kept[b - 1] === '' && (kept[b] === '' || kept[b] === undefined))
    kept.splice(b - 1, 1)
  const text = kept.join('\n')
  return { text, changed: text !== rc }
}

const read = (f) => (existsSync(f) ? readFileSync(f, 'utf8') : '')

/**
 * What this account lacks for the plugins: { market, claude: { state, missing[] }, codex: { state, missing[] } | null }.
 * Codex counts only where it is set up (its config.toml exists).
 */
export function pluginNeeds({ env = process.env, home = homedir(), market = ownMarketplace() } = {}) {
  if (!market) return null
  const lack = (st, list = PLUGINS) => (st.present ? list.filter((p) => st.user[p] === undefined) : ['marketplace', ...list.filter((p) => st.user[p] === undefined)])
  const cs = readClaude(claudeDir(env, home), market)
  const ch = codexDir(env, home)
  const xs = existsSync(join(ch, 'config.toml')) ? readCodex(ch, market) : null
  return { market, claude: { state: cs, missing: lack(cs) }, codex: xs && { state: xs, missing: lack(xs, CODEX_PLUGINS) } }
}

const needsLine = (n) => {
  if (!n) return 'plugins: cannot tell which marketplace this fleet came from'
  const one = (name, h) => {
    if (!h) return null
    const at = h.state.present ? (h.state.ref ? `at ${h.state.ref}` : 'follows the default branch') : 'not added'
    const vs = PLUGINS.map((p) => `${p} ${h.state.user[p] ?? '-'}`).join(', ')
    return `${name}: ${vs} (marketplace ${n.market} ${at})${h.missing.length ? `; missing ${h.missing.join(', ')}` : ''}`
  }
  const parts = [one('claude', n.claude), one('codex', n.codex)].filter(Boolean)
  const any = n.claude.missing.length || n.codex?.missing.length
  return `plugins: ${parts.join(' · ')}${any ? ' — setup write --yes adds them' : ''}`
}

const missingArgs = (n) => (n && (n.claude.missing.length || n.codex?.missing.length) ? ['--keep', ...(n.codex?.missing.length ? [] : ['--claude-only']), ...(n.claude.missing.length ? [] : ['--codex-only'])] : null)

/**
 * A launcher copy that switches on by the repo's fleet.config.json (not by an install record). A copy without it
 * applies the old on-switch before it hands off, so it needs one refresh. The second form matches launchers shipped
 * before the marker.
 */
export const CONFIG_SWITCH = /@fleet-launcher-config-switch|const CONFIG = 'fleet\.config\.json'/

/**
 * The launcher copy's state (#384): `current`, `missing`, `hands off` (another version, but it runs the launcher of
 * the fleet that applies to each folder, so it needs no refresh), `old switch` (hands off, but decides whether to
 * start a loadout by the old install-record rule first: `setup write` once) or `stale` (too old to hand off).
 */
export function copyState(abs, src = LAUNCHER_SRC) {
  if (!existsSync(abs)) return { state: 'missing', text: 'missing' }
  const copy = read(abs)
  if (copy === read(src)) return { state: 'current', text: 'current' }
  if (copy.includes('@fleet-launcher-hands-off') && CONFIG_SWITCH.test(copy))
    return { state: 'hands off', text: "another version, but it runs the launcher of the fleet that applies to each folder; nothing to do" }
  if (copy.includes('@fleet-launcher-hands-off'))
    return { state: 'old switch', text: 'older than this release: it decides by install records, not the repo\'s fleet.config.json, before handing off; refresh: run /fleet:loadout setup (setup write --yes) once' }
  return { state: 'stale', text: 'older than this fleet and runs its own old code: run /fleet:loadout setup (setup write --yes) once to refresh it' }
}

/** One `loadout doctor` line about the launcher copy, or null when it's current, hands off, or there is none. */
export function copyLine({ env = process.env, home = homedir() } = {}) {
  const lp = launcherPath(env, home)
  const s = copyState(lp.abs)
  return s.state === 'stale' || s.state === 'old switch' ? `warning: launcher copy ${lp.abs} is ${s.text}` : null
}

export async function setup({ positional, opts, ctx }) {
  const sub = opts.loadout ?? positional[0] ?? 'status'
  const env = ctx.env ?? process.env
  const home = ctx.home ?? homedir()
  const shell = opts.shell ?? detectShell(env)
  if (!SHELLS.includes(shell)) throw new Error(`--shell must be one of ${SHELLS.join(', ')}`)
  const rc = opts.rc ?? rcFile(shell, home)
  const lp = launcherPath(env, home)
  const blk = block(shell, lp.inRc)
  const yes = opts.flags.has('yes')

  if (sub === 'shell') {
    ctx.out(
      `# ${shell}: add to ${rc} (or run \`loadout setup write --yes\`); the launcher copy goes to ${lp.abs}\n${blk}`,
    )
    return 0
  }
  if (sub === 'status') {
    const text = read(rc)
    const has = text.split('\n').includes(BEGIN)
    const old = text.split('\n').find((l) => OLD_LINE.test(l))
    const copy = copyState(lp.abs).text
    // Imported here, not at the top: the launcher imports loadout.mjs, so a static import would be a cycle.
    const { launcherLine, installSkewLine } = await import(pathToFileURL(LAUNCHER_SRC).href)
    const where = { cwd: ctx.cwd ?? process.cwd(), env, home }
    const state = has
      ? addBlock(text, blk).changed
        ? 'set up (block differs; write updates it)'
        : 'set up'
      : old
        ? 'old fleet line (write replaces it)'
        : 'not set up'
    ctx.out(
      [
        `shell: ${shell} · rc: ${rc}`,
        `rc: ${state}`,
        `launcher: ${lp.abs} (${copy})`,
        launcherLine(where),
        installSkewLine(where),
        needsLine((ctx.pluginNeeds ?? pluginNeeds)({ env, home })),
      ]
        .filter(Boolean)
        .join('\n'),
    )
    return 0
  }
  if (sub === 'write') {
    const before = read(rc)
    const r = addBlock(before, blk)
    const copyStale = read(lp.abs) !== read(LAUNCHER_SRC)
    const plug = missingArgs((ctx.pluginNeeds ?? pluginNeeds)({ env, home }))
    if (!r.changed && !copyStale && !plug) {
      ctx.out(`already set up: ${rc}`)
      return 0
    }
    if (!yes) {
      ctx.out(
        [
          `would ${copyStale ? `copy the launcher to ${lp.abs} and ` : ''}${r.changed ? `${r.found === 'block' ? 'update the block in' : r.found === 'old' ? 'replace the old fleet line in' : 'add to'} ${rc}:` : 'leave the rc as is'}`,
          ...(r.changed ? [blk] : []),
          ...(plug ? [`and add the missing plugins at user scope: fleet-update ${plug.join(' ')}`] : []),
          'run again with --yes to write',
        ].join('\n'),
      )
      return 0
    }
    let plugRc = 0
    if (plug) {
      plugRc = (ctx.pluginSetup ?? ((args) => update(updateArgs(args), { env, home, out: ctx.out })))(plug)
      if (plugRc) ctx.out(`plugins: fleet-update ${plug.join(' ')} exited ${plugRc}; the rc step goes on`)
    }
    if (!r.changed && !copyStale) return plugRc
    if (copyStale) {
      mkdirSync(dirname(lp.abs), { recursive: true })
      writeFileSync(lp.abs, read(LAUNCHER_SRC))
      chmodSync(lp.abs, 0o755)
    }
    if (r.changed) {
      mkdirSync(dirname(rc), { recursive: true })
      writeFileSync(rc, r.text)
    }
    ctx.out(
      `${r.changed ? `wrote ${rc}` : `${rc} unchanged`}${copyStale ? `; launcher at ${lp.abs}` : ''}. Open a new shell (or \`source ${rc}\`).`,
    )
    return plugRc
  }
  if (sub === 'team') {
    // One-time teammate setup for a team repo (#395): the launcher and fleet/guard/extras (setup write), then every
    // plugin the repo's committed settings enable, at user scope so every clone and worktree has them. Safe to rerun.
    const { loadLayers } = await import('./loadout-resolve.mjs')
    const loaded = loadLayers({ cwd: ctx.cwd ?? process.cwd(), home, env })
    const facts = repoFacts(repoRootOf(loaded.files.repo))
    if (!facts) {
      ctx.out('setup team: no fleet.config.json above this folder; run it inside the team repo')
      return 1
    }
    const own = ownMarketplace()
    const missing = missingRepoPlugins(facts, claudeDir(env, home), { skip: own ? [own] : [] })
    if (!yes) {
      ctx.out(
        [
          `team repo: ${facts.root}`,
          'would: write the claude() launcher and add fleet, guard and extras at user scope (setup write), set up the',
          'usage footer (status line with lo:<loadout>, usage and version; the Herdr sidebar line), then',
          missing.length ? `install the repo's plugins at user scope: ${missing.join(', ')}` : "the repo's other plugins: all installed",
          'run again with --yes to do it',
        ].join('\n'),
      )
      return 0
    }
    const rc = await setup({ positional: ['write'], opts: { ...opts, loadout: 'write' }, ctx })
    // The footer (usage/setup.mjs apply): safe to rerun; it changes only what differs.
    const usage = (ctx.usageApply ?? (() => spawnSync(process.execPath, [join(HERE, '..', 'usage', 'setup.mjs'), 'apply', '--yes'], { encoding: 'utf8', env })))()
    ctx.out(usage.status === 0 ? 'footer: set up' : `footer: usage setup exited ${usage.status}: ${(usage.stderr || usage.stdout || '').trim().split('\n').pop()}`)
    const lines = missing.length ? (ctx.installRepoPlugins ?? installRepoPlugins)(facts, missing, { env }) : ["plugins: the repo's plugins are all installed"]
    const warns = teamWarnings(loaded, facts)
    ctx.out(
      [
        ...lines,
        ...warns.map((w) => `warning: ${w}`),
        'done: open a new shell, start claude in the repo, and run `loadout doctor` to check the session matches the repo. Nothing to rerun after plugin updates.',
      ].join('\n'),
    )
    return rc || (lines.some((l) => l.includes('failed')) ? 1 : 0)
  }
  if (sub === 'off') {
    const before = read(rc)
    const r = removeBlock(before)
    const hasCopy = existsSync(lp.abs)
    if (!r.changed && !hasCopy) {
      ctx.out(`nothing to remove: ${rc}`)
      return 0
    }
    if (!yes) {
      ctx.out(
        `would ${r.changed ? `remove the fleet claude() lines from ${rc}` : `leave ${rc} as is`}${hasCopy ? ` and delete ${lp.abs}` : ''}; run again with --yes`,
      )
      return 0
    }
    if (r.changed) writeFileSync(rc, r.text)
    if (hasCopy) rmSync(lp.abs)
    ctx.out(
      `removed. Open a new shell, or \`unfunction claude\` (zsh) / \`unset -f claude\` (bash) / \`functions -e claude\` (fish).`,
    )
    return 0
  }
  throw new Error(
    'usage: loadout setup <shell|status|write|team|off> [--shell zsh|bash|fish] [--rc file] [--yes]',
  )
}
