// The board's write path as a library (#297): `createBoard`, then `fileCard` and `land`. No Node built-ins, no
// child processes, no files: the caller hands in the config object and GitHub transports (`fetchTransport` in a
// Worker or CI step; the CLI passes its gh / agent-gh transports). The `board` CLI runs these same functions.
import {
  cardFieldSettings,
  cardFieldValue,
  filedLine,
  hasExtraKeys,
  parseCard,
  prefixedTitle,
  renderSettings,
  renderedBody,
  screenshotMarkdown,
  splitTitle,
  titlePrefixSettings,
} from './card-rules.mjs'
import { boardSettings, statusOption } from './config.mjs'
import { createClient } from './github.mjs'
import { findProject, projectOfLabels, projectSettings, reviewUrlFor } from './projects.mjs'
import {
  agentFooter,
  cardLogins,
  createTrust,
  fetchCard,
  oneLine,
  unverifiedReasons,
} from './trust.mjs'

/**
 * fleet.config.json (as an object, or its JSON text) → the checked board settings. Throws when `repo`,
 * `board.owner` or `board.number` is missing. Nothing is read from disk: the caller loads the file.
 */
export function readBoardConfig(config) {
  const c = typeof config === 'string' ? JSON.parse(config) : (config ?? {})
  const settings = boardSettings(c)
  if (!settings.repo) throw new Error('fleet.config.json has no "repo"')
  if (!settings.owner || !settings.number)
    throw new Error('fleet.config.json has no board.owner / board.number')
  return {
    config: c,
    settings,
    projects: projectSettings(c.board),
    cardFields: cardFieldSettings(c.board),
    titlePrefix: titlePrefixSettings(c.board),
    renderCommand: renderSettings(c.board),
  }
}

/**
 * A board to call `fileCard` and `land` on. `read` reads and runs the trust checks (a person's or a read-only
 * token); `write` writes issues and comments (an App token, say); `projectWrite` writes the project board, and
 * defaults to `write` on an org-owned board and `read` on a user-owned one (a GitHub App can't write a user's
 * board). `login` is whom the agent footer names (default: the `read` token's user). `warn(line)` gets the
 * non-fatal notes (a missing field or option). `render(card)` (#309) turns a structured card into its Markdown body
 * (sync or async; the CLI passes one that runs `board.render`); without it a card with keys of its own is refused.
 */
export function createBoard({
  config,
  read,
  write = read,
  projectWrite,
  login,
  warn = () => {},
  render = null,
}) {
  if (!read) throw new Error('createBoard: a read transport is required')
  const { config: c, settings, projects, cardFields, titlePrefix } = readBoardConfig(config)
  let project = null
  const boardWriter = projectWrite ?? {
    rest: (...a) => (project?.ownerType === 'Organization' ? write : read).rest(...a),
    graphql: (...a) => (project?.ownerType === 'Organization' ? write : read).graphql(...a),
  }
  const client = createClient({ read, write, projectWrite: boardWriter })
  let me = login ?? null
  return {
    config: c,
    settings,
    projects,
    cardFields,
    titlePrefix,
    render,
    client,
    warn,
    async project() {
      project ??= await client.project(settings.owner, settings.number)
      return project
    },
    async me() {
      me ??= await client.login()
      return me
    },
    trust: () =>
      createTrust(read, {
        repo: settings.repo,
        reporters: settings.reporters,
        appName: settings.appName,
      }),
    status: (p, want, vars) => statusOption(p.status.options, want, settings.status, vars),
  }
}

const STOP_WORDS = new Set(
  'the a an and or of to in on for is it with at by from not when'.split(' '),
)

/** Title words for GitHub's issue search: the first six that say something. */
export function duplicateQuery(title) {
  return String(title)
    .replace(/^[\w-]+:\s*/, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2 && !STOP_WORDS.has(w))
    .slice(0, 6)
    .join(' ')
}

export function verdictText({ pass, stage, login, body }) {
  const head = `Tested${stage ? ` on ${stage}` : ''}${login ? ` by ${login}` : ''}: ${pass ? 'passes' : 'needs a fix'}.`
  return body?.trim() ? `${head}\n\n${body.trim()}` : head
}

