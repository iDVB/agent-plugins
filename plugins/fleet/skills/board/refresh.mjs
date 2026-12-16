#!/usr/bin/env node
// The pane's refresher (see references/watch.md): rebuilds the state file's card list from GitHub, no model involved.
//   node refresh.mjs <state.json> [--every 60]   poll the project board, rewrite `groups` when they change
//   node refresh.mjs <state.json> --once         one refresh, then exit
// status-pane.mjs starts it as a child. Cards: open items on the board in this repo under the state's `labels` (all
// when none), plus any card with a note. Notes (`board need`) put a card in NEED YOUR VERDICT; the rest are OPEN
// TICKETS, ordered by status. A title shows only when its author is trusted; it never reaches the model's context.
import fs from 'node:fs'

import { isMain } from '../../scripts/lib/is-main.mjs'

import { boardSettings, findConfig, keyOf } from './lib/config.mjs'
import { matches } from './lib/filters.mjs'
import { createClient, ghTransport } from './lib/github.mjs'
import { RateLimited, shared } from './lib/shared-poll.mjs'
import { patchState, readState } from './lib/state.mjs'
import { createTrust, isTrustedRole, oneLine } from './lib/trust.mjs'

import { configRepo } from './repo.mjs'

/** Status keys in the order OPEN TICKETS shows them; anything else comes after. */
export const STATUS_ORDER = ['fixRequested', 'landed', 'building', 'todo']

export const NEED_GROUP = { title: 'NEED YOUR VERDICT', color: '1;33', empty: 'Nothing right now.' }
// `byStatus`: the pane draws a sub-header each time a card's `status` changes inside this group.
export const OPEN_GROUP = {
  title: 'OPEN TICKETS',
  color: '1;34',
  empty: 'Nothing open.',
  byStatus: true,
}

/**
 * The groups for the pane, from the board's items (`listItems`) and the model's `notes` ({ n: { need, rec, where,
 * steps, title, at } }). opts: { repo, labels, roles: { login: role }, statusKey(name), ghReplies: { n: { login, at } } }.
 * Pure and deterministic, so an unchanged board gives byte-identical groups (the pane's "sent ✓" depends on it).
 */
export function buildGroups(
  items,
  {
    repo,
    labels = [],
    notes = {},
    roles = {},
    statusKey = () => null,
    ghReplies = {},
    unverifiedLabels = [],
    filters = {},
  },
) {
  const unverified = new Set(unverifiedLabels)
  const want = new Set(labels)
  const mine = items.filter((i) => !repo || i.repo?.toLowerCase() === repo.toLowerCase())
  const byN = new Map(mine.map((i) => [i.number, i]))
  const shown = mine.filter(
    (i) =>
      i.open &&
      (((!want.size || i.labels.some((l) => want.has(l))) && matches(i, filters)) ||
        notes[i.number]),
  )
  // A note on a card that isn't on the board (a PR, another repo's issue) still shows; one on a closed card doesn't.
  const offBoard = Object.keys(notes)
    .map(Number)
    .filter((n) => !byN.has(n))
  const rank = (k) => (STATUS_ORDER.includes(k) ? STATUS_ORDER.indexOf(k) : STATUS_ORDER.length)
  const entries = []
  for (const i of shown) {
    const k = statusKey(i.statusName)
    const unverifiedLabel = i.labels.find((l) => unverified.has(l))
    const title = unverifiedLabel
      ? `(title hidden: ${unverifiedLabel}, filed for someone unverified)`
      : isTrustedRole(roles[i.author])
        ? oneLine(i.title)
        : `(title hidden: @${i.author ?? 'unknown'} has ${roles[i.author] ?? 'no'} access)`
    const label = i.labels.find((l) => want.has(l)) ?? null
    const who = i.assignees?.length ? ` · ${i.assignees.map((a) => `@${a}`).join(' ')}` : ''
    entries.push({
      rank: rank(k),
      card: {
        n: i.number,
        ...(i.kind === 'PullRequest' ? { url: i.url } : {}),
        title,
        ...(i.statusName ? { status: i.statusName } : {}),
        board: `${i.statusName}${label ? ` · ${label}` : ''}${who}`,
      },
    })
  }
  for (const n of offBoard)
    entries.push({ rank: STATUS_ORDER.length + 1, card: { n, title: notes[n].title ?? '' } })

  const need = []
  const open = []
  // Same rank, different status (two unknown ones): by status name, so each status stays one block.
  const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
  entries.sort(
    (a, b) =>
      a.rank - b.rank || byName(a.card.status ?? '', b.card.status ?? '') || a.card.n - b.card.n,
  )
  for (const { card } of entries) {
    const note = notes[card.n] ?? {}
    if (note.title && !card.title) card.title = note.title
    if (note.where) card.where = note.where
    if (note.need) card.need = note.need
    if (note.rec) card.rec = note.rec
    if (note.steps?.length) card.steps = note.steps
    const r = ghReplies[card.n]
    if (r && (!note.at || r.at > note.at)) card.replied = `@${r.login} commented on GitHub`
    ;(note.need ? need : open).push(card)
  }
  return [
    { ...NEED_GROUP, cards: need },
    { ...OPEN_GROUP, cards: open },
  ]
}

