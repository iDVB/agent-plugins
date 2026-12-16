/**
 * Credential detectors shared by the redactor, the hooks and the CLI.
 *
 * Two tiers:
 *  - `STRUCTURAL` — the token format is self-identifying. Near-zero false positives,
 *    so these are safe to act on anywhere, including denying a tool call.
 *  - `CONTEXTUAL` — a high-entropy blob that only looks like a credential because of
 *    the key, flag or header next to it. Used for redaction, not for hard denial.
 *
 * Each rule keeps a `cls` used in the replacement marker so a reader can tell what was
 * removed without learning anything about the value.
 */

/** @typedef {{ id: string, cls: string, re: RegExp, group?: number }} Rule */

/** @type {Rule[]} */
export const STRUCTURAL = [
  { id: 'doppler-token', cls: 'DOPPLER_TOKEN', re: /\bdp\.(?:st|pt|sa|ct|scim|audit)\.[A-Za-z0-9._-]{14,}[A-Za-z0-9_-]/g },
  { id: 'pulumi-token', cls: 'PULUMI_TOKEN', re: /\bpul-[0-9a-f]{40}\b/g },
  { id: 'slack-token', cls: 'SLACK_TOKEN', re: /\bxox[baprse]-[A-Za-z0-9-]{10,}/g },
  { id: 'slack-webhook', cls: 'SLACK_WEBHOOK', re: /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/+_-]{20,}/g },
  { id: 'github-token', cls: 'GITHUB_TOKEN', re: /\bgh[pousr]_[A-Za-z0-9]{30,}/g },
  { id: 'github-pat', cls: 'GITHUB_PAT', re: /\bgithub_pat_[A-Za-z0-9_]{50,}/g },
  { id: 'aws-akid', cls: 'AWS_ACCESS_KEY_ID', re: /\b(?:A3T[A-Z0-9]|AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16}\b/g },
  { id: 'gcp-sa-key', cls: 'GCP_SA_KEY', re: /"private_key"\s*:\s*"-----BEGIN[^"]+"/g },
  { id: 'private-key', cls: 'PRIVATE_KEY', re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/g },
  { id: 'jwt', cls: 'JWT', re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
  { id: 'doppler-cli-token-file', cls: 'DOPPLER_CLI_TOKEN', re: /\bdp\.ct\.[A-Za-z0-9._-]{14,}[A-Za-z0-9_-]/g },
  { id: 'contentful-cma', cls: 'CONTENTFUL_TOKEN', re: /\bCFPAT-[A-Za-z0-9_-]{20,}/g },
  { id: 'hubspot-token', cls: 'HUBSPOT_TOKEN', re: /\bpat-(?:na|eu)\d?-[0-9a-fA-F-]{20,}/g },
  { id: 'auth0-mgmt', cls: 'AUTH0_TOKEN', re: /\bey[A-Za-z0-9_-]{30,}\.[A-Za-z0-9_-]{30,}/g },
  // Cloudflare's prefixed tokens (Access service-token secrets and friends, #464).
  { id: 'cloudflare-prefixed', cls: 'CLOUDFLARE_TOKEN', re: /\bcf(?:ast|at|ut|k)_[A-Za-z0-9_-]{20,}/g },
  { id: 'algolia-key', cls: 'ALGOLIA_KEY', re: /\b(?:algolia|ALGOLIA)[A-Za-z0-9_]*[=:\s]+[0-9a-f]{32}\b/g },
]

/**
 * Contextual rules capture the whole `key = value` shape but only the value group is
 * replaced, so the surrounding line stays readable and the agent can still see WHICH
 * variable it was looking at.
 */