const FILED_FOR = /Filed (?:via .+? )?for @([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\b/

/**
 * Whom `land` hands the card back to: the issue's author as GitHub reports it (never a bot), or a
 * "Filed … for @login" line in the body, but only on a card whose text is trusted (anyone can type it).
 */
export function reporterOf(card, { textTrusted = false } = {}) {
  const filedFor = textTrusted ? FILED_FOR.exec(card.body || '')?.[1] : null
  if (filedFor) return filedFor
  return card.author && !card.authorIsBot && !card.author.endsWith('[bot]') ? card.author : null
}

/**
 * Card text (author and every editor) is trusted and not filed for someone unverified; stricter than a verdict,
 * which `/approve` can override.
 */
export function cardTextTrusted(
  card,
  isTrusted,
  { unverifiedLabels = [], isWriter = isTrusted } = {},
) {
  if (unverifiedReasons(card, unverifiedLabels, isWriter).length) return false
  if (!(card.authorIsApp || isTrusted(card.author))) return false
  for (const edits of [card.edits, card.titleEdits]) {
    if (!(edits.total <= edits.list.length)) return false
    if (edits.list.some((e) => e.login !== card.author && !isTrusted(e.login))) return false
  }
  return true
}

export function landComment({ stage, sha, repo, reporter, url }) {
  const lines = [
    `Fixed and deployed to **${stage}**${sha ? ` at [${sha.slice(0, 7)}](https://github.com/${repo}/commit/${sha})` : ''}.`,
  ]
  lines.push('', url ? `**Review it here:** ${url}` : `**Review it on ${stage}.**`)
  if (reporter)
    lines.push(
      '',
      `@${reporter}, please check it. If it's right, pass it (or close it). If not, reply here with what's still wrong.`,
    )
  return lines.join('\n')
}

/** An existing milestone by title or number (open first, then closed); never creates one. */
export async function findMilestone(board, repo, want) {
  const w = String(want).trim()
  if (!w) throw new Error('--milestone needs a title or number')
  const pick = (ms) =>
    ms.find((m) => m.title.toLowerCase() === w.toLowerCase()) ??
    (/^\d+$/.test(w) ? ms.find((m) => m.number === Number(w)) : undefined)
  const open = await board.client.milestones(repo, { state: 'open' })
  const found = pick(open) ?? pick(await board.client.milestones(repo, { state: 'closed' }))
  if (found) return found
  const names = open.map((m) => `"${oneLine(m.title)}"`).join(', ')
  throw new Error(
    `no milestone "${w}" in ${repo} (open: ${names || 'none'}); create it in GitHub first`,
  )
}

const hasOption = (field, name) =>
  field.options.some((o) => o.name.toLowerCase() === String(name).toLowerCase())

/** Adds the options of `names` the field lacks; returns { field, added, error }. Never throws. */
export async function addMissingOptions(board, field, names) {
  const missing = [...new Set(names)].filter((n) => !hasOption(field, n))
  if (!missing.length) return { field, added: [], error: null }
  try {
    return { field: await board.client.addOptions(field, missing), added: missing, error: null }
  } catch (err) {
    return { field, added: [], error: String(err.message).split('\n')[0] }
  }
}

/** Sets a single-select field to the option named `value`; a warning (never a failure) when the board lacks either. */
export async function setSelectField(board, p, itemId, name, value, { addMissing = false } = {}) {
  let field = await board.client.field(p, name)
  if (!field) {
    board.warn(`the board has no single-select "${name}" field; run \`board init\``)
    return null
  }
  if (addMissing && !hasOption(field, value)) {
    const r = await addMissingOptions(board, field, [String(value)])
    if (r.added.length) {
      field = r.field
      board.warn(`added the option "${value}" to "${name}"`)
    } else board.warn(`couldn't add the option "${value}" to "${name}" (${r.error})`)
  }
  const option = field.options.find((o) => o.name.toLowerCase() === String(value).toLowerCase())
  if (!option) {
    board.warn(
      `"${name}" has no option "${value}" (have: ${field.options.map((o) => o.name).join(', ')}); run \`board init\``,
    )
    return null
  }
  await board.client.setField(p, itemId, field.id, option.id)
  return option.name
}

/**
 * Sets the card's Project field when the board has it; a warning (never a failure) when it can't. A project with no
 * option yet gets one first when `board.addMissingOptions: true` and the writer can edit the board (#294). Off by
 * default: the write replaces the field's whole option list, not yet proven on a real board.
 */
export async function setProjectField(board, p, itemId, project) {
  if (!project || !board.projects.fieldConfigured) return null
  return setSelectField(board, p, itemId, board.projects.field, project.option, {
    addMissing: board.config.board?.addMissingOptions === true,
  })
}

const uniq = (xs) => [...new Set(xs.filter(Boolean))]

/**
 * The body for a card: `body` when given, else the board's `render` of `card` (#309). A card with keys of its own
 * needs `render`. The rendered body is data like any other body (the trust checks read it the same way).
 */
async function cardBody(board, text, card) {
  if (card !== undefined && card !== null) {
    const c = parseCard(card, { extraKeys: Boolean(board.render) })
    if (text === null || text === undefined) {
      if (board.render) return renderedBody(await board.render(c))
      if (hasExtraKeys(c)) throw new Error('a card with keys of its own needs a render function')
      return c.body ?? null
    }
  }
  return text ?? null
}

/**
 * Files a card: a new issue on the board in status `status` (default todo). Input:
 *   { title, body, labels?, type?, project? (a board.projects name, or a project object), fields? { severity, kind },
 *     milestone? (title or number), status?, filedVia?, filedFor?, rule?, screenshotUrl?, force?, dryRun?,
 *     card? (a structured card: without `body`, the board's `render(card)` writes the body, #309) }
 * With `board.titlePrefix` the card's project name goes in front of the title (#309).
 * A card needs a project or at least one label. Unless `force`, open issues with a like title stop it:
 * { result: 'possible-duplicates', candidates } (a dry run too, with dryRun: true). Otherwise { result: 'filed', number, url, … } (or 'dry-run').
 */
export async function fileCard(board, input) {
  const { title: rawTitle } = input
  if (!rawTitle) throw new Error('--title is required')
  const project =
    input.project && typeof input.project === 'object'
      ? input.project
      : input.project
        ? findProject(board.projects, input.project)
        : null
  const fields = []
  for (const [key, value] of Object.entries(input.fields ?? {}))
    if (value !== undefined && value !== null)
      fields.push({ ...board.cardFields[key], value: cardFieldValue(board.cardFields, key, value) })
  const fieldLabels = fields
    .filter((f) => f.labelPrefix && !f.titlePrefix)
    .map((f) => `${f.labelPrefix}${f.value}`)
  const fieldOut = Object.fromEntries(fields.map((f) => [f.key, f.value]))
  // The project prefix (#309) and title-prefix fields (#300) go in front of the title; the duplicate check compares
  // bare titles.
  const title = prefixedTitle(board.cardFields, fieldOut, rawTitle, {
    titlePrefix: board.titlePrefix,
    project: project?.name,
  })
  const bareTitle = splitTitle(board.cardFields, title, board.titlePrefix).title
  const filedBy = filedLine({ via: input.filedVia, for: input.filedFor })
  const labels = uniq([
    ...(input.labels ?? []),
    ...(project ? [project.label] : []),
    ...[input.type ?? []].flat(),
    ...fieldLabels,
  ])
  if (!labels.length && !project) throw new Error('a card needs a project or a label')
  const text = await cardBody(board, input.body, input.card)
  if (text === null) throw new Error('--body or --body-file is required')
  const p = await board.project()
  const status = board.status(p, input.status || 'todo')
  const me = await board.me()
  const rules = board.config.board?.rules
  const body =
    String(text).trimEnd() +
    (input.screenshotUrl ? `\n\n${screenshotMarkdown(input.screenshotUrl)}` : '') +
    (filedBy ? `\n\n${filedBy}` : '') +
    (input.rule ? `\n\nProject rule: \`${input.rule}\`` : '') +
    (rules ? `\n\nCard rules: \`${rules}\`` : '') +
    agentFooter(me)
  const repo = board.settings.repo
  const milestone =
    input.milestone !== undefined && input.milestone !== null
      ? await findMilestone(board, repo, input.milestone)
      : null
  const milestoneOut = milestone
    ? {
        milestone: oneLine(milestone.title),
        ...(milestone.state === 'closed' ? { warning: 'that milestone is closed' } : {}),
      }
    : {}
  // A dry run checks too, so it can say whether the real run would stop (#567).
  if (!input.force) {
    const candidates = await board.client.findDuplicates(repo, duplicateQuery(bareTitle))
    if (candidates.length)
      return {
        result: 'possible-duplicates',
        ...(input.dryRun ? { dryRun: true } : {}),
        title,
        candidates: candidates.map((c) => ({ ...c, title: oneLine(c.title) })),
        fix: 'comment on the match instead, or file with --force if it is a different problem',
      }
  }
  if (input.dryRun)
    return {
      result: 'dry-run',
      repo,
      board: p.title,
      status: status.name,
      labels,
      ...(project ? { project: project.name } : {}),
      ...fieldOut,
      ...milestoneOut,
      title,
      body,
    }
  for (const l of labels) await board.client.ensureLabel(repo, l)
  const issue = await board.client.createIssue(repo, {
    title,
    body,
    labels,
    milestone: milestone?.number,
  })
  const itemId = await board.client.ensureItem(p, { id: issue.id, itemId: null })
  await board.client.setStatus(p, itemId, status.id)
  const projectOption = await setProjectField(board, p, itemId, project)
  for (const f of fields)
    if (f.field && !f.titlePrefix) await setSelectField(board, p, itemId, f.field, f.value)
  return {
    result: 'filed',
    number: issue.number,
    url: issue.url,
    status: status.name,
    labels,
    ...(project ? { project: project.name, field: projectOption } : {}),
    ...fieldOut,
    ...milestoneOut,
    ...(input.screenshotUrl ? { screenshot: input.screenshotUrl } : {}),
    ...(board.client.write.as ? { as: board.client.write.as } : {}),
  }
}

/**
 * After a deploy is live: each card → Landed (for `stage`), a comment with the review URL, and handed back to its
 * reporter. Input: { numbers, stage, sha?, url? }. The reporter comes from GitHub (the issue author), or from a
 * "Filed for @login" line only when the trust checks pass for the card's author and every editor.
 * Returns { result: 'landed', stage, cards, note? }.
 */
export async function land(board, { numbers, stage, sha = null, url: givenUrl = null }) {
  if (!stage) throw new Error('land needs a stage (only after the deploy is live)')
  if (givenUrl && !/^https:\/\/[^\s]+$/.test(givenUrl))
    throw new Error('--url must be an https URL')
  const ns = [numbers].flat().map(Number)
  if (!ns.length || ns.some((n) => !Number.isInteger(n) || n <= 0))
    throw new Error('give one or more card numbers')
  const p = await board.project()
  const repo = board.settings.repo
  const landed = board.status(p, 'landed', { stage })
  const trust = board.trust()
  const me = await board.me()
  const ps = board.projects
  const done = []
  for (const n of ns) {
    const issue = await board.client.issue(repo, n, p.id)
    if (!issue.open) throw new Error(`#${n} is closed; nothing to land`)
    const card = await fetchCard(board.client.read, repo, n, board.settings.appName)
    const { isTrusted, isWriter } = await trust.resolve(cardLogins(card))
    const reporter = reporterOf(card, {
      textTrusted: cardTextTrusted(card, isTrusted, {
        unverifiedLabels: board.settings.unverifiedLabels,
        isWriter,
      }),
    })
    // Each card's own project's review URL for the stage, unless `url` names one for all of them.
    const project = ps.configured ? projectOfLabels(ps, issue.labels) : null
    const url = givenUrl || reviewUrlFor(project, stage)
    await board.client.setStatus(p, await board.client.ensureItem(p, issue), landed.id)
    await board.client.comment(
      repo,
      n,
      landComment({ stage, sha, repo, reporter, url }) + agentFooter(me),
    )
    if (reporter) {
      const stale = issue.assignees.filter((a) => a !== reporter)
      if (stale.length) await board.client.unassign(repo, n, stale)
      if (!issue.assignees.includes(reporter)) await board.client.assign(repo, n, [reporter])
    }
    done.push({
      number: n,
      status: landed.name,
      reporter,
      ...(project ? { project: project.name } : {}),
      ...(url ? { url } : {}),
    })
  }
  return {
    result: 'landed',
    stage,
    cards: done,
    ...(landed.fellBack ? { note: `the board has no Landed column; used ${landed.name}` } : {}),
  }
}
