/**
 * Prod and dev identifiers for `cred-audit`: the repo's `fleet.config.json` (`prod`, `dev`), else
 * `~/.config/fleet/config.json`, plus the repo's platform.config.json: `lanes.prod.cloudflareAccountId` (and
 * `accounts.prod.…`), else the legacy top-level `cloudflareAccountId` (today's account is prod);
 * `lanes.prod.pulumiBackend` (the prod state bucket), any other state bucket under lanes.prod / a platform key / in the
 * prod account (dev-platform's bucket), and `lanes.dev.pulumiBackend` (the dev bucket, D10).
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import { findRepoConfig } from '../../secret-guard/lib/config.mjs'

const strings = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x) : [])

function readJson(file) {
  try {
    return file && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
  } catch {
    return null
  }
}

/** Every DIY state URL (`s3://`, `gs://`, `azblob://`) in a config object, with its key path. */
function stateUrls(node, path = [], out = []) {
  if (typeof node === 'string') {
    if (/^(?:s3|gs|azblob):\/\//i.test(node.trim())) out.push([path, node.trim()])
  } else if (node && typeof node === 'object' && path.length < 8) {
    for (const [k, v] of Object.entries(node)) if (k !== '$comment') stateUrls(v, [...path, k], out)
  }
  return out
}

/** @param {string | null | undefined} start directory to search upward from */
export function loadPlatformContext(start, home = homedir()) {
  const fleet = readJson(findRepoConfig(start)) ?? readJson(join(home, '.config', 'fleet', 'config.json')) ?? {}
  const out = {
    prodAccountIds: strings(fleet.prod?.cloudflareAccountIds),
    prodPulumiBackends: strings(fleet.prod?.pulumiBackends),
    devPulumiBackends: strings(fleet.dev?.pulumiBackends),
    devAccountIds: strings(fleet.dev?.cloudflareAccountIds),
    ...(strings(fleet.prod?.pulumiOrgs).length ? { prodPulumiOrgs: strings(fleet.prod.pulumiOrgs) } : {}),
  }
  let dir = start ? resolve(start) : null
  for (let i = 0; dir && i < 40; i++) {
    const path = join(dir, 'platform.config.json')
    if (existsSync(path)) {
      let config = {}
      try {
        config = JSON.parse(readFileSync(path, 'utf8'))
      } catch {
        return out
      }
      const prod = config?.lanes?.prod ?? config?.accounts?.prod ?? null
      const dev = config?.lanes?.dev ?? config?.accounts?.dev ?? null
      // The state-only account (stateAccount, D11) holds prod state: off-limits like the prod account.
      const ids = [prod?.cloudflareAccountId, prod?.accountId, config?.stateAccount?.cloudflareAccountId]
      if (!prod && config.cloudflareAccountId && config.cloudflareAccountId !== dev?.cloudflareAccountId) ids.push(config.cloudflareAccountId)
      out.prodAccountIds.push(...ids.filter((x) => typeof x === 'string' && /^[0-9a-f]{32}$/i.test(x)))
      out.devAccountIds.push(...[dev?.cloudflareAccountId, dev?.accountId].filter((x) => typeof x === 'string' && /^[0-9a-f]{32}$/i.test(x)))
      // The prod backend (a DIY URL): prod state.
      for (const backend of [prod?.pulumiBackend]) {
        const url = typeof backend === 'string' ? backend : backend?.url
        if (typeof url === 'string' && /^[a-z0-9]+:\/\//i.test(url)) out.prodPulumiBackends.push(url)
      }
      // D10: the dev state bucket (named in hints; same-name buckets are told apart by endpoint)
      for (const backend of [dev?.pulumiBackend]) {
        const url = typeof backend === 'string' ? backend : backend?.url
        if (typeof url === 'string' && /^[a-z0-9]+:\/\//i.test(url)) out.devPulumiBackends.push(url)
      }
      // Every other state bucket the config names is off-limits when it is under lanes.prod, under a
      // key that says platform (dev-platform's bucket lives in the prod account), or names the prod
      // account: found by walking the config, so the field's name doesn't matter.
      for (const [path, url] of stateUrls(config)) {
        if (out.devPulumiBackends.includes(url) || out.prodPulumiBackends.includes(url)) continue
        const inProdAccount = out.prodAccountIds.some((id) => url.toLowerCase().includes(id.toLowerCase()))
        if (path[0] === 'lanes' && (path[1] === 'prod' || /platform/i.test(path.slice(1).join('.')))) out.prodPulumiBackends.push(url)
        else if (inProdAccount || /platform/i.test(path.join('.'))) out.prodPulumiBackends.push(url)
      }
      return out
    }
    const up = dirname(dir)
    if (up === dir) break
    dir = up
  }
  return out
}
