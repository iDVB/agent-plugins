/**
 * Connector (MCP) tools can merge, approve and change repo settings without a shell command. Same
 * rules as the Bash guard: a merge or approving review asks first, a gate-settings write is refused.
 * Browser tools are the browser guard's.
 */
const BROWSER = /^mcp__(?:claude-in-chrome|Claude_Browser|remote-devices__Claude_Browser)__/
const MERGE = /merge_?pull_?request|mergePullRequest|enable_?(?:pull_?request_?)?auto_?merge|enqueue_?pull_?request|\/pulls\/[^\s/'"]+\/merge\b/i
const REVIEW = /pull_?request_?review|create_?review|submit_?review|PullRequestReview|\/pulls\/[^\s/'"]+\/reviews\b/i
const APPROVE = /\bevent\b\\*["']?\s*[:=]\s*\\*["']?APPROVE\b|(?:^|[\s"'])--approve\b/i
const GATE_PATH = /\/rulesets\b|\/environments\b|\/actions\/(?:secrets|variables)\b|\/branches\/[^\s'"]+\/protection\b/
const WRITE_VERB = /\b(?:PUT|POST|PATCH|DELETE)\b/
const PATH_REF = /(?:repos\/([\w.-]+\/[\w.-]+)\/)?pulls\/(\d+)\//

/** PR number and `owner/repo` named in a tool input (also inside a JSON-escaped code string). */
function prRef(text) {
  const num = text.match(/\\*["']?(?:pullNumber|pull_number|pull_request_number|pr_number|number)\\*["']?\s*:\s*\\*["']?(\d+)/)
  const path = text.match(PATH_REF)
  const owner = text.match(/\\*["']?owner\\*["']?\s*:\s*\\*["']([\w.-]+)/)
  const name = text.match(/\\*["']?repo\\*["']?\s*:\s*\\*["']([\w.-]+)/)
  return { pr: num?.[1] ?? path?.[2] ?? null, repo: path?.[1] ?? (owner && name ? `${owner[1]}/${name[1]}` : null) }
}

export function checkMcp(toolName, toolInput) {
  if (BROWSER.test(toolName)) return null
  const text = JSON.stringify(toolInput ?? {})
  if (GATE_PATH.test(text) && WRITE_VERB.test(text)) {
    return { decision: 'deny', id: 'gh-repo-settings', why: `\`${toolName}\` writes repo gate settings` }
  }
  const verb = MERGE.test(toolName) || MERGE.test(text) ? 'merge' : (REVIEW.test(toolName) || REVIEW.test(text)) && APPROVE.test(text) ? 'approve' : null
  if (!verb) return null
  const { pr, repo } = prRef(text)
  const why = `\`${toolName}\` ${verb}s a PR`
  // With no PR number there is nothing to look up (`gh pr view` would name the current branch's PR).
  const item = pr ? { id: `mcp-pr-${verb}`, why, kind: 'pr', verb, pr, repo } : { id: `mcp-pr-${verb}`, why, kind: 'graphql' }
  return { decision: 'ask', id: item.id, why, asks: [item] }
}
