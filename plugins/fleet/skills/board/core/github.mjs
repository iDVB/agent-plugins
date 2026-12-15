export class GitHubError extends Error {
  constructor(message, { status = null, body = null, code = null } = {}) {
    super(message)
    this.name = 'GitHubError'
    this.status = status
    this.body = body
    this.code = code
  }
}

/** Exit code agent-gh uses for "the App is not set up on this machine". */
export const AGENT_NOT_SET_UP = 3

const parse = (text) => {
  if (!text?.trim()) return null
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

/**
 * `rest(method, path, body)` and `graphql(query, variables)` over `fetch`, for a Worker or CI step: no gh and no
 * child process; `token` is a GitHub token (an App installation token, a PAT, or `GITHUB_TOKEN`); `fetch` defaults
 * to the global one. Errors are GitHubError with the HTTP status, like the gh transport's.
 */
export function fetchTransport({
  token,
  fetch: fetchFn = globalThis.fetch,
  apiUrl = 'https://api.github.com',
  userAgent = 'board-core',
} = {}) {
  if (!token) throw new Error('fetchTransport: a token is required')
  if (typeof fetchFn !== 'function') throw new Error('fetchTransport: no fetch available')
  const base = String(apiUrl).replace(/\/+$/, '')
  async function call(method, path, body, what) {
    const res = await fetchFn(`${base}/${String(path).replace(/^\/+/, '')}`, {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'user-agent': userAgent,
        'x-github-api-version': '2022-11-28',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const out = parse(await res.text())
    if (res.ok) return out
    const detail = typeof out === 'object' && out?.message ? out.message : String(out ?? '')
    throw new GitHubError(
      `${what}: ${detail.split('\n')[0] || `HTTP ${res.status}`} (HTTP ${res.status})`,
      {
        status: res.status,
        body: out,
      },
    )
  }
  return {
    rest: (method, path, body) =>
      call(method.toUpperCase(), path, body, `${method.toUpperCase()} ${path}`),
    async graphql(query, variables = {}) {
      const out = await call('POST', 'graphql', { query, variables }, 'graphql')
      if (out?.errors?.length)
        throw new GitHubError(out.errors.map((e) => e.message).join('; '), {
          status: 200,
          body: out,
        })
      return out?.data
    },
  }
}

/**
 * Writes as the repo's GitHub App through `agent`, else as the person through `person`. The first call that
 * finds the App not set up (agent-gh exit 3, or no agent-gh on PATH) switches to the person for the rest
 * of the run; `onFallback(reason)` is told once. `BOARD_AS_PERSON=1` skips the App.
 */
export function writerTransport({ agent, person, env = {}, onFallback = () => {} }) {
  let useAgent = Boolean(agent) && env.BOARD_AS_PERSON !== '1'
  // Falls back to the person when the App isn't set up; works for sync (gh) and async (fetch) transports.
  const fallback = (err) => {
    if (!(err instanceof GitHubError) || (err.code !== AGENT_NOT_SET_UP && err.code !== 127))
      return false
    useAgent = false
    onFallback(
      err.code === 127 ? 'agent-gh is not on PATH' : 'the agent App is not set up on this machine',
    )
    return true
  }
  const via = (fn) => {
    if (useAgent) {
      let out
      try {
        out = fn(agent)
      } catch (err) {
        if (!fallback(err)) throw err
        return fn(person)
      }
      if (typeof out?.then === 'function')
        return out.catch((err) => {
          if (!fallback(err)) throw err
          return fn(person)
        })
      return out
    }
    return fn(person)
  }
  return {
    get as() {
      return useAgent ? 'agent' : 'person'
    },
    /** The command the next write runs through (`agent-gh`, `gh`), when the transports name one. */
    get bin() {
      return (useAgent ? agent : person)?.bin
    },
    rest: (...a) => via((t) => t.rest(...a)),
    graphql: (...a) => via((t) => t.graphql(...a)),
  }
}

const PROJECT_FIELDS =
  'id title url field(name:"Status"){... on ProjectV2SingleSelectField{id options{id name}}}'
const PROJECT_QUERY = `query($o:String!,$n:Int!){repositoryOwner(login:$o){__typename ... on User{projectV2(number:$n){${PROJECT_FIELDS}}} ... on Organization{projectV2(number:$n){${PROJECT_FIELDS}}}}}`

const ISSUE_QUERY = `query($owner:String!,$name:String!,$n:Int!){repository(owner:$owner,name:$name){issue(number:$n){
  id number url title state body author{login __typename} labels(first:30){nodes{name}} assignees(first:10){nodes{login}}
  projectItems(first:50){nodes{id project{id}}}
}}}`

const ITEM_FIELDS =
  'number title url state updatedAt author{login} repository{nameWithOwner} labels(first:20){nodes{name}} assignees(first:5){nodes{login}} milestone{title}'
const ITEMS_QUERY = `query($p:ID!,$c:String){node(id:$p){... on ProjectV2{items(first:100,after:$c){
  pageInfo{hasNextPage endCursor}
  nodes{id status:fieldValueByName(name:"Status"){... on ProjectV2ItemFieldSingleSelectValue{name}}
    content{__typename ... on Issue{${ITEM_FIELDS}} ... on PullRequest{${ITEM_FIELDS}}}}
}}}}`

const FIELD_QUERY = `query($p:ID!,$f:String!){node(id:$p){... on ProjectV2{field(name:$f){__typename ... on ProjectV2SingleSelectField{id name options{id name color description}}}}}}`
// Replaces the field's option list: existing options go back with their ids, so cards keep their values.
const SET_OPTIONS = `mutation($f:ID!,$o:[ProjectV2SingleSelectFieldOptionInput!]!){updateProjectV2Field(input:{fieldId:$f,singleSelectOptions:$o}){projectV2Field{... on ProjectV2SingleSelectField{id name options{id name color description}}}}}`
const BOARDS_FIELDS = 'projectsV2(first:50){nodes{number title url closed}}'
const BOARDS_QUERY = `query($o:String!){repositoryOwner(login:$o){__typename ... on User{${BOARDS_FIELDS}} ... on Organization{${BOARDS_FIELDS}}}}`

const ADD_ITEM = `mutation($p:ID!,$c:ID!){addProjectV2ItemById(input:{projectId:$p,contentId:$c}){item{id}}}`
const SET_STATUS = `mutation($p:ID!,$i:ID!,$f:ID!,$o:String!){updateProjectV2ItemFieldValue(input:{projectId:$p,itemId:$i,fieldId:$f,value:{singleSelectOptionId:$o}}){projectV2Item{id}}}`

/**
 * Board and issue calls. `read` is the person's transport (reads, trust checks); `write` writes issues
 * (the App when set up); `projectWrite` writes the board itself (a GitHub App can't write a user-owned
 * project, so pass the person's transport there).
 */
/**
 * A write's response, or a clear error when the call succeeded but printed nothing (#382: agent-gh that never ran
 * its main exited 0 with no output, and the caller died on `null.html_url`).
 */
function created(out, transport, what) {
  if (out && typeof out === 'object') return out
  throw new GitHubError(`${transport?.bin ?? 'GitHub'} returned nothing for ${what}`, {
    status: null,
    body: out,
  })
}

export function createClient({ read, write = read, projectWrite = write }) {
  return {
    read,
    write,
    projectWrite,

    async login() {
      return (await read.rest('GET', '/user')).login
    },

    /** The project: { id, title, url, ownerType, status: { fieldId, options } }. */
    async project(owner, number) {
      const data = await read.graphql(PROJECT_QUERY, { o: owner, n: Number(number) })
      const p = data?.repositoryOwner?.projectV2
      if (!p) throw new Error(`no project ${owner}#${number} (or no access to it)`)
      if (!p.field?.options)
        throw new Error(`project ${owner}#${number} has no single-select Status field`)
      return {
        id: p.id,
        title: p.title,
        url: p.url,
        ownerType: data.repositoryOwner.__typename,
        status: { fieldId: p.field.id, options: p.field.options },
      }
    },

    async issue(repo, number, projectId) {
      const [owner, name] = repo.split('/')
      const data = await read.graphql(ISSUE_QUERY, { owner, name, n: Number(number) })
      const i = data?.repository?.issue
      if (!i) throw new Error(`#${number} is not an issue in ${repo}`)
      return {
        id: i.id,
        number: i.number,
        url: i.url,
        title: i.title,
        open: i.state === 'OPEN',
        body: i.body || '',
        author: i.author?.login || null,
        authorIsBot: i.author?.__typename === 'Bot',
        labels: i.labels.nodes.map((l) => l.name),
        assignees: i.assignees.nodes.map((a) => a.login),
        itemId: i.projectItems.nodes.find((n) => n.project.id === projectId)?.id ?? null,
      }
    },

    /** The issue's board item, adding it to the board when missing. */
    async ensureItem(project, issue) {
      if (issue.itemId) return issue.itemId
      const data = await projectWrite.graphql(ADD_ITEM, { p: project.id, c: issue.id })
      return data.addProjectV2ItemById.item.id
    },

    async setStatus(project, itemId, optionId) {
      await projectWrite.graphql(SET_STATUS, {
        p: project.id,
        i: itemId,
        f: project.status.fieldId,
        o: optionId,
      })
    },

    /** A single-select field on the board by name: { id, name, options } or null (missing, or not single-select). */
    async field(project, name) {
      const data = await read.graphql(FIELD_QUERY, { p: project.id, f: name })
      const f = data?.node?.field
      return f?.options ? { id: f.id, name: f.name, options: f.options } : null
    },

    /**
     * Adds options named `names` to single-select `field` (as `field()` returns it), keeping every existing option
     * and its id. Returns the field with its new options. Throws when the writer can't edit the board.
     */
    async addOptions(field, names) {
      const keep = field.options.map((o) => ({
        id: o.id,
        name: o.name,
        color: o.color ?? 'GRAY',
        description: o.description ?? '',
      }))
      const add = names.map((name) => ({ name, color: 'GRAY', description: '' }))
      const data = await projectWrite.graphql(SET_OPTIONS, { f: field.id, o: [...keep, ...add] })
      const f = data?.updateProjectV2Field?.projectV2Field
      if (!f?.options) throw new Error('GitHub returned no field')
      const lost = field.options.filter((o) => !f.options.some((n) => n.id === o.id))
      if (lost.length)
        throw new Error(`options lost their ids: ${lost.map((o) => o.name).join(', ')}`)
      return { id: f.id, name: f.name, options: f.options }
    },

    async setField(project, itemId, fieldId, optionId) {
      await projectWrite.graphql(SET_STATUS, { p: project.id, i: itemId, f: fieldId, o: optionId })
    },

    /** The owner's boards: [{ number, title, url, closed }]. */
    async boards(owner) {
      const data = await read.graphql(BOARDS_QUERY, { o: owner })
      return data?.repositoryOwner?.projectsV2?.nodes ?? []
    },

    async listItems(project, { maxPages = 20 } = {}) {
      const items = []
      let cursor = null
      for (let page = 0; page < maxPages; page++) {
        const data = await read.graphql(ITEMS_QUERY, { p: project.id, c: cursor })
        const conn = data.node.items
        for (const n of conn.nodes) {
          if (!n.content?.number) continue
          items.push({
            itemId: n.id,
            kind: n.content.__typename,
            repo: n.content.repository?.nameWithOwner ?? null,
            number: n.content.number,
            title: n.content.title,
            url: n.content.url,
            open: n.content.state === 'OPEN',
            updatedAt: n.content.updatedAt,
            labels: (n.content.labels?.nodes ?? []).map((l) => l.name),
            author: n.content.author?.login ?? null,
            assignees: (n.content.assignees?.nodes ?? []).map((a) => a.login),
            milestone: n.content.milestone?.title ?? null,
            statusName: n.status?.name ?? 'No status',
          })
        }
        if (!conn.pageInfo.hasNextPage) break
        cursor = conn.pageInfo.endCursor
      }
      return items
    },

    /** Open issues in `repo` whose titles share words with `query`. */
    async findDuplicates(repo, query) {
      if (!query) return []
      const q = `repo:${repo} is:issue is:open ${query} in:title`
      const out = await read.rest('GET', `/search/issues?q=${encodeURIComponent(q)}&per_page=10`)
      return (out?.items ?? []).map((i) => ({ number: i.number, title: i.title, url: i.html_url }))
    },

    /** The repo's milestones, read only: [{ number, title, state, dueOn, open, closed, url }]. */
    async milestones(repo, { state = 'open' } = {}) {
      const out = await read.rest(
        'GET',
        `/repos/${repo}/milestones?state=${encodeURIComponent(state)}&per_page=100`,
      )
      return (out ?? []).map((m) => ({
        number: m.number,
        title: m.title,
        state: m.state,
        dueOn: m.due_on ?? null,
        open: m.open_issues ?? 0,
        closed: m.closed_issues ?? 0,
        url: m.html_url,
      }))
    },

    async createIssue(repo, { title, body, labels, milestone }) {
      const out = created(
        await write.rest('POST', `/repos/${repo}/issues`, {
          title,
          body,
          labels,
          ...(milestone ? { milestone } : {}),
        }),
        write,
        `POST /repos/${repo}/issues`,
      )
      return { number: out.number, url: out.html_url, id: out.node_id }
    },

    async comment(repo, number, body) {
      const path = `/repos/${repo}/issues/${Number(number)}/comments`
      const out = created(await write.rest('POST', path, { body }), write, `POST ${path}`)
      return { url: out.html_url }
    },

    async ensureLabel(repo, name, description) {
      try {
        await write.rest('POST', `/repos/${repo}/labels`, {
          name,
          ...(description ? { description } : {}),
        })
        return true
      } catch (err) {
        if (err instanceof GitHubError && err.status === 422) return false
        throw err
      }
    },

    async addLabels(repo, number, labels) {
      await write.rest('POST', `/repos/${repo}/issues/${Number(number)}/labels`, { labels })
    },

    /** Puts the issue in milestone `milestone` (its number), or takes it out with null. */
    async setMilestone(repo, number, milestone) {
      await write.rest('PATCH', `/repos/${repo}/issues/${Number(number)}`, {
        milestone: milestone ?? null,
      })
    },

    async close(repo, number) {
      await write.rest('PATCH', `/repos/${repo}/issues/${Number(number)}`, {
        state: 'closed',
        state_reason: 'completed',
      })
    },

    async assign(repo, number, logins) {
      await write.rest('POST', `/repos/${repo}/issues/${Number(number)}/assignees`, {
        assignees: logins,
      })
    },

    async unassign(repo, number, logins) {
      await write.rest('DELETE', `/repos/${repo}/issues/${Number(number)}/assignees`, {
        assignees: logins,
      })
    },
  }
}
