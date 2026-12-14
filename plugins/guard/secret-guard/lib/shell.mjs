/**
 * A small POSIX-shell reader for the agent guard: enough to tell WHICH programs a command line
 * runs and with which arguments. Not a shell: no globbing, no arithmetic, no aliases.
 *
 *   parse('FOO=1 gh pr merge 3 && echo "$(git push origin HEAD:main)"')
 *   → { commands: [ { words: [[lit FOO=1], [lit gh], …] }, { words: [[lit echo], [sub git push …]] } ], errors: [] }
 *
 * A word is a list of parts: `{ t: 'lit', v }`, `{ t: 'var', name }` (a `$NAME` / `${…}` expansion)
 * or `{ t: 'sub', src }` (a `$(…)`, backtick or `<(…)` command substitution, whose `src` the caller
 * parses again). The caller resolves variables it knows and treats the rest as unknown. A `var` or `sub` inside
 * double quotes carries `q: true`: the shell does not split its value into more words.
 *
 * Each command also carries: `heredoc` (body text fed to its stdin), `heredocSubs` (the `$(…)` /
 * backtick sources inside an unquoted `<<EOF` body, which the shell runs), `herestring` (a `<<<` word),
 * `pipeFrom` (the previous command of a pipeline, i.e. what feeds its stdin) and `sep` (the operator
 * that ended it). Redirection targets are not arguments; they are kept in `redirects` ({ op, word }) so
 * a caller can see which files a command writes.
 */

/** @typedef {{ t: 'lit', v: string } | { t: 'var', name: string, q?: true } | { t: 'sub', src: string, q?: true }} Part */
/** @typedef {Part[]} Word */
/** @typedef {{ words: Word[], heredoc: string | null, heredocSubs?: string[], herestring: Word | null, redirects: { op: string, word: Word }[], pipeFrom: Cmd | null, sep: string }} Cmd */

const NAME = /[A-Za-z_][A-Za-z0-9_]*/y

/**
 * Index just past the `)` that closes a `(` opened right before `start`, skipping quotes and
 * escapes. -1 when unbalanced.
 * @param {string} s @param {number} start
 */
function matchParen(s, start) {
  let depth = 1
  /** heredocs opened on the current line; their bodies start at the next newline */
  let heredocs = []
  for (let i = start; i < s.length; i++) {
    const c = s[i]
    if (c === '<' && s[i + 1] === '<' && s[i + 2] !== '<') {
      // `<<[-] DELIM`: the body is data (apostrophes, parens) up to a line equal to DELIM.
      let j = i + 2
      const strip = s[j] === '-'
      if (strip) j++
      while (s[j] === ' ' || s[j] === '\t') j++
      const m = /^(?:'([^'\n]*)'|"([^"\n]*)"|\\?([^\s;&|<>()]+))/.exec(s.slice(j))
      if (m) {
        heredocs.push({ delim: m[1] ?? m[2] ?? m[3], strip })
        i = j + m[0].length - 1
      }
      continue
    }
    if (c === '\n' && heredocs.length > 0) {
      let k = i + 1
      for (const h of heredocs) {
        for (;;) {
          const nl = s.indexOf('\n', k)
          const line = s.slice(k, nl === -1 ? s.length : nl)
          k = nl === -1 ? s.length : nl + 1
          if ((h.strip ? line.replace(/^\t+/, '') : line) === h.delim || nl === -1) break
        }
      }
      heredocs = []
      i = k - 1
      continue
    }
    if (c === '\\') {
      i++
    } else if (c === "'") {
      const j = s.indexOf("'", i + 1)
      if (j === -1) return -1
      i = j
    } else if (c === '"') {
      i++
      while (i < s.length && s[i] !== '"') {
        if (s[i] === '\\') i++
        i++
      }
      if (i >= s.length) return -1
    } else if (c === '(') {
      depth++
    } else if (c === ')') {
      depth--
      if (depth === 0) return i + 1
    }
  }
  return -1
}

