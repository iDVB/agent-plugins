// The board core as a package (#297): the "." entry is Worker-safe (no Node built-ins, no bare dependencies, no
// `process`, nothing outside the package's `files`), and fileCard + land work through a fetch transport alone.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { dirname, join, relative, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const CORE = resolve(dirname(fileURLToPath(import.meta.url)), '../skills/board/core')
const pkg = JSON.parse(readFileSync(join(CORE, 'package.json'), 'utf8'))

const SPECIFIERS = [
  /\bimport\s[^'"`;]*?\sfrom\s*['"]([^'"]+)['"]/g,
  /\bexport\s[^'"`;]*?\sfrom\s*['"]([^'"]+)['"]/g,
  /\bimport\s*['"]([^'"]+)['"]/g,
  /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
]

/** Every file the entry reaches through static imports, with each specifier it uses. */
function importGraph(entry) {
  const seen = new Map()
  const walk = (file) => {
    if (seen.has(file)) return
    const src = readFileSync(file, 'utf8')
    const specs = [...new Set(SPECIFIERS.flatMap((re) => [...src.matchAll(re)].map((m) => m[1])))]
    seen.set(file, { src, specs })
    for (const s of specs) if (s.startsWith('.')) walk(resolve(dirname(file), s))
  }
  walk(entry)
  return seen
}

const NODE_ONLY = new Set(builtinModules.flatMap((m) => [m, `node:${m}`]))

test('package.json: a name, a version, an exports map, files, no dependencies', () => {
  assert.ok(pkg.name && pkg.version)
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.exports['.'], './index.mjs')
  assert.equal(pkg.exports['./node'], './node.mjs')
  assert.ok(Array.isArray(pkg.files) && pkg.files.length)
  for (const k of ['dependencies', 'peerDependencies', 'optionalDependencies'])
    assert.equal(pkg[k], undefined, `${k} must stay empty`)
})

