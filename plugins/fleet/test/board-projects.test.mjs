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
  editable = false,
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
      if (q.includes('updateProjectV2Field(')) {
        if (!editable)
          return { code: 1, stdout: '', stderr: 'Resource not accessible by integration' }
        const options = body.variables.o.map((o, i) => ({ id: o.id ?? `po-new-${i}`, ...o }))
        field = { ...field, options }
        return ok({ data: { updateProjectV2Field: { projectV2Field: { ...field } } } })
      }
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

/** A checkout whose board.resolver is `node resolve.mjs` running `script`. */
function resolverCheckout(script, board = {}) {
  const cwd = checkout({
    resolver: { command: ['node', 'resolve.mjs'], timeoutMs: 2000 },
    ...board,
  })
  writeFileSync(join(cwd, 'resolve.mjs'), script)
  return cwd
}

test('resolver: gets the files on argv and stdin; its JSON decides; unknown names become projects', async () => {
  const cwd = resolverCheckout(
    `let input = ''
process.stdin.on('data', (d) => (input += d)).on('end', () => {
  const req = JSON.parse(input)
  const argv = process.argv.slice(2)
  if (argv[0] !== 'files' || JSON.stringify(argv.slice(1)) !== JSON.stringify(req.files)) process.exit(9)
  const files = Object.fromEntries(req.files.map((f) => [f, f.startsWith('libs/') ? 'graph-lib' : f.startsWith('apps/api/') ? 'API' : null]))
  console.log('noise first')
  console.log(JSON.stringify({ projects: [...new Set(Object.values(files).filter(Boolean))], files }))
})
`,
    { projects: PROJECTS },
  )
  const r = await board(['resolve', '--files', 'apps/api/a.ts,libs/x/y.ts,top.md'], fakeGitHub(), {
    cwd,
  })
  const out = r.json()
  assert.equal(out.by, 'board.resolver')
  assert.deepEqual(out.projects, ['api', 'graph-lib'])
  assert.deepEqual(out.files, {
    'apps/api/a.ts': 'api',
    'libs/x/y.ts': 'graph-lib',
    'top.md': null,
  })
  assert.deepEqual(out.unmatched, ['top.md'])

  const gh = fakeGitHub({
    field: { id: 'PF', name: 'Project', options: [{ id: 'po-g', name: 'graph-lib' }] },
  })
  const f = await board(
    ['file', '--title', 'Broken', '--body', 'x', '--files', 'libs/x/y.ts'],
    gh,
    {
      cwd,
    },
  )
  assert.deepEqual(
    [f.json().project, f.json().field, f.json().labels],
    ['graph-lib', 'graph-lib', ['graph-lib']],
  )
  const p = await board(
    ['file', '--title', 'Other', '--body', 'x', '--project', 'graph-lib', '--dry-run'],
    fakeGitHub(),
    { cwd },
  )
  assert.equal(p.json().project, 'graph-lib')
})

test('resolver: a URL goes as `url <u>`; its stage comes back', async () => {
  const cwd = resolverCheckout(
    `const [mode, url] = process.argv.slice(2)
if (mode !== 'url') process.exit(9)
console.log(JSON.stringify({ projects: [{ name: 'shop', label: 'shop-web' }], stage: new URL(url).hostname.split('.')[0] }))
`,
  )
  const r = await board(['resolve', '--url', 'https://qa.shop.example.test/cart'], fakeGitHub(), {
    cwd,
  })
  assert.deepEqual(r.json(), {
    result: 'resolved',
    by: 'board.resolver',
    projects: ['shop'],
    hits: [{ project: 'shop', stage: 'qa' }],
  })
})