/**
 * Command substitutions in text the shell expands but does not split into words (an unquoted
 * heredoc body): the source of each `$(…)` and `` `…` ``. An unbalanced one yields the rest of the
 * text, so it is still checked.
 * @param {string} text
 */
export function substitutionsIn(text) {
  const out = []
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '\\') i++
    else if (c === '$' && text[i + 1] === '(' && text[i + 2] !== '(') {
      const end = matchParen(text, i + 2)
      out.push(end === -1 ? text.slice(i + 2) : text.slice(i + 2, end - 1))
      if (end === -1) break
      i = end - 1
    } else if (c === '`') {
      let j = i + 1
      while (j < text.length && text[j] !== '`') j += text[j] === '\\' ? 2 : 1
      out.push(text.slice(i + 1, j).replace(/\\([`$\\])/g, '$1'))
      i = j
    }
  }
  return out
}

/** Decode the body of a `$'…'` ANSI-C string. @param {string} body */
function ansiC(body) {
  return body.replace(/\\(x[0-9A-Fa-f]{1,2}|u[0-9A-Fa-f]{1,4}|U[0-9A-Fa-f]{1,8}|[0-7]{1,3}|c.|.)/gs, (_, e) => {
    const simple = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', v: '\v', '\\': '\\', "'": "'", '"': '"', '?': '?' }
    if (e in simple) return simple[e]
    if (/^[xuU]/.test(e)) return String.fromCodePoint(parseInt(e.slice(1), 16))
    if (/^[0-7]/.test(e)) return String.fromCharCode(parseInt(e, 8))
    if (e[0] === 'c') return String.fromCharCode(e.charCodeAt(1) & 31)
    return `\\${e}`
  })
}

/**
 * @param {string} src
 * @returns {{ commands: Cmd[], errors: string[] }}
 */
export function parse(src) {
  const s = String(src)
  /** @type {Cmd[]} */
  const commands = []
  /** @type {string[]} */
  const errors = []
  /** @type {{ delim: string, strip: boolean, cmd: Cmd }[]} */
  let pendingHeredocs = []

  /** @returns {Cmd} */
  const newCmd = (pipeFrom = null) => ({ words: [], heredoc: null, herestring: null, redirects: [], pipeFrom, sep: '' })
  let cur = newCmd()
  /** @type {Word} */
  let parts = []
  let inWord = false
  /** null | 'redirect' | 'heredoc' | 'herestring' | 'heredoc-strip' */
  let pending = null
  /** the operator of the pending redirection */
  let redirectOp = '>'

  /** where the current word starts in `s` (to tell `<<EOF` from `<<'EOF'`) */
  let wordStart = 0
  const lit = (v) => {
    if (!inWord) wordStart = i
    const last = parts[parts.length - 1]
    if (last && last.t === 'lit') last.v += v
    else parts.push({ t: 'lit', v })
    inWord = true
  }
  const push = (p) => {
    if (!inWord) wordStart = i
    parts.push(p)
    inWord = true
  }
  const wordLit = () => parts.map((p) => (p.t === 'lit' ? p.v : '')).join('')
  const endWord = () => {
    if (!inWord) return
    if (pending === 'redirect') {
      // a file name: not an argument
      cur.redirects.push({ op: redirectOp, word: parts })
    } else if (pending === 'heredoc' || pending === 'heredoc-strip') {
      pendingHeredocs.push({ delim: wordLit(), strip: pending === 'heredoc-strip', cmd: cur, quoted: /['"\\]/.test(s.slice(wordStart, i)) })
    } else if (pending === 'herestring') {
      cur.herestring = parts
    } else {
      cur.words.push(parts)
    }
    pending = null
    parts = []
    inWord = false
  }
  const endCmd = (sep) => {
    endWord()
    const done = cur
    if (done.words.length > 0 || done.heredoc !== null || done.herestring !== null || pendingHeredocs.some((h) => h.cmd === done)) {
      done.sep = sep
      commands.push(done)
    }
    cur = newCmd(sep === '|' && commands.includes(done) ? done : null)
  }

  let i = 0
  while (i < s.length) {
    const c = s[i]
    const n = s[i + 1]

    if (c === '\n') {
      endCmd('\n')
      i++
      if (pendingHeredocs.length > 0) {
        for (const h of pendingHeredocs) {
          const lines = []
          let closed = false
          while (i <= s.length) {
            const nl = s.indexOf('\n', i)
            const line = s.slice(i, nl === -1 ? s.length : nl)
            i = nl === -1 ? s.length + 1 : nl + 1
            if ((h.strip ? line.replace(/^\t+/, '') : line) === h.delim) {
              closed = true
              break
            }
            lines.push(line)
            if (nl === -1) break
          }
          if (!closed) errors.push(`unterminated heredoc ${h.delim}`)
          h.cmd.heredoc = lines.join('\n')
          // `<<EOF` (unquoted): the shell runs `$(…)` and backticks in the body before feeding it.
          if (!h.quoted) h.cmd.heredocSubs = [...(h.cmd.heredocSubs ?? []), ...substitutionsIn(h.cmd.heredoc)]
          if (!commands.includes(h.cmd)) commands.push(h.cmd)
        }
        pendingHeredocs = []
        if (i > s.length) i = s.length
      }
      continue
    }
    if (c === ' ' || c === '\t' || c === '\r') {
      endWord()
      i++
      continue
    }
    if (c === '#' && !inWord) {
      const nl = s.indexOf('\n', i)
      i = nl === -1 ? s.length : nl
      continue
    }
    if (c === '\\') {
      if (n === '\n') {
        i += 2
        continue
      }
      if (n !== undefined) lit(n)
      i += 2
      continue
    }
    if (c === "'") {
      const j = s.indexOf("'", i + 1)
      if (j === -1) {
        errors.push('unterminated single quote')
        lit(s.slice(i + 1))
        i = s.length
      } else {
        lit(s.slice(i + 1, j))
        i = j + 1
      }
      continue
    }
    if (c === '"') {
      i++
      let closed = false
      lit('')
      while (i < s.length) {
        const d = s[i]
        if (d === '"') {
          closed = true
          i++
          break
        }
        if (d === '\\') {
          const e = s[i + 1]
          if (e === '\n') i += 2
          else if (e === '$' || e === '`' || e === '"' || e === '\\') {
            lit(e)
            i += 2
          } else {
            lit('\\')
            i++
          }
          continue
        }
        if (d === '$') {
          i = dollar(i, true)
          continue
        }
        if (d === '`') {
          i = backtick(i, true)
          continue
        }
        lit(d)
        i++
      }
      if (!closed) errors.push('unterminated double quote')
      continue
    }
    if (c === '$') {
      i = dollar(i, false)
      continue
    }
    if (c === '`') {
      i = backtick(i)
      continue
    }
    if (c === ';') {
      endCmd(';')
      i += n === ';' ? 2 : 1
      continue
    }
    if (c === '&') {
      if (n === '&') {
        endCmd('&&')
        i += 2
      } else if (n === '>') {
        endWord()
        pending = 'redirect'
        redirectOp = '&>'
        i += s[i + 2] === '>' ? 3 : 2
      } else {
        endCmd('&')
        i++
      }
      continue
    }
    if (c === '|') {
      if (n === '|') {
        endCmd('||')
        i += 2
      } else {
        endCmd('|')
        i += n === '&' ? 2 : 1
      }
      continue
    }
    if ((c === '<' || c === '>') && n === '(') {
      const end = matchParen(s, i + 2)
      if (end === -1) {
        errors.push('unbalanced process substitution')
        i = s.length
      } else {
        push({ t: 'sub', src: s.slice(i + 2, end - 1) })
        i = end
      }
      continue
    }
    if (c === '<' || c === '>') {
      // `2>` / `10<`: the digits were an fd, not a word.
      if (inWord && /^\d+$/.test(wordLit()) && parts.length === 1) {
        parts = []
        inWord = false
      } else {
        endWord()
      }
      if (c === '<' && n === '<' && s[i + 2] === '<') {
        pending = 'herestring'
        i += 3
      } else if (c === '<' && n === '<') {
        pending = s[i + 2] === '-' ? 'heredoc-strip' : 'heredoc'
        i += s[i + 2] === '-' ? 3 : 2
      } else {
        pending = 'redirect'
        redirectOp = c === '<' && n !== '>' ? '<' : c === '<' ? '<>' : n === '&' ? '>&' : n === '>' ? '>>' : '>'
        i += n === '>' || n === '&' || n === '|' || (c === '<' && n === '>') ? 2 : 1
        // `>&2`, `2>&1`: the fd after & is the target.
      }
      continue
    }
    if (c === '(' || c === ')') {
      endCmd(c)
      i++
      continue
    }
    lit(c)
    i++
  }
  endCmd('')
  for (const h of pendingHeredocs) {
    errors.push(`unterminated heredoc ${h.delim}`)
    h.cmd.heredoc = ''
  }
  return { commands, errors }

  /** @param {number} at index of `$` @param {boolean} quoted */
  function dollar(at, quoted) {
    const n1 = s[at + 1]
    if (n1 === "'" && !quoted) {
      let j = at + 2
      while (j < s.length && s[j] !== "'") j += s[j] === '\\' ? 2 : 1
      if (j >= s.length) errors.push('unterminated $\' quote')
      lit(ansiC(s.slice(at + 2, Math.min(j, s.length))))
      return j + 1
    }
    if (n1 === '(' && s[at + 2] === '(') {
      const end = matchParen(s, at + 2)
      if (end === -1) {
        errors.push('unbalanced $((')
        return s.length
      }
      push({ t: 'var', name: '((arith))', ...(quoted && { q: true }) })
      return end + 1
    }
    if (n1 === '(') {
      const end = matchParen(s, at + 2)
      if (end === -1) {
        errors.push('unbalanced $(')
        return s.length
      }
      push({ t: 'sub', src: s.slice(at + 2, end - 1), ...(quoted && { q: true }) })
      return end
    }
    if (n1 === '{') {
      const end = s.indexOf('}', at + 2)
      if (end === -1) {
        errors.push('unbalanced ${')
        return s.length
      }
      const body = s.slice(at + 2, end)
      const m = /^[A-Za-z_][A-Za-z0-9_]*$/.exec(body)
      push({ t: 'var', name: m ? body : `{${body}}`, ...(quoted && { q: true }) })
      return end + 1
    }
    NAME.lastIndex = at + 1
    const m = NAME.exec(s)
    if (m) {
      push({ t: 'var', name: m[0], ...(quoted && { q: true }) })
      return at + 1 + m[0].length
    }
    if (n1 !== undefined && /[0-9@*#?$!-]/.test(n1)) {
      push({ t: 'var', name: n1, ...(quoted && { q: true }) })
      return at + 2
    }
    lit('$')
    return at + 1
  }

  /** @param {number} at index of the opening backtick @param {boolean} [quoted] inside double quotes */
  function backtick(at, quoted = false) {
    let j = at + 1
    let body = ''
    while (j < s.length && s[j] !== '`') {
      if (s[j] === '\\' && j + 1 < s.length) {
        body += s[j + 1]
        j += 2
      } else {
        body += s[j]
        j++
      }
    }
    if (j >= s.length) errors.push('unterminated backtick')
    push({ t: 'sub', src: body, ...(quoted && { q: true }) })
    return j + 1
  }
}

/**
 * Split a string the way `env -S` / `watch` / `eval` would see it as words, as one more parse.
 * @param {string} src
 */
export function splitWords(src) {
  const { commands } = parse(src)
  return commands.flatMap((c) => c.words)
}