/**
 * One refresh: list the board, resolve the authors' trust, write `groups` (and `updated`) only when they changed.
 * deps: { client, project, trust, repo, now() }. Returns { changed, groups }.
 */
export async function refreshOnce(
  file,
  {
    client,
    project,
    trust,
    repo,
    statusOverrides = {},
    unverifiedLabels = [],
    now = () => new Date(),
  },
) {
  const items = await client.listItems(project)
  const roles = {}
  for (const login of new Set(items.map((i) => i.author).filter(Boolean)))
    roles[login] = await trust.role(login)
  let changed = false
  let groups = null
  // Built from a fresh read inside the patch, so a note written meanwhile is not lost.
  patchState(file, (cur) => {
    groups = buildGroups(items, {
      repo,
      labels: cur.labels ?? [],
      filters: cur.filters ?? {},
      notes: cur.notes ?? {},
      roles,
      statusKey: (name) => keyOf(project.status.options, name, statusOverrides),
      ghReplies: cur.ghReplies ?? {},
      unverifiedLabels,
    })
    if (cur.repo && JSON.stringify(groups) === JSON.stringify(cur.groups)) return null
    changed = true
    return {
      repo: cur.repo ?? repo,
      groups,
      updated: now().toISOString().slice(0, 16).replace('T', ' ') + ' UTC',
    }
  })
  return { changed, groups }
}

export function parseRefreshArgs(args) {
  const everyAt = args.indexOf('--every')
  return {
    once: args.includes('--once'),
    every: everyAt >= 0 ? Number(args[everyAt + 1]) : 60,
    file: args.find((a, i) => !a.startsWith('--') && (everyAt < 0 || i !== everyAt + 1)),
  }
}

async function main(args) {
  const { once, every, file } = parseRefreshArgs(args)
  if (!file || !(every > 0)) {
    console.error('usage: refresh.mjs <state.json> [--every <seconds>] [--once]')
    process.exit(2)
  }
  const { config } = findConfig()
  const settings = boardSettings(config)
  if (!settings.owner || !settings.number) {
    console.error('refresh: fleet.config.json has no board.owner / board.number')
    process.exit(2)
  }
  const t = ghTransport()
  const raw = createClient({ read: t })
  // One poller per machine (#462): every pane on this board reads the same snapshot.
  const client = {
    project: (o, n) => raw.project(o, n),
    listItems: async (p) =>
      (
        await shared(`project-${settings.owner}-${settings.number}`, {
          ttlMs: every * 900,
          fetch: () => raw.listItems(p),
        })
      ).value,
  }
  let project = null
  let repo = null
  let trust = null
  for (;;) {
    try {
      repo ??= readState(file).repo ?? settings.repo ?? configRepo()
      project ??= await client.project(settings.owner, settings.number)
      trust ??= createTrust(t, { repo, reporters: settings.reporters, appName: settings.appName })
      await refreshOnce(file, {
        client,
        project,
        trust,
        repo,
        statusOverrides: settings.status,
        unverifiedLabels: settings.unverifiedLabels,
      })
      if (!once) console.error('ok')
    } catch (e) {
      console.error(`refresh failed: ${String(e.message).split('\n')[0]}`)
      if (once) process.exit(1)
      // A rate limit pauses every poller on the machine; wait it out instead of hammering GitHub.
      if (e instanceof RateLimited) {
        await new Promise((r) => setTimeout(r, Math.max(e.until - Date.now(), every * 1000)))
        continue
      }
    }
    if (once) process.exit(0)
    await new Promise((r) => setTimeout(r, every * 1000))
  }
}

if (isMain(import.meta.url)) await main(process.argv.slice(2))