test('the "." entry pulls in no Node-only module, no process, nothing outside files', () => {
  const graph = importGraph(join(CORE, pkg.exports['.']))
  assert.ok(graph.size > 3, 'the walk found the core modules')
  for (const [file, { src, specs }] of graph) {
    const rel = relative(CORE, file)
    assert.ok(!rel.startsWith('..'), `${rel} is outside the package`)
    assert.ok(pkg.files.includes(rel), `${rel} is not in package.json files`)
    for (const s of specs) {
      assert.ok(!NODE_ONLY.has(s), `${rel} imports the Node module ${s}`)
      assert.ok(s.startsWith('.'), `${rel} imports the dependency ${s}`)
    }
    assert.doesNotMatch(src, /\bprocess\.|\brequire\(/, `${rel} uses process or require`)
  }
  assert.ok(![...graph.keys()].some((f) => f.endsWith('/node.mjs')), 'the entry reaches node.mjs')
})

test('the "./node" entry stays inside the package too', () => {
  for (const file of importGraph(join(CORE, pkg.exports['./node'])).keys()) {
    const rel = relative(CORE, file)
    assert.ok(!rel.startsWith('..') && pkg.files.includes(rel), `${rel} is not shipped`)
  }
})

// A GitHub API in memory, spoken to only through fetch.
function fakeGitHub({ permissions = {}, issue = {} } = {}) {
  const calls = []
  const fetch = async (url, init = {}) => {
    const u = new URL(url)
    const method = init.method ?? 'GET'
    const body = init.body ? JSON.parse(init.body) : undefined
    calls.push({ method, path: u.pathname + u.search, body, auth: init.headers?.authorization })
    const json = (status, value) => ({
      ok: status < 300,
      status,
      text: async () => JSON.stringify(value),
    })
    const p = u.pathname
    if (p === '/graphql') {
      const q = body.query
      if (q.includes('repositoryOwner') && q.includes('projectV2(number'))
        return json(200, {
          data: {
            repositoryOwner: {
              __typename: 'Organization',
              projectV2: {
                id: 'P1',
                title: 'Board',
                url: 'https://example.test/p/1',
                field: {
                  id: 'F-status',
                  options: [
                    { id: 'o-todo', name: 'Todo' },
                    { id: 'o-land', name: 'On {stage}' },
                    { id: 'o-staging', name: 'On staging' },
                  ],
                },
              },
            },
          },
        })
      if (q.includes('field(name:$f)')) return json(200, { data: { node: { field: null } } })
      if (q.includes('addProjectV2ItemById'))
        return json(200, { data: { addProjectV2ItemById: { item: { id: 'I-new' } } } })
      if (q.includes('updateProjectV2ItemFieldValue'))
        return json(200, {
          data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: 'x' } } },
        })
      if (q.includes('userContentEdits'))
        return json(200, {
          data: {
            repository: {
              issue: {
                number: 7,
                title: 'Broken',
                url: 'https://example.test/i/7',
                body: issue.body ?? 'It broke.\n\nFiled via form for @reporter',
                state: 'OPEN',
                author: { login: issue.author ?? 'writer', __typename: 'User' },
                labels: { nodes: [] },
                userContentEdits: { totalCount: 0, nodes: [] },
                titleEdits: { totalCount: 0, nodes: [] },
                unlabels: { totalCount: 0, nodes: [] },
                comments: { nodes: [] },
              },
            },
          },
        })
      if (q.includes('projectItems'))
        return json(200, {
          data: {
            repository: {
              issue: {
                id: 'ISSUE7',
                number: 7,
                url: 'https://example.test/i/7',
                title: 'Broken',
                state: 'OPEN',
                body: '',
                author: { login: 'writer', __typename: 'User' },
                labels: { nodes: [{ name: 'web' }] },
                assignees: { nodes: [{ login: 'agent' }] },
                projectItems: { nodes: [{ id: 'I7', project: { id: 'P1' } }] },
              },
            },
          },
        })
      return json(200, { errors: [{ message: `unexpected query ${q.slice(0, 40)}` }] })
    }
    if (p === '/user') return json(200, { login: 'agent' })
    if (p === '/search/issues') return json(200, { items: [] })
    if (p === '/repos/o/r/labels') return json(201, {})
    if (p === '/repos/o/r/issues' && method === 'POST')
      return json(201, { number: 42, html_url: 'https://example.test/i/42', node_id: 'ISSUE42' })
    const perm = /^\/repos\/o\/r\/collaborators\/([^/]+)\/permission$/.exec(p)
    if (perm) {
      const role = permissions[decodeURIComponent(perm[1])]
      return role
        ? json(200, { permission: role, role_name: role })
        : json(404, { message: 'Not Found' })
    }
    if (/^\/repos\/o\/r\/issues\/\d+\/comments$/.test(p))
      return json(201, { html_url: 'https://example.test/c/1' })
    if (/^\/repos\/o\/r\/issues\/\d+\/assignees$/.test(p)) return json(201, {})
    return json(404, { message: `no route ${method} ${p}` })
  }
  return { fetch, calls }
}

const CONFIG = {
  repo: 'o/r',
  board: {
    owner: 'o',
    number: 1,
    status: { landed: 'On {stage}' },
    projects: { web: { paths: ['web/**'], reviewUrl: 'https://{stage}.web.example.test' } },
    projectField: 'Project',
  },
}