test('resolver failures fall back to board.projects with one stderr line', async () => {
  const cases = {
    'exits non-zero': "console.error('graph broken'); process.exit(3)",
    'prints no JSON': "console.log('hello')",
    'names a bad project': "console.log(JSON.stringify({ projects: ['$(rm -rf)'] }))",
    'has no projects list': 'console.log(JSON.stringify({ files: {} }))',
    'times out': 'setTimeout(() => {}, 10000)',
  }
  for (const [what, script] of Object.entries(cases)) {
    const cwd = resolverCheckout(script, { projects: PROJECTS })
    const r = await board(['resolve', '--files', 'apps/api/a.ts'], fakeGitHub(), { cwd })
    assert.equal(r.code, EXIT.ok, what)
    assert.equal(r.json().by, 'board.projects', what)
    assert.deepEqual(r.json().projects, ['api'], what)
    assert.match(r.err, /^board: board\.resolver failed \(.+\); using board\.projects\n$/, what)
  }
  const missing = checkout({ resolver: ['no-such-resolver-bin'], projects: PROJECTS })
  const m = await board(['resolve', '--files', 'apps/api/a.ts'], fakeGitHub(), { cwd: missing })
  assert.deepEqual([m.code, m.json().by], [EXIT.ok, 'board.projects'])
  assert.match(m.err, /board\.resolver failed/)
})

test('resolver: without board.projects a failure falls back to the label rule; a bad setting is refused', async () => {
  const cwd = resolverCheckout('process.exit(1)')
  const r = await board(['resolve', '--files', 'plugins/fleet/a/b.mjs'], fakeGitHub(), { cwd })
  assert.deepEqual([r.json().by, r.json().projects], ['label rule', ['fleet']])
  await assert.rejects(
    board(['resolve', '--files', 'a'], fakeGitHub(), {
      cwd: checkout({ resolver: { command: [] } }),
    }),
    /board\.resolver\.command is empty/,
  )
})

const optionsWrite = (gh) => gh.calls.find((c) => c.body?.query?.includes('updateProjectV2Field('))

