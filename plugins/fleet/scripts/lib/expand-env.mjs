/**
 * Env expansion for MCP server configs, as Claude Code expands `.mcp.json`: `${VAR}`, plus the shell defaults
 * `${VAR:-default}` (unset or empty → default) and `${VAR-default}` (unset only → default; set-but-empty stays empty).
 * A `${VAR}` with no default and no value is left as written, so `unsetVars` can name it.
 */
const REF = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?-)([^}]*))?\}/g

export function expandEnv(s, env = {}) {
  return String(s).replace(REF, (m, k, op, def) => {
    const v = env[k]
    if (op === ':-') return v == null || v === '' ? def : v
    if (op === '-') return v == null ? def : v
    return v != null ? v : m
  })
}

/** True while a string still holds a `${…}` reference. */
export const hasVar = (s) => /\$\{[A-Za-z_]/.test(String(s))

/** The variable names still unresolved in an expanded string. */
export const unsetVars = (s) => [...String(s).matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1])
