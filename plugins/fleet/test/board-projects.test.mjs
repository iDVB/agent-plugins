import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { EXIT, main } from '../skills/board/board.mjs'
import {
  globRegExp,
  issueForm,
  projectSettings,
  resolveFiles,
  resolveUrl,
  reviewUrlFor,
} from '../skills/board/lib/projects.mjs'

const PROJECTS = {
  api: {
    paths: ['apps/api/**'],
    label: 'api',
    option: 'API',
    reviewUrl: 'https://{stage}.api.example.test',
  },
  web: { paths: ['apps/web/', 'packages/ui/**'], reviewUrl: 'https://example.test/{stage}/web' },
  core: { paths: ['apps/api/core/**'] },
}

function checkout(board = {}, { packages = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'board-projects-'))
  writeFileSync(
    join(dir, 'fleet.config.json'),
    JSON.stringify({ repo: 'o/r', board: { owner: 'o', number: 1, ...board } }),
  )
  for (const [rel, name] of Object.entries(packages)) {
    mkdirSync(join(dir, rel), { recursive: true })
    writeFileSync(join(dir, rel, 'package.json'), JSON.stringify({ name }))
  }
  return dir
}

/** A fake gh: the board, its Project field (or none), every call logged. agent-gh is never set up. */
function fakeGitHub({
  field = { id: 'PF', name: 'Project', options: [{ id: 'po-api', name: 'API' }] },
  boards = [],
  extraFields = {},
} = {}) {
  const calls = []
  const ok = (data) => ({ code: 0, stdout: JSON.stringify(data), stderr: '' })
  const run = (bin, args, input) => {
    const body = input ? JSON.parse(input) : undefined
    calls.push({ bin, args, body })
    if (bin === 'agent-gh') return { code: 3, stdout: '', stderr: 'not set up' }
    if (args[1] === 'graphql') {
      const q = body.query
      if (q.includes('projectsV2(first'))
        return ok({
          data: { repositoryOwner: { __typename: 'User', projectsV2: { nodes: boards } } },
        })
      if (q.includes('repositoryOwner'))
        return ok({
          data: {
            repositoryOwner: {
              __typename: 'User',
              projectV2: {
                id: 'P',
                title: 'Board',
                url: 'https://github.com/users/o/projects/1',
                field: { id: 'F', options: [{ id: 'o-todo', name: 'Todo' }] },
              },
            },
          },
        })
      if (q.includes('field(name:$f)') && extraFields[body.variables.f])
        return ok({ data: { node: { field: extraFields[body.variables.f] } } })
      if (q.includes('field(name:$f)'))
        return ok({
          data: {
            node: { field: field ? { __typename: 'ProjectV2SingleSelectField', ...field } : null },
          },
        })
      if (q.includes('addProjectV2ItemById'))
        return ok({ data: { addProjectV2ItemById: { item: { id: 'item-new' } } } })
      if (q.includes('updateProjectV2ItemFieldValue'))
        return ok({ data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: 'x' } } } })
      throw new Error(`unexpected graphql ${q.slice(0, 60)}`)
    }
    const method = args[args.indexOf('-X') + 1]
    const path = args[args.indexOf('-X') + 4]
    if (path === 'user') return ok({ login: 'me' })
    if (path.startsWith('search/issues')) return ok({ items: [] })
    if (/collaborators\/me\/permission/.test(path)) return ok({ permission: 'admin' })
    if (method === 'POST' && path === 'repos/o/r/issues')
      return ok({ number: 200, html_url: 'https://github.com/o/r/issues/200', node_id: 'I200' })
    if (['POST', 'PATCH', 'DELETE'].includes(method)) return ok({})
    throw new Error(`unexpected ${method} ${path}`)
  }
  return { run, calls }
}

async function board(argv, gh, { cwd, git } = {}) {
  let out = ''
  let err = ''
  const code = await main(argv, {
    cwd,
    env: {},
    run: gh.run,
    git,
    out: (s) => (out += s),
    err: (s) => (err += s),
    stdin: () => '',
  })
  return { code, out, err, json: () => JSON.parse(out) }
}

