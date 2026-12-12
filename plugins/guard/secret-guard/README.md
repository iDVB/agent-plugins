# secret-guard

| Hook | What |
| --- | --- |
| SessionStart `selftest.sh` | Proves the guard denies and asks on canary commands, and says so loudly if not (hooks fail open when they can't run) |
| PreToolUse `pretooluse.mjs` | Denies commands holding a credential or built to print one, applies the agent guard, and wraps every other command's output in the redactor |
| PostToolUse `posttooluse.mjs` | Redacts credential shapes in tool output |

It never answers `allow`: with no objection the normal permission flow decides. Its own errors deny.

It reads a shell command, not a script file the agent writes and then runs; keep credentials that
can reach prod off the machine for that.

A documentation or test example that looks like a credential can carry the allow marker named in the
denial message, on the same line.
