/**
 * Card filters shared by `board list`, the watch (NEW cards) and its pane, from `--project`, `--owner`,
 * `--not-owner`, `--unclaimed` and `--milestone`: `{ label, owner, notOwner, unclaimed, milestone }` (a project is
 * filtered by its label; `--milestone none` is cards without one). A card is anything with `labels` and `assignees`,
 * as names or as GitHub's `{ name }` / `{ login }` objects, and `milestone` as a title or GitHub's `{ title }`.
 */
const names = (xs, key) => (xs ?? []).map((x) => (typeof x === 'string' ? x : x?.[key]))

/** `--milestone none`: cards with no milestone. */
export const NO_MILESTONE = { none: true }

export function hasFilters(f = {}) {
  return Boolean(f.label || f.owner || f.notOwner || f.unclaimed || f.milestone)
}

function milestoneMatches(card, want) {
  const m = card.milestone
  const title = typeof m === 'string' ? m : (m?.title ?? null)
  if (want === NO_MILESTONE || want?.none) return !title
  return Boolean(title) && title.toLowerCase() === String(want).toLowerCase()
}

export function matches(card, f = {}) {
  const labels = names(card.labels, 'name')
  const assignees = names(card.assignees, 'login').map((a) => String(a).toLowerCase())
  if (f.label && !labels.includes(f.label)) return false
  if (f.owner && !assignees.includes(f.owner.toLowerCase())) return false
  if (f.notOwner && assignees.includes(f.notOwner.toLowerCase())) return false
  if (f.unclaimed && assignees.length) return false
  if (f.milestone && !milestoneMatches(card, f.milestone)) return false
  return true
}

/**
 * Filters from flags: `--project` becomes its label (board.projects, else the name is the label); `@me` in
 * `--owner` / `--not-owner` is `me` (the caller's login).
 */
export function filtersFromFlags(flags, { projectLabel = (p) => p, me = null } = {}) {
  const who = (v) => {
    const login = String(v).replace(/^@/, '')
    if (login === 'me') {
      if (!me) throw new Error('@me needs your login')
      return me
    }
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(login))
      throw new Error(`"${v}" is not a GitHub login`)
    return login
  }
  const f = {}
  if (flags.project) f.label = projectLabel(flags.project)
  if (flags.owner) f.owner = who(flags.owner)
  if (flags['not-owner']) f.notOwner = who(flags['not-owner'])
  if (flags.unclaimed) f.unclaimed = true
  if (flags.milestone !== undefined) {
    const m = String(flags.milestone).trim()
    if (!m) throw new Error('--milestone needs a title (or none)')
    f.milestone = m.toLowerCase() === 'none' ? NO_MILESTONE : m
  }
  if (f.unclaimed && f.owner) throw new Error('--unclaimed and --owner contradict each other')
  return f
}