/** @type {Rule[]} */
export const CONTEXTUAL = [
  {
    id: 'authorization-header',
    cls: 'AUTH_HEADER',
    re: /\b(authorization\s*:\s*(?:bearer|basic|token)\s+)([A-Za-z0-9._~+/=-]{12,})/gi,
    group: 2,
  },
  {
    id: 'cf-api-token-flag',
    cls: 'CLOUDFLARE_API_TOKEN',
    re: /\b(-{1,2}api-?token[= ]+)([A-Za-z0-9_-]{30,})/gi,
    group: 2,
  },
  {
    id: 'secretish-assignment',
    cls: 'SECRET_VALUE',
    // KEY=value / KEY: value / "KEY": "value" where KEY smells like a credential
    re: /\b([A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|API_?KEY|APIKEY|CLIENT_SECRET|ACCESS_KEY|PRIVATE_KEY|CREDENTIAL)[A-Z0-9_]*"?\s*[:=]\s*"?)([^\s"'`,;)]{12,})/g,
    group: 2,
  },
  {
    id: 'secretish-table-cell',
    cls: 'SECRET_VALUE',
    // `│ NAME │ value │` as printed by doppler/wrangler/gh table output. The surrounding
    // box-drawing characters make this unambiguous, so the name list can be broad here
    // without the false positives a bare KEY=value rule would produce in source code.
    re: /([│|]\s*[A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|API_?KEY|APIKEY|KEY|CLIENT_SECRET|ACCESS|PRIVATE|CREDENTIAL|AUTH|DSN|SALT|SIGNING|WEBHOOK)[A-Z0-9_]*\s*[│|]\s+)([^\s│|][^│|]{7,}?)(\s*[│|])/g,
    group: 2,
  },
  {
    // Credential headers as an error or a request dump prints them, any case, quoted or not (#464).
    id: 'credential-header',
    cls: 'AUTH_HEADER',
    re: /((?:^|[\s{,'"])['"]?(?:cf-access-client-secret|cf-access-token|cf-access-jwt-assertion|x-api-key|x-auth-token|x-access-token|proxy-authorization|cookie|set-cookie)['"]?\s*[:=]\s*['"]?)([^\s'",;}]{12,})/gi,
    group: 2,
  },
  {
    id: 'cf-global-key',
    cls: 'CLOUDFLARE_GLOBAL_KEY',
    re: /\b(x-auth-key\s*:\s*)([0-9a-f]{37})/gi,
    group: 2,
  },
]

export const ALL_RULES = [...STRUCTURAL, ...CONTEXTUAL]

/** Values that look secret-shaped but are deliberate placeholders. */
// Deliberately narrow. Anything that merely *says* it is fake (FAKE, dummy, test…) is
// NOT excluded: `echo FAKE$REAL_TOKEN` would otherwise be a one-word bypass.
const PLACEHOLDER = /^(?:x{3,}|\*{3,}|\.{3,}|<[^>]*>|\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|REDACTED|redacted|null|undefined|true|false|example|changeme|your[-_]?\w*|placeholder)$/

function isPlaceholder(value) {
  if (!value) return true
  if (PLACEHOLDER.test(value)) return true
  // A value containing our own marker must not be re-flagged.
  return value.includes('«REDACTED')
}

export function marker(cls) {
  return `«REDACTED:${cls}»`
}

/**
 * Replace every credential-shaped run in `text`.
 *
 * @param {string} text
 * @param {{ rules?: Rule[], extraValues?: string[] }} [options]
 *   `extraValues` are exact strings to scrub (used when a caller already knows a real
 *   value, e.g. the sanctioned runner scrubbing what it just injected).
 * @returns {{ text: string, hits: { id: string, cls: string, count: number }[] }}
 */
export function redact(text, { rules = ALL_RULES, extraValues = [] } = {}) {
  if (typeof text !== 'string' || text.length === 0) return { text: text ?? '', hits: [] }
  /** @type {Map<string, { id: string, cls: string, count: number }>} */
  const hits = new Map()
  let out = text

  for (const value of extraValues) {
    if (!value || value.length < 8 || isPlaceholder(value)) continue
    const parts = out.split(value)
    if (parts.length === 1) continue
    out = parts.join(marker('KNOWN_SECRET'))
    const rec = hits.get('known-value') ?? { id: 'known-value', cls: 'KNOWN_SECRET', count: 0 }
    rec.count += parts.length - 1
    hits.set('known-value', rec)
  }

  for (const rule of rules) {
    rule.re.lastIndex = 0
    out = out.replace(rule.re, (match, ...rest) => {
      const groups = rest.slice(0, -2)
      if (rule.group) {
        const value = groups[rule.group - 1]
        if (isPlaceholder(value)) return match
        const prefix = groups.slice(0, rule.group - 1).join('')
        const rec = hits.get(rule.id) ?? { id: rule.id, cls: rule.cls, count: 0 }
        rec.count += 1
        hits.set(rule.id, rec)
        return prefix + marker(rule.cls)
      }
      if (isPlaceholder(match)) return match
      const rec = hits.get(rule.id) ?? { id: rule.id, cls: rule.cls, count: 0 }
      rec.count += 1
      hits.set(rule.id, rec)
      return marker(rule.cls)
    })
  }

  return { text: out, hits: [...hits.values()] }
}

/** Structural-only scan, for decisions that must not fire on a false positive. */
export function findStructural(text) {
  const { hits } = redact(text, { rules: STRUCTURAL })
  return hits
}

/**
 * Marker an author can put on a line (or anywhere in a file, for the file-level form) to
 * say "this credential-shaped string is a deliberate example". Same idea as
 * `# gitleaks:allow`.
 *
 * This IS a bypass, on purpose. The alternative — an allowlist of paths where secrets are
 * tolerated — is a worse bypass, because it is silent and applies to every future file in
 * that path. Writing the marker is a conscious act that appears in the diff and greps out
 * in one command, so it can be reviewed.
 */
export const ALLOW_LINE = 'secret-guard:allow-example'
export const ALLOW_FILE = 'secret-guard:allow-file'

/**
 * Structural hits in `text`, ignoring lines the author explicitly marked as examples.
 * Used for blocking decisions on file writes.
 */
export function findStructuralBlocking(text) {
  if (typeof text !== 'string') return []
  if (text.includes(ALLOW_FILE)) return []
  const offending = text
    .split('\n')
    .filter((line) => !line.includes(ALLOW_LINE))
    .join('\n')
  return findStructural(offending)
}
