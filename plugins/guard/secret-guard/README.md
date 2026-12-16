# secret-guard

| Hook | What |
| --- | --- |
| PreToolUse `pretooluse.mjs` | The guard's only asks (#440): merging a PR whose base is `main` (`gh pr merge`, the REST and GraphQL merge calls, a GitHub MCP `merge_pull_request`; base read from the PR, other bases pass) and `gh repo delete` / `gh repo edit --visibility`. Claude Code's own yes/no prompt; it never denies and never answers `allow`, and its own errors pass |
| PostToolUse `posttooluse.mjs` | Redacts credential-shaped values in tool output (`updatedToolOutput`, the result's shape kept). Never blocks a call |
| `redact.mjs` | The same redactor as a line filter; `secret run` sends a child's output through it |

The patterns live in `lib/patterns.mjs`.