const fieldSet = (gh) =>
  gh.calls.find(
    (c) => c.body?.query?.includes('updateProjectV2ItemFieldValue') && c.body.variables.f === 'PF',
  )

test('globRegExp: ** spans folders, * stays in one, a trailing / means everything under it', () => {
  assert.ok(globRegExp('apps/api/**').test('apps/api/src/x.ts'))
  assert.ok(globRegExp('apps/*/package.json').test('apps/web/package.json'))
  assert.ok(!globRegExp('apps/*/package.json').test('apps/web/sub/package.json'))
  assert.ok(globRegExp('apps/web/').test('apps/web/a/b.ts'))
  assert.ok(globRegExp('**/*.md').test('README.md'))
})

test('resolveFiles: the most specific glob wins; unmatched files are listed', () => {
  const ps = projectSettings({ projects: PROJECTS })
  const r = resolveFiles(ps, '/repo', [
    'apps/api/core/a.ts',
    'apps/api/b.ts',
    'docs/x.md',
    '/repo/packages/ui/c.tsx',
  ])
  assert.deepEqual(r.files, {
    'apps/api/core/a.ts': 'core',
    'apps/api/b.ts': 'api',
    'docs/x.md': null,
    'packages/ui/c.tsx': 'web',
  })
  assert.deepEqual(r.projects, ['core', 'api', 'web'])
  assert.deepEqual(r.unmatched, ['docs/x.md'])
})