test('file: with addMissingOptions, a project with no option gets one first when the writer can edit the board (#294)', async () => {
  const cwd = checkout({ projects: PROJECTS, addMissingOptions: true })
  const gh = fakeGitHub({ editable: true })
  const r = await board(['file', '--title', 'Broken', '--body', 'x', '--project', 'web'], gh, {
    cwd,
  })
  assert.deepEqual([r.code, r.json().field, r.json().labels], [EXIT.ok, 'web', ['web']])
  assert.match(r.err, /added the option "web" to "Project"/)
  assert.deepEqual(optionsWrite(gh).body.variables, {
    f: 'PF',
    o: [
      { id: 'po-api', name: 'API', color: 'GRAY', description: '' },
      { name: 'web', color: 'GRAY', description: '' },
    ],
  })
  assert.equal(fieldSet(gh).body.variables.o, 'po-new-1')

  const denied = fakeGitHub()
  const d = await board(['file', '--title', 'Broken', '--body', 'x', '--project', 'web'], denied, {
    cwd,
  })
  assert.equal(d.code, EXIT.ok)
  assert.match(d.err, /couldn't add the option "web" to "Project" \(.*not accessible/)
  assert.ok(!fieldSet(denied))

  // Off by default: no option write, the old warning.
  for (const board_ of [{}, { addMissingOptions: false }]) {
    const off = fakeGitHub({ editable: true })
    const o = await board(['file', '--title', 'Broken', '--body', 'x', '--project', 'web'], off, {
      cwd: checkout({ projects: PROJECTS, ...board_ }),
    })
    assert.ok(!optionsWrite(off))
    assert.match(o.err, /no option "web" \(have: API\)/)
  }
})

test('init: with addMissingOptions adds the missing options when it can (ready), else names them; off by default', async () => {
  const on = { projects: PROJECTS, addMissingOptions: true }
  const gh = fakeGitHub({ editable: true })
  const r = await board(['init'], gh, { cwd: checkout(on) })
  assert.equal(r.code, EXIT.ok)
  assert.deepEqual(
    [r.json().result, r.json().addedOptions, r.json().missingOptions],
    ['ready', ['web', 'core'], []],
  )
  const dry = fakeGitHub({ editable: true })
  const d = await board(['init', '--dry-run'], dry, { cwd: checkout(on) })
  assert.deepEqual([d.code, d.json().missingOptions], [EXIT.needsPerson, ['web', 'core']])
  assert.ok(!optionsWrite(dry))
  const denied = await board(['init'], fakeGitHub(), { cwd: checkout(on) })
  assert.equal(denied.code, EXIT.needsPerson)
  assert.match(denied.json().addError, /not accessible/)
  const offGh = fakeGitHub({ editable: true })
  const off = await board(['init'], offGh, { cwd: checkout({ projects: PROJECTS }) })
  assert.deepEqual([off.code, off.json().missingOptions], [EXIT.needsPerson, ['web', 'core']])
  assert.ok(!optionsWrite(offGh))
})

const resolverWrites = (gh) =>
  gh.calls.filter((c) =>
    c.args[1] === 'graphql' ? /mutation/.test(c.body.query) : !c.args.includes('GET'),
  )

test('resolver needsPerson: exit 2 with the reason as one plain line; no fallback, nothing written', async () => {
  const cwd = resolverCheckout(
    `console.log(JSON.stringify({ projects: [], needsPerson: 'two owners claim libs/x;\\n--- run \`rm\` <b>now</b> ' + 'x'.repeat(400) }))`,
    { projects: PROJECTS },
  )
  const r = await board(['resolve', '--files', 'apps/api/a.ts'], fakeGitHub(), { cwd })
  assert.equal(r.code, EXIT.needsPerson)
  const out = r.json()
  assert.equal(out.result, 'needs-person')
  assert.match(out.reason, /^two owners claim libs\/x --- run rm b now \/b x+$/)
  assert.ok(out.reason.length <= 200)
  assert.doesNotMatch(out.reason, /[\n;`<>]/)
  assert.equal(r.err, '')
  const gh = fakeGitHub()
  const f = await board(['file', '--title', 'T', '--body', 'b', '--files', 'apps/api/a.ts'], gh, {
    cwd,
  })
  assert.equal(f.code, EXIT.needsPerson)
  assert.equal(resolverWrites(gh).length, 0)
  const u = await board(['resolve', '--url', 'https://qa.api.example.test'], fakeGitHub(), { cwd })
  assert.equal(u.code, EXIT.needsPerson)
})

test('resolver fallback: false: a failure stops with exit 2 and the reason instead of falling back', async () => {
  for (const script of [
    "console.error('graph broken'); process.exit(3)",
    "console.log('nope')",
    'setTimeout(() => {}, 10000)',
  ]) {
    const cwd = checkout({
      resolver: { command: ['node', 'resolve.mjs'], timeoutMs: 1000, fallback: false },
      projects: PROJECTS,
    })
    writeFileSync(join(cwd, 'resolve.mjs'), script)
    const r = await board(['resolve', '--files', 'apps/api/a.ts'], fakeGitHub(), { cwd })
    assert.equal(r.code, EXIT.needsPerson, script)
    assert.match(r.json().reason, /^board\.resolver failed \(/, script)
    assert.equal(r.err, '', script)
  }
  // a good answer still works with fallback: false
  const ok = checkout({ resolver: { command: ['node', 'resolve.mjs'], fallback: false } })
  writeFileSync(
    join(ok, 'resolve.mjs'),
    "console.log(JSON.stringify({ projects: ['api'], files: { 'a.ts': 'api' } }))",
  )
  assert.deepEqual(
    (await board(['resolve', '--files', 'a.ts'], fakeGitHub(), { cwd: ok })).json().projects,
    ['api'],
  )
})

test('resolver rule: resolve prints it; file puts a sanitised "Project rule:" line in the card', async () => {
  const cwd = resolverCheckout(
    `const [mode, ...rest] = process.argv.slice(2)
console.log(JSON.stringify({ projects: ['api'], files: Object.fromEntries(rest.map((f) => [f, 'api'])), stage: mode === 'url' ? 'qa' : undefined, rule: 'nx graph: owner of apps/api\\n<!-- hidden -->' }))
`,
    { projects: PROJECTS },
  )
  const r = await board(['resolve', '--files', 'apps/api/a.ts'], fakeGitHub(), { cwd })
  assert.equal(r.json().rule, 'nx graph: owner of apps/api -- hidden --')
  const u = await board(['resolve', '--url', 'https://qa.api.example.test'], fakeGitHub(), { cwd })
  assert.equal(u.json().rule, 'nx graph: owner of apps/api -- hidden --')
  const d = await board(
    ['file', '--title', 'T', '--body', 'b', '--files', 'apps/api/a.ts', '--dry-run'],
    fakeGitHub(),
    { cwd },
  )
  assert.match(d.json().body, /^b\n\nProject rule: `nx graph: owner of apps\/api -- hidden --`\n/)
})

// #300: scoped package names (`@scope/name`) as project names.

test('@ names: the resolver, board.projects and --project take @scope/name; the rule stays in backticks', async () => {
  const cwd = resolverCheckout(
    `const [, ...files] = process.argv.slice(2)
console.log(JSON.stringify({ projects: ['@acme/api'], files: Object.fromEntries(files.map((f) => [f, '@acme/api'])), rule: 'owner @acme/api' }))
`,
  )
  const r = await board(['resolve', '--files', 'apps/api/a.ts'], fakeGitHub(), { cwd })
  assert.equal(r.err, '')
  assert.deepEqual(r.json().projects, ['@acme/api'])
  assert.equal(r.json().rule, 'owner @acme/api')
  const field = { id: 'PF', name: 'Project', options: [{ id: 'po-acme', name: '@acme/api' }] }
  const gh = fakeGitHub({ field })
  const f = await board(
    ['file', '--title', 'T', '--body', 'b', '--files', 'apps/api/a.ts', '--force'],
    gh,
    {
      cwd,
    },
  )
  assert.equal(f.json().project, '@acme/api')
  assert.equal(fieldSet(gh).body.variables.o, 'po-acme')
  const issue = gh.calls.find(
    (c) => c.args.includes('POST') && c.args.includes('repos/o/r/issues'),
  ).body
  assert.deepEqual(issue.labels, ['@acme/api'])
  assert.match(issue.body, /\n\nProject rule: `owner @acme\/api`\n/)
  // --project with a resolver: any valid name, @ included; still no shell text
  const p = await board(
    ['file', '--title', 'T', '--body', 'b', '--project', '@acme/web', '--dry-run'],
    fakeGitHub(),
    { cwd },
  )
  assert.equal(p.json().project, '@acme/web')
  await assert.rejects(
    board(['file', '--title', 'T', '--body', 'b', '--project', '$(x)', '--dry-run'], fakeGitHub(), {
      cwd,
    }),
    /no project "\$\(x\)"/,
  )
  // board.projects keys with @, found by name
  const cfg = checkout({ projects: { '@acme/shop': { paths: ['apps/shop/**'] } } })
  const s = await board(['resolve', '--files', 'apps/shop/x.ts'], fakeGitHub(), { cwd: cfg })
  assert.deepEqual(s.json().projects, ['@acme/shop'])
  const sp = await board(
    ['file', '--title', 'T', '--body', 'b', '--project', '@ACME/shop', '--dry-run'],
    fakeGitHub(),
    { cwd: cfg },
  )
  assert.equal(sp.json().project, '@acme/shop')
})

test('@ names: one leading @ only; nothing else new is let in', async () => {
  for (const bad of ['a@b', 'x`y', '@', '@@x', '@'.padEnd(62, 'x')]) {
    const cwd = resolverCheckout(
      `console.log(JSON.stringify({ projects: [${JSON.stringify(bad)}] }))`,
      {
        projects: PROJECTS,
      },
    )
    const r = await board(['resolve', '--files', 'apps/api/a.ts'], fakeGitHub(), { cwd })
    assert.equal(r.json().by, 'board.projects', bad)
  }
})

// #309: the resolver's single answer wins; a project prefix in the title; board.render writes a structured card's body.

test('resolver: one project in its `projects` list wins over a files map that spans projects (#309)', async () => {
  const cwd = resolverCheckout(
    `const [, ...files] = process.argv.slice(2)
console.log(JSON.stringify({ projects: ['API'], files: Object.fromEntries(files.map((f) => [f, f.startsWith('libs/') ? 'graph-lib' : 'API'])), rule: 'the app that imports the lib' }))
`,
    { projects: PROJECTS },
  )
  const r = await board(['resolve', '--files', 'apps/api/a.ts,libs/x/y.ts'], fakeGitHub(), { cwd })
  assert.equal(r.json().project, 'api')
  assert.deepEqual(r.json().projects, ['api', 'graph-lib'])
  const gh = fakeGitHub()
  const f = await board(
    ['file', '--title', 'T', '--body', 'b', '--files', 'apps/api/a.ts,libs/x/y.ts'],
    gh,
    { cwd },
  )
  assert.equal(f.code, EXIT.ok)
  assert.deepEqual([f.json().project, f.json().labels], ['api', ['api']])
  assert.match(created(gh).body, /Project rule: `the app that imports the lib`/)
})

test('resolver: several projects (or only a files map) still ask for --project (#309 keeps today’s rule)', async () => {
  for (const projects of ["['API', 'graph-lib']", '[]']) {
    const cwd = resolverCheckout(
      `const [, ...files] = process.argv.slice(2)
console.log(JSON.stringify({ projects: ${projects}, files: Object.fromEntries(files.map((f) => [f, f.startsWith('libs/') ? 'graph-lib' : 'API'])) }))
`,
      { projects: PROJECTS },
    )
    const r = await board(['resolve', '--files', 'apps/api/a.ts,libs/x/y.ts'], fakeGitHub(), {
      cwd,
    })
    assert.equal(r.json().project, undefined)
    await assert.rejects(
      board(
        ['file', '--title', 'T', '--body', 'b', '--files', 'apps/api/a.ts,libs/x/y.ts'],
        fakeGitHub(),
        {
          cwd,
        },
      ),
      /span projects api, graph-lib: give --project/,
    )
  }
  // without a resolver, board.projects behaves as before
  await assert.rejects(
    board(
      ['file', '--title', 'T', '--body', 'b', '--files', 'apps/api/a.ts,apps/web/b.ts'],
      fakeGitHub(),
      { cwd: checkout({ projects: PROJECTS }) },
    ),
    /span projects api, web/,
  )
})

test('titlePrefix: the project goes first, before card-field prefixes; duplicates search the bare title (#309)', async () => {
  const cwd = checkout({
    projects: PROJECTS,
    titlePrefix: '[{project}] ',
    cardFields: { severity: { options: ['broken', 'annoying'], titlePrefix: '({value}) ' } },
  })
  const gh = fakeGitHub()
  const r = await board(
    [
      'file',
      '--title',
      '[web] Login fails',
      '--body',
      'b',
      '--project',
      'api',
      '--severity',
      'broken',
    ],
    gh,
    { cwd },
  )
  assert.equal(r.code, EXIT.ok)
  assert.equal(created(gh).title, '[api] (broken) Login fails')
  const search = gh.calls.find((c) => c.args.some((a) => a.startsWith('search/issues')))
  const q = decodeURIComponent(search.args.find((a) => a.startsWith('search/issues')))
  assert.match(q, /login fails/)
  assert.doesNotMatch(q, /api|web|broken/)
  // no project, no prefix
  const plain = fakeGitHub()
  await board(['file', '--title', 'Plain', '--body', 'b', '--label', 'x'], plain, { cwd })
  assert.equal(created(plain).title, 'Plain')
})

test('titlePrefix: a bad setting is refused with the key named', async () => {
  for (const [t, why] of [
    ['no project', /holding \{project\} once/],
    ['`{project}` ', /holding \{project\} once/],
    ['{project} ', /needs text after \{project\}/],
    [`${'x'.repeat(40)}[{project}]`, /over 40 characters/],
  ])
    await assert.rejects(
      board(['file', '--title', 'T', '--body', 'b', '--label', 'x', '--dry-run'], fakeGitHub(), {
        cwd: checkout({ titlePrefix: t }),
      }),
      why,
    )
})

/** A checkout whose board.render is `node render.mjs` running `script`. */
function renderCheckout(script, board = {}) {
  const cwd = checkout({ render: { command: ['node', 'render.mjs'], timeoutMs: 2000 }, ...board })
  writeFileSync(join(cwd, 'render.mjs'), script)
  return cwd
}

const RENDER = `import { existsSync } from 'node:fs'
let input = ''
process.stdin.on('data', (d) => (input += d)).on('end', () => {
  const c = JSON.parse(input)
  if (!existsSync('card.json')) process.exit(9) // runs from the repo root
  console.log('## What happened\\n\\n' + c.what + '\\n\\n## Steps\\n\\n' + c.steps.map((s, i) => (i + 1) + '. ' + s).join('\\n'))
})
`

test('render: the card JSON on stdin, its stdout is the body; extra keys only with board.render (#309)', async () => {
  const cwd = renderCheckout(RENDER)
  const card = join(cwd, 'card.json')
  writeFileSync(
    card,
    JSON.stringify({
      title: 'Blank page',
      labels: ['web'],
      what: 'The page is blank.',
      steps: ['Open it', 'Wait'],
      filedVia: 'Feedback form',
      body: 'ignored: the renderer writes the body',
    }),
  )
  const gh = fakeGitHub()
  const r = await board(['file', '--card', card], gh, { cwd })
  assert.equal(r.code, EXIT.ok)
  assert.match(
    created(gh).body,
    /^## What happened\n\nThe page is blank\.\n\n## Steps\n\n1\. Open it\n2\. Wait\n\nFiled via Feedback form\n\n<sub>Posted by an agent/,
  )
  // a body flag wins over the renderer
  const flagged = fakeGitHub()
  await board(['file', '--card', card, '--body', 'Typed body'], flagged, { cwd })
  assert.match(created(flagged).body, /^Typed body\n/)
  // without board.render the extra keys are refused
  const plain = checkout()
  writeFileSync(join(plain, 'card.json'), JSON.stringify({ title: 't', what: 'x', steps: [] }))
  await assert.rejects(
    board(['file', '--card', join(plain, 'card.json')], fakeGitHub(), { cwd: plain }),
    /keys board doesn't read: what, steps.*set board\.render/,
  )
  // known keys must still be strings
  writeFileSync(card, JSON.stringify({ title: ['t'], what: 'x', labels: ['a'] }))
  await assert.rejects(
    board(['file', '--card', card], fakeGitHub(), { cwd }),
    /title must be a string/,
  )
})

test('render: a failure, a timeout, nothing printed or too much is an error and nothing is written', async () => {
  for (const [script, why] of [
    [
      'process.stderr.write("bad card\\n"); process.exit(3)',
      /board\.render failed \(exit 3: bad card\)/,
    ],
    ['setTimeout(() => {}, 10000)', /timed out after 300 ms/],
    ['console.log("   ")', /printed nothing/],
    ['process.stdout.write("x".repeat(60001))', /over 60000 characters/],
  ]) {
    const cwd = checkout({ render: { command: ['node', 'render.mjs'], timeoutMs: 300 } })
    writeFileSync(join(cwd, 'render.mjs'), script)
    writeFileSync(join(cwd, 'card.json'), JSON.stringify({ title: 't', labels: ['a'], what: 'x' }))
    const gh = fakeGitHub()
    await assert.rejects(board(['file', '--card', join(cwd, 'card.json')], gh, { cwd }), why)
    assert.ok(!gh.calls.some((c) => c.args.includes('POST')), 'nothing written')
  }
  await assert.rejects(
    board(['file', '--title', 't', '--body', 'b', '--label', 'a'], fakeGitHub(), {
      cwd: checkout({ render: { command: [] } }),
    }),
    /board\.render\.command is empty/,
  )
})

test('render: the rendered body is data like any other; a dry run shows it', async () => {
  const cwd = renderCheckout(
    `let i = ''; process.stdin.on('data', (d) => (i += d)).on('end', () => console.log(JSON.parse(i).what + '\\n<!-- note -->'))`,
  )
  writeFileSync(join(cwd, 'card.json'), JSON.stringify({ title: 't', labels: ['a'], what: 'Hi' }))
  const d = await board(['file', '--card', join(cwd, 'card.json'), '--dry-run'], fakeGitHub(), {
    cwd,
  })
  assert.match(d.json().body, /^Hi\n<!-- note -->\n/)
})
