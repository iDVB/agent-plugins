/**
 * Remove heredoc bodies that are data: a commit message, a PR body, a file being written, a script
 * fed to an interpreter. Without this, a hook that scans a Bash command line by line reads quoted
 * commands inside that data as if they would run. A body stays when it feeds a shell (`bash <<EOF`,
 * `ssh host <<EOF`) or the line pipes into one (`cat <<EOF | sh`); an unterminated body stays too.
 *
 * Same rule as the guard plugin's `dropDataHeredocs` (guard #126); the plugins install separately,
 * so each carries its own copy.
 */

/** Programs that run a heredoc body as shell commands: its lines stay in the check. */
const SHELLS = /^(?:(?:\S*\/)?(?:env\s+)?)?(?:ba|z|da|k|fi)?sh$|^(?:ssh|eval|xargs|source|\.)$/

/**
 * @param {string} command
 * @returns {string} the command with data heredoc bodies blanked (line count kept)
 */
export function dropDataHeredocs(command) {
  const lines = String(command).split('\n')
  const out = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    out.push(line)
    const opens = [...line.matchAll(/<<-?\s*(?:'([^']+)'|"([^"]+)"|\\?([A-Za-z_][\w.-]*))/g)]
    if (!opens.length || /<<</.test(line)) continue
    const before = line
      .slice(0, opens[0].index)
      .split(/\|\||&&|[;|&(]/)
      .pop()
      .trim()
    const prog = before.split(/\s+/).find((w) => w && !/^\w+=/.test(w)) ?? ''
    const pipesToShell = /\|\s*(?:\S*\/)?(?:env\s+)?(?:ba|z|da|k)?sh\b/.test(
      line.slice(opens[0].index),
    )
    const keep = SHELLS.test(prog.replace(/^.*\//, '')) || pipesToShell
    let j = i + 1
    for (const m of opens) {
      const delim = m[1] ?? m[2] ?? m[3]
      const strip = line.slice(m.index).startsWith('<<-')
      let k = j
      while (k < lines.length && (strip ? lines[k].replace(/^\t+/, '') : lines[k]) !== delim) k++
      if (k >= lines.length) return String(command) // unterminated: check everything
      for (let n = j; n <= k; n++) out.push(keep || n === k ? lines[n] : '')
      j = k + 1
    }
    i = j - 1
  }
  return out.join('\n')
}