test('fileCard and land run on a fetch transport with no Node module in the way', async () => {
  const { createBoard, fetchTransport, fileCard, land } = await import(join(CORE, 'index.mjs'))
  const gh = fakeGitHub({ permissions: { writer: 'write' } })
  const t = fetchTransport({ token: 'test-token', fetch: gh.fetch })
  const warnings = []
  const board = createBoard({ config: CONFIG, read: t, warn: (l) => warnings.push(l) })

  const filed = await fileCard(board, { title: 'Page is blank', body: 'Steps…', project: 'web' })
  assert.equal(filed.result, 'filed')
  assert.equal(filed.number, 42)
  assert.deepEqual(filed.labels, ['web'])
  const create = gh.calls.find((c) => c.path === '/repos/o/r/issues')
  assert.match(create.body.body, /Posted by an agent working for agent/)
  assert.ok(gh.calls.every((c) => c.auth === 'Bearer test-token'))
  assert.ok(warnings.some((w) => /no single-select "Project" field/.test(w)))

  const landed = await land(board, { numbers: [7], stage: 'staging', sha: 'abcdef1234567' })
  assert.equal(landed.result, 'landed')
  assert.equal(landed.cards[0].status, 'On staging')
  assert.equal(landed.cards[0].url, 'https://staging.web.example.test')
  assert.equal(
    landed.cards[0].reporter,
    'reporter',
    'a trusted card hands back to its Filed-for login',
  )
  const comment = gh.calls.find((c) => c.path === '/repos/o/r/issues/7/comments')
  assert.match(comment.body.body, /deployed to \*\*staging\*\*/)
})

test('land: the trust checks decide whether a Filed-for line counts', async () => {
  const { createBoard, fetchTransport, land } = await import(join(CORE, 'index.mjs'))
  const gh = fakeGitHub({ issue: { author: 'stranger' } })
  const board = createBoard({
    config: CONFIG,
    read: fetchTransport({ token: 'x', fetch: gh.fetch }),
  })
  const r = await land(board, { numbers: [7], stage: 'staging' })
  assert.equal(r.cards[0].reporter, 'stranger', 'an untrusted body never names the reporter')
})

test('fetchTransport: errors carry the HTTP status; readBoardConfig checks the config', async () => {
  const { GitHubError, fetchTransport, readBoardConfig } = await import(join(CORE, 'index.mjs'))
  const t = fetchTransport({ token: 'x', fetch: fakeGitHub().fetch })
  await assert.rejects(
    t.rest('GET', '/nowhere'),
    (e) => e instanceof GitHubError && e.status === 404,
  )
  assert.throws(() => readBoardConfig({ board: { owner: 'o', number: 1 } }), /no "repo"/)
  assert.equal(readBoardConfig(JSON.stringify(CONFIG)).settings.repo, 'o/r')
})

test('#309 in the library: render is a function passed in; titlePrefix; one resolver answer is picked', async () => {
  const { createBoard, fetchTransport, fileCard, resolverAnswer } = await import(
    join(CORE, 'index.mjs')
  )
  const gh = fakeGitHub()
  const t = fetchTransport({ token: 'test-token', fetch: gh.fetch })
  const config = { ...CONFIG, board: { ...CONFIG.board, titlePrefix: '[{project}] ' } }
  const seen = []
  const board = createBoard({
    config,
    read: t,
    render: async (card) => {
      seen.push(card)
      return `What: ${card.what}\n`
    },
  })
  const filed = await fileCard(board, {
    title: 'Page is blank',
    project: 'web',
    card: { title: 'Page is blank', what: 'blank', steps: ['open'] },
  })
  assert.equal(filed.result, 'filed')
  const create = gh.calls.find((c) => c.path === '/repos/o/r/issues')
  assert.equal(create.body.title, '[web] Page is blank')
  assert.match(create.body.body, /^What: blank\n\n<sub>Posted by an agent/)
  assert.deepEqual(seen[0].steps, ['open'])

  const bare = createBoard({ config, read: t })
  await assert.rejects(
    fileCard(bare, { title: 'x', project: 'web', card: { title: 'x', what: 'y' } }),
    /keys board doesn't read: what/,
  )
  await assert.rejects(
    fileCard(createBoard({ config, read: t, render: () => '  ' }), {
      title: 'x',
      project: 'web',
      card: { title: 'x' },
    }),
    /printed nothing/,
  )

  assert.equal(resolverAnswer({ projects: ['a'], files: { 'x.ts': 'a', 'y.ts': 'b' } }).picked, 'a')
  assert.equal(resolverAnswer({ projects: ['a', 'b'] }).picked, null)
  assert.equal(resolverAnswer({ projects: [], files: { 'x.ts': 'a' } }).picked, null)
})