test('resolveUrl and reviewUrlFor: {stage} round-trips; only https and a plain stage come out', () => {
  const ps = projectSettings({ projects: PROJECTS })
  assert.deepEqual(resolveUrl(ps, 'https://dev.api.example.test/login'), [
    { project: 'api', stage: 'dev' },
  ])
  assert.deepEqual(resolveUrl(ps, 'https://example.test/pr-12/web'), [
    { project: 'web', stage: 'pr-12' },
  ])
  assert.deepEqual(resolveUrl(ps, 'https://evil.test/dev.api.example.test'), [])
  assert.equal(reviewUrlFor(ps.projects[0], 'dev'), 'https://dev.api.example.test')
  assert.throws(() => reviewUrlFor(ps.projects[0], 'x/../y'), /can't go in a URL/)
  assert.equal(reviewUrlFor(ps.projects[2], 'dev'), null)
})

test('resolve --files without board.projects uses the label rule (today’s behaviour)', async () => {
  const cwd = checkout({}, { packages: { 'apps/api': '@scope/api-server' } })
  const r = await board(
    ['resolve', '--files', 'apps/api/x.ts,plugins/fleet/a/b.mjs,top.md'],
    fakeGitHub(),
    { cwd },
  )
  assert.deepEqual(r.json().projects, ['api-server', 'fleet', 'repo'])
})

test('resolve --changed reads the branch diff, the working tree and untracked files', async () => {
  const seen = []
  const git = (_bin, args) => {
    seen.push(args.join(' '))
    const out = {
      diff: args.includes('HEAD') && args.length === 3 ? 'apps/web/x.ts\n' : 'apps/api/a.ts\n',
      'ls-files': 'new.md\n',
    }
    return { status: 0, stdout: args[0] === 'ls-files' ? out['ls-files'] : out.diff, stderr: '' }
  }
  const r = await board(['resolve', '--changed', '--base', 'trunk'], fakeGitHub(), {
    cwd: checkout({ projects: PROJECTS }),
    git,
  })
  assert.ok(seen.includes('diff --name-only trunk...HEAD'))
  assert.deepEqual(r.json().projects, ['api', 'web'])
  assert.deepEqual(r.json().unmatched, ['new.md'])
})

test('resolve --url names the project and stage; no match exits 1', async () => {
  const cwd = checkout({ projects: PROJECTS })
  const r = await board(['resolve', '--url', 'https://qa.api.example.test'], fakeGitHub(), { cwd })
  assert.deepEqual(r.json().hits, [{ project: 'api', stage: 'qa' }])
  assert.equal(
    (await board(['resolve', '--url', 'https://nope.test'], fakeGitHub(), { cwd })).code,
    EXIT.error,
  )
})

test('file --project sets the Project field and adds the project label', async () => {
  const gh = fakeGitHub()
  const r = await board(['file', '--title', 'Login fails', '--body', 'x', '--project', 'api'], gh, {
    cwd: checkout({ projects: PROJECTS }),
  })
  const out = r.json()
  assert.deepEqual([out.project, out.field, out.labels], ['api', 'API', ['api']])
  assert.deepEqual(fieldSet(gh).body.variables, { p: 'P', i: 'item-new', f: 'PF', o: 'po-api' })
})

test('file --files in one project picks it; across projects it asks for --project', async () => {
  const cwd = checkout({ projects: PROJECTS })
  const gh = fakeGitHub()
  const r = await board(
    ['file', '--title', 'Broken', '--body', 'x', '--files', 'apps/api/a.ts'],
    gh,
    { cwd },
  )
  assert.equal(r.json().project, 'api')
  await assert.rejects(
    board(
      ['file', '--title', 'Broken', '--body', 'x', '--files', 'apps/api/a.ts,apps/web/b.ts'],
      fakeGitHub(),
      { cwd },
    ),
    /span projects api, web: give --project/,
  )
})

test('file: a board without the field or option still files, with a warning to run board init', async () => {
  const cwd = checkout({ projects: PROJECTS })
  const none = fakeGitHub({ field: null })
  const r = await board(['file', '--title', 'Broken', '--body', 'x', '--project', 'web'], none, {
    cwd,
  })
  assert.equal(r.code, EXIT.ok)
  assert.match(r.err, /no single-select "Project" field; run `board init`/)
  const noOption = await board(
    ['file', '--title', 'Broken', '--body', 'x', '--project', 'web'],
    fakeGitHub(),
    { cwd },
  )
  assert.match(noOption.err, /no option "web" \(have: API\)/)
})

test('file --project without board.projects is an error', async () => {
  await assert.rejects(
    board(['file', '--title', 'x', '--body', 'y', '--project', 'api'], fakeGitHub(), {
      cwd: checkout(),
    }),
    /needs board.projects/,
  )
})

test('init: creates the labels and names the field options a person must add (exit 2)', async () => {
  const gh = fakeGitHub()
  const r = await board(['init'], gh, { cwd: checkout({ projects: PROJECTS }) })
  assert.equal(r.code, EXIT.needsPerson)
  const out = r.json()
  assert.deepEqual(out.missingOptions, ['web', 'core'])
  assert.match(out.fix, /adds the options web, core to the "Project" field/)
  assert.deepEqual(
    out.labels.map((l) => l.label),
    ['api', 'web', 'core'],
  )
  const ready = await board(
    ['init'],
    fakeGitHub({
      field: {
        id: 'PF',
        name: 'Project',
        options: ['API', 'web', 'core'].map((name) => ({ id: name, name })),
      },
    }),
    {
      cwd: checkout({ projects: PROJECTS }),
    },
  )
  assert.equal(ready.code, EXIT.ok)
  const dry = fakeGitHub()
  await board(['init', '--dry-run'], dry, { cwd: checkout({ projects: PROJECTS }) })
  assert.ok(!dry.calls.some((c) => c.args.includes('POST')))
})

test('form prints an issue form with the Project dropdown', async () => {
  const r = await board(['form', '--label', 'feedback'], fakeGitHub(), {
    cwd: checkout({ projects: PROJECTS }),
  })
  assert.match(r.out, /labels: \["feedback"\]/)
  assert.match(r.out, /label: "Project"\n {6}options:\n {8}- "API"\n {8}- "web"\n {8}- "core"/)
  assert.doesNotMatch(issueForm(projectSettings({})), /dropdown/)
})

test('access: you, your access, the App status and who writes the board', async () => {
  const r = await board(['access'], fakeGitHub(), { cwd: checkout() })
  const out = r.json()
  assert.deepEqual(
    [out.you, out.yourAccess, out.agentApp.status, out.issueWritesBy, out.board.writtenBy],
    ['me', 'admin', 'not set up', 'you', 'you'],
  )
})

test('boards: the owner’s boards, titles flattened, the configured one marked', async () => {
  const gh = fakeGitHub({
    boards: [
      { number: 1, title: 'Main\nboard', url: 'u1', closed: false },
      { number: 2, title: 'Old', url: 'u2', closed: true },
    ],
  })
  const out = (await board(['boards'], gh, { cwd: checkout() })).json()
  assert.deepEqual(
    out.boards.map((b) => [b.number, b.title, b.current]),
    [
      [1, 'Main board', true],
      [2, 'Old', false],
    ],
  )
})

// #210: richer board file input.

const CARD_FIELDS = {
  severity: { field: 'Severity', options: ['low', 'high'], labelPrefix: 'severity:' },
  kind: { options: ['bug', 'idea'], labelPrefix: 'kind:' },
}
const SEVERITY = {
  id: 'SF',
  name: 'Severity',
  options: [
    { id: 'sev-low', name: 'low' },
    { id: 'sev-high', name: 'High' },
  ],
}
const created = (gh) =>
  gh.calls.find((c) => c.args.includes('POST') && c.args.includes('repos/o/r/issues')).body

test('file --severity/--kind: checked against options, labelled, the Severity field set', async () => {
  const gh = fakeGitHub({ extraFields: { Severity: SEVERITY } })
  const r = await board(
    [
      'file',
      '--title',
      'Crash',
      '--body',
      'x',
      '--label',
      'app',
      '--severity',
      'HIGH',
      '--kind',
      'bug',
    ],
    gh,
    { cwd: checkout({ cardFields: CARD_FIELDS }) },
  )
  const out = r.json()
  assert.deepEqual([out.severity, out.kind], ['high', 'bug'])
  assert.deepEqual(created(gh).labels, ['app', 'severity:high', 'kind:bug'])
  const set = gh.calls.find(
    (c) => c.body?.query?.includes('updateProjectV2ItemFieldValue') && c.body.variables.f === 'SF',
  )
  assert.equal(set.body.variables.o, 'sev-high')
  await assert.rejects(
    board(
      ['file', '--title', 'x', '--body', 'y', '--label', 'a', '--severity', 'meh'],
      fakeGitHub(),
      {
        cwd: checkout({ cardFields: CARD_FIELDS }),
      },
    ),
    /"meh" is not one of low, high/,
  )
  await assert.rejects(
    board(['file', '--title', 'x', '--body', 'y', '--label', 'a', '--kind', 'bug'], fakeGitHub(), {
      cwd: checkout(),
    }),
    /--kind needs board.cardFields.kind/,
  )
})

test('file --card: the whole card from JSON, flags win; unknown keys and non-strings are refused', async () => {
  const dir = checkout({ cardFields: CARD_FIELDS })
  const card = join(dir, 'card.json')
  writeFileSync(
    card,
    JSON.stringify({
      title: 'From the form',
      body: 'It broke.',
      labels: ['feedback'],
      severity: 'low',
      filedVia: 'Feedback form',
      filedFor: 'someone',
    }),
  )
  const gh = fakeGitHub()
  await board(['file', '--card', card, '--title', 'Flag title'], gh, { cwd: dir })
  const issue = created(gh)
  assert.equal(issue.title, 'Flag title')
  assert.deepEqual(issue.labels, ['feedback', 'severity:low'])
  assert.match(
    issue.body,
    /^It broke\.\n\nFiled via Feedback form for @someone\n\n<sub>Posted by an agent/,
  )
  writeFileSync(card, JSON.stringify({ title: 't', body: 'b', screenshot: '/etc/passwd' }))
  await assert.rejects(
    board(['file', '--card', card], fakeGitHub(), { cwd: dir }),
    /keys board doesn't read: screenshot/,
  )
  writeFileSync(card, JSON.stringify({ title: ['t'], body: 'b' }))
  await assert.rejects(
    board(['file', '--card', card], fakeGitHub(), { cwd: dir }),
    /title must be a string/,
  )
})

test('file --filed-for checks the login; --filed-via a plain name', async () => {
  const cwd = checkout()
  for (const [flag, value, re] of [
    ['--filed-for', 'not a login', /not a GitHub login/],
    ['--filed-via', 'x <img>', /short plain name/],
  ])
    await assert.rejects(
      board(['file', '--title', 't', '--body', 'b', '--label', 'a', flag, value], fakeGitHub(), {
        cwd,
      }),
      re,
    )
})

test('board.rules: the card body points to it, board rules prints it, the form links it', async () => {
  const cwd = checkout({ rules: 'docs/card-rules.md', cardFields: CARD_FIELDS })
  mkdirSync(join(cwd, 'docs'))
  writeFileSync(join(cwd, 'docs/card-rules.md'), '# Card rules\nOne problem per card.\n')
  const gh = fakeGitHub()
  await board(['file', '--title', 't', '--body', 'b', '--label', 'a'], gh, { cwd })
  assert.match(created(gh).body, /Card rules: `docs\/card-rules.md`/)
  assert.match((await board(['rules'], fakeGitHub(), { cwd })).out, /One problem per card/)
  const form = (await board(['form'], fakeGitHub(), { cwd })).out
  assert.match(form, /read the card rules: `docs\/card-rules.md`/)
  assert.match(form, /id: severity\n {4}attributes:\n {6}label: "Severity"/)
  await assert.rejects(board(['rules'], fakeGitHub(), { cwd: checkout() }), /no board.rules/)
})

test('banked: a status of its own, falling back to Todo on a board without one', async () => {
  const gh = fakeGitHub()
  const r = await board(
    ['file', '--title', 't', '--body', 'b', '--label', 'a', '--status', 'banked'],
    gh,
    {
      cwd: checkout(),
    },
  )
  assert.equal(r.json().status, 'Todo')
})

test('file --screenshot: the repo uploader gets the image, its URL is embedded; unset or bad output fails first', async () => {
  const cwd = checkout({ screenshots: { command: ['node', 'upload.mjs'] } })
  writeFileSync(
    join(cwd, 'upload.mjs'),
    "const f = process.argv[2]; console.log('uploading ' + f); console.log('https://img.example.test/' + f.split('/').pop())\n",
  )
  const img = join(cwd, 'shot-one.png')
  writeFileSync(img, 'png')
  const gh = fakeGitHub()
  const r = await board(
    ['file', '--title', 't', '--body', 'b', '--label', 'a', '--screenshot', img],
    gh,
    { cwd },
  )
  assert.equal(r.json().screenshot, 'https://img.example.test/shot-one.png')
  assert.match(
    created(gh).body,
    /^b\n\n!\[screenshot\]\(https:\/\/img\.example\.test\/shot-one\.png\)/,
  )
  const unset = fakeGitHub()
  await assert.rejects(
    board(['file', '--title', 't', '--body', 'b', '--label', 'a', '--screenshot', img], unset, {
      cwd: checkout(),
    }),
    /--screenshot is not configured: set board.screenshots.command/,
  )
  assert.ok(!unset.calls.some((c) => c.args.includes('POST')))
  writeFileSync(join(cwd, 'upload.mjs'), "console.log('javascript:alert(1)')\n")
  await assert.rejects(
    board(
      ['file', '--title', 't', '--body', 'b', '--label', 'a', '--screenshot', img],
      fakeGitHub(),
      { cwd },
    ),
    /did not print an https URL/,
  )
  writeFileSync(join(cwd, 'notes.txt'), 'x')
  await assert.rejects(
    board(
      [
        'file',
        '--title',
        't',
        '--body',
        'b',
        '--label',
        'a',
        '--screenshot',
        join(cwd, 'notes.txt'),
      ],
      fakeGitHub(),
      { cwd },
    ),
    /--screenshot must be/,
  )
})
