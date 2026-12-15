/**
 * `loadout check [--ci]`: the doctor's checks as a pass/fail gate a CI job can run (README § Loadouts).
 *
 * Fails (exit 1) on config errors and unknown keys, names that match nothing (an unknown loadout, an mcp in no
 * catalog, a `.mcp.json` name the file lacks, a skill missing on this path, a plugin a session here gets but this path
 * lacks (one only an optional add-on names is a warning), an mcp no server matches), and a
 * catalog entry that matches a `claude.ai <Name>` connector in the inventory but lacks `"connector": true` (the launch
 * then switches connectors off and the server never starts). With `--ci`, `CI` set, or no cached inventory, only the
 * static checks run, and it prints which ones it skipped.
 */
import { inventoryServer } from './loadout-compile.mjs'
import { resolveLoadout } from './loadout-resolve.mjs'

/** Doctor warnings that mean a name matches nothing: check fails on them. */
export const NO_MATCH = [/unknown loadout/, /is in no catalog/, /which \.mcp\.json does not define/, /matches no skill on this path/, /no server on this path matches it/, /is not defined \(top-level `zones`/]

/**
 * The plugins a session here actually gets: those on in the default loadout (the tree or repo `use`, else the
 * default) and in each `roles` loadout. A missing plugin only an optional add-on names is a warning, not a failure.
 */
export function usedPlugins(loaded) {
  const used = new Set()
  const roles = new Set(['base', 'user', 'repo'].flatMap((l) => Object.keys(loaded.layers[l]?.roles ?? {})))
  for (const session of [{}, ...[...roles].map((role) => ({ role }))]) {
    const r = resolveLoadout(loaded, session)
    for (const i of r.items?.plugins ?? []) if (i.on) used.add(i.name)
  }
  return used
}

/** The inventory checks a run without an inventory skips. */
export const INVENTORY_CHECKS = ['connector flags', 'skills present', 'plugins installed', 'mcp servers matched']

/** Catalog mcp entries (base, user, repo) that match a `claude.ai <Name>` server but lack `"connector": true`. */
export function connectorErrors(loaded, inv) {
  const errors = []
  for (const layer of ['base', 'user', 'repo']) {
    for (const [key, entry] of Object.entries(loaded.layers[layer]?.catalog?.mcp ?? {})) {
      if (!entry || entry.connector) continue
      const real = inventoryServer(key, entry, inv)
      if (real && /^claude\.ai /.test(real))
        errors.push(`${layer}.catalog.mcp.${key} matches the connector "${real}" but lacks "connector": true, so a launch that adds it switches connectors off and drops it`)
    }
  }
  return errors
}

/**
 * @param {{ config: {errors: string[], warnings: string[]}, inventory?: {errors: string[], warnings: string[]} | null,
 *   inv?: object | null, skipWhy?: string | null, used?: Set<string> }} p
 * @returns {{ lines: string[], failed: number }}
 */
export function checkLines({ config, inventory = null, inv = null, skipWhy = null, used = new Set() }) {
  const missingUsed = (w) => {
    const m = /^plugin "(.+)" is not installed$/.exec(w)
    return Boolean(m && used.has(m[1]))
  }
  const noMatch = (w) => NO_MATCH.some((re) => re.test(w)) || missingUsed(w)
  const fails = [...config.errors, ...config.warnings.filter(noMatch)]
  const notes = config.warnings.filter((w) => !noMatch(w))
  if (inv && inventory) {
    fails.push(...inventory.errors, ...inventory.warnings.filter(noMatch))
    notes.push(...inventory.warnings.filter((w) => !noMatch(w)))
  }
  const lines = [...new Set(fails)].map((e) => `error: ${e}`)
  lines.push(...[...new Set(notes)].map((w) => `warning: ${w}`))
  if (!inv) lines.push(`skipped: ${INVENTORY_CHECKS.join(', ')} (${skipWhy ?? 'no inventory'})`)
  lines.push(fails.length ? `check: ${new Set(fails).size} problem(s)` : `ok: ${inv ? 'all checks pass' : 'static checks pass'}`)
  return { lines, failed: new Set(fails).size }
}
