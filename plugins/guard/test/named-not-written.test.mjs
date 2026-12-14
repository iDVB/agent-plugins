import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'

import { checkCommand, readOnlyCode } from '../secret-guard/lib/agent-guard.mjs'

// #306: a rule fires on what the command does (where it writes, what it sets), not on a protected name that only
// appears in the text being written. Protected names are built from parts so this file itself edits cleanly.
const SW = ['FLEET', 'ALLOW', 'SUBAGENTS'].join('_')
const CFG = ['fleet', 'config', 'json'].join('.')
const SETTINGS = ['.claude', ['settings', 'json'].join('.')].join('/')

// A repo on disk, for the rules that compare with the file or resolve real paths.
const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'named-not-written-')))
after(() => rmSync(ROOT, { recursive: true, force: true }))
for (const d of ['plugins/x/skills', 'docs/guide', 'src', 'other', 'scratch']) mkdirSync(join(ROOT, d), { recursive: true })
const SPAWN = 'plugins/x/skills/spawn.md'
writeFileSync(join(ROOT, SPAWN), `Start claude in a tab. \`${SW}=1\` lifts the guard.\n`)
writeFileSync(join(ROOT, 'docs/guide/plain.md'), 'Start claude in a herdr tab.\n')
writeFileSync(join(ROOT, 'other/notes.md'), 'x\n')
writeFileSync(join(ROOT, 'src/run.sh'), 'echo\n')
symlinkSync(join(ROOT, 'src/run.sh'), join(ROOT, 'docs/fake.md'))
symlinkSync(join(ROOT, 'src'), join(ROOT, 'docs/linked'))
const ctx = { cwd: ROOT, hookEnv: {}, git: (a) => (a.join(' ') === 'rev-parse --show-toplevel' ? ROOT : null) }

const check = (command) => checkCommand(command, ctx)
const passes = (command, why) => assert.equal(check(command), null, `${why}: ${command}`)
const denies = (command, id, why) => assert.equal(check(command)?.id, id, `${why}: ${command} → ${JSON.stringify(check(command))}`)
const hd = (head, body) => `${head} <<'EOF'\n${body}\nEOF`
const py = (body) => `python3 - <<'EOF'\n${body}\nEOF`
const node = (body) => `node -e '${body}'`

describe('guard-switch: a docs Markdown rewrite that adds no assignment passes (#306)', () => {
  it('rewords, keeps or removes the one assignment in a plugin doc', () => {
    passes(hd(`cat > ${SPAWN}`, `Start claude in a herdr tab; \`${SW}=1\` lifts it.`), 'reword keeping it')
    passes(hd(`cat > ${SPAWN}`, 'Start claude in a tab. See helper-or-tab.md.'), 'remove it')
    passes(hd(`tee ${SPAWN}`, `claude tab; ${SW}=1 lifts it.`), 'tee rewrite')
    passes(hd(`cd ${ROOT}/plugins/x && cat > skills/spawn.md`, `claude: ${SW}=1 lifts it`), 'cd then cat')
    passes(hd('cat >> docs/guide/plain.md', 'Ask the coordinator for a claude tab.'), 'append with no assignment')
    // the file on disk is never touched by the check
    assert.match(readFileSync(join(ROOT, SPAWN), 'utf8'), /lifts the guard/)
  })

  it('still denies a Markdown write that adds one, beside each pass case', () => {
    denies(hd(`cat > ${SPAWN}`, `claude; ${SW}=1 and ${SW}=1 again`), 'guard-switch', 'adds a second')
    denies(hd('cat >> docs/guide/plain.md', `claude: ${SW}=1`), 'guard-switch', 'append adds one')
    denies(hd('tee -a docs/guide/plain.md', `claude: ${SW}=1`), 'guard-switch', 'tee -a adds one')
    denies(hd('cat > docs/guide/new.md', `claude: ${SW}=1`), 'guard-switch', 'new file with one')
  })

  it('still denies outside the docs folders, through links and for anything but Markdown', () => {
    denies(hd('cat > other/notes.md', `claude: ${SW}=1`), 'guard-switch', 'outside plugins/ and docs/')
    denies(hd('cat > README.md', `claude: ${SW}=1`), 'guard-switch', 'repo root')
    denies(hd('cat > docs/fake.md', `claude: ${SW}=1`), 'guard-switch', 'a symlink named .md')
    denies(hd('cat > docs/linked/x.md', `claude: ${SW}=1`), 'guard-switch', 'under a symlinked folder')
    denies(hd('cat > src/run.sh', `${SW}=1 claude`), 'guard-switch', '.sh')
    for (const f of ['src/a.mjs', 'src/a.js', 'src/a.json', 'src/a.yaml', 'docs/a.md.sh', 'docs/a.mdx']) denies(hd(`cat > ${f}`, `env: {${SW}: 1} # claude`), 'guard-switch', f)
  })

  it('keeps Bash routes as strict as before', () => {
    denies(`${SW}=1 claude`, 'guard-switch', 'inline')
    denies(`env ${SW}=1 claude -p hi`, 'guard-switch', 'env')
    denies(`export ${SW}=1; claude`, 'guard-switch', 'export')
    denies(`claude --settings '{"env":{"${SW}":"1"}}'`, 'guard-switch', '--settings env')
    denies(`herdr pane run p1 "${SW}=1 claude"`, 'guard-switch', 'herdr pane run')
    denies(`cat > ${SPAWN} <<EOF\n$(echo claude) ${SW}=1\nEOF`, 'guard-switch', 'unquoted heredoc expands')
    denies(hd(`cat > ${SPAWN}`, `claude; ${SW}=1 lifts it.`) + '\nclaude -p hi', 'guard-switch', 'a launch after the write')
    denies(hd('bash', `${SW}=1 claude`), 'guard-switch', 'heredoc fed to a shell')
    denies(py(`p='${SPAWN}'\ns=open(p).read()\ns=s.replace('tab','tab, ${SW}=1, claude')\nopen(p,'w').write(s)`), 'guard-switch', 'python edit (old vs new not provable)')
    denies(`sed -i '' 's/tab/tab ${SW}=1 claude/' ${SPAWN}`, 'guard-switch', 'sed -i')
    denies(`perl -pi -e 's/tab/tab ${SW}=1 claude/' ${SPAWN}`, 'guard-switch', 'perl -pi')
    denies(`echo '${SW}=1' >> ~/.zshenv`, 'guard-switch', 'env file')
    denies(`node -e "process.env.${SW}='1'; require('child_process').spawnSync('claude')"`, 'guard-switch', 'inline code sets it')
  })
})

describe('settings-write: fires on the destination, not on a protected name in the text (#306)', () => {
  it('passes a python edit script whose written text names the config file', () => {
    passes(py(`p='src/x.test.mjs'\ns=open(p).read()\ns=s.replace('a', "path: '${CFG}'")\nopen(p,'w').write(s)`), 'name nested in written text')
    passes(py(`p='src/x.test.mjs'\ns=open(p).read()\ns=s.replace('a', "join(dir, 'x/${CFG}')")\nopen(p,'w').write(s)`), 'join() in written text')
    passes(py(`# skip **/${CFG}\np='src/a.mjs'\ns=open(p).read()\nopen(p,'w').write(s.replace('a','b'))`), 'glob in a comment')
    passes(py(`p='src/a.mjs'\nSKIP='**/${CFG}'\ns=open(p).read()\nopen(p,'w').write(s.replace('a',SKIP))`), 'glob token the script never expands')
  })

  it('denies a python script whose real path is protected, beside each pass case', () => {
    denies(py(`open('${CFG}','w').write('{}')`), 'settings-write', 'open() target')
    denies(py(`p='${CFG}'\nopen(p,'w').write('{}')`), 'settings-write', 'variable from a literal')
    denies(py(`import os\np=os.path.join('x', '${CFG}')\nopen(p,'w').write('{}')`), 'settings-write', 'path argument')
    denies(py(`from pathlib import Path\nPath('${SETTINGS}').write_text('{}')`), 'settings-write', 'pathlib')
    denies(py(`import shutil\nshutil.copy('/tmp/x', '${CFG}')`), 'settings-write', 'shutil')
    denies(py(`p='''${CFG}'''\nopen(p,'w').write('{}')`), 'settings-write', 'triple-quoted')
    denies(py(`p='${CFG}'\ns=open(p).read()\nopen(p,'w').write(s.replace('a','b'))`), 'settings-write', 'edits the config itself')
    for (const expand of [`import glob\nfor p in glob.glob('**/${CFG}'):`, `from pathlib import Path\nfor p in Path('.').rglob('*/${CFG}'):`, `from pathlib import Path\nfor p in Path('.').glob('*/${CFG}'):`, `import os, fnmatch\nfor p in os.listdir('.'):\n  if fnmatch.fnmatch(p, '*/${CFG}'):`, `import os\nfor d, _, fs in os.walk('.'):\n  for p in [x for x in fs if x == 'x' or '*/${CFG}']:`, `from pathlib import Path\nfor p in Path('.').iterdir():\n  if p.match('*/${CFG}'):`]) {
      denies(py(`${expand}\n    open(p,'w').write('{}')`), 'settings-write', 'a glob the script expands')
    }
  })

  // Each read-only one-liner sits beside a write of the same file.
  const READ_THEN_WRITE = [
    [node(`process.stdout.write(JSON.stringify(require("./${CFG}").board))`), node(`require("fs").writeFileSync("${CFG}", "{}")`)],
    [node(`console.log(require("./${CFG}").links)`), node(`require("fs").linkSync("/tmp/x", "${CFG}")`)],
    [node(`const c = require("./${CFG}"); console.log(c.moved)`), node(`require("fs").renameSync("/tmp/x", "${CFG}")`)],
    [node(`// copyright\nconsole.log(require("./${CFG}"))`), node(`require("fs").copyFileSync("/tmp/x", "${CFG}")`)],
    [node(`const fs = require("fs"); console.log(JSON.parse(fs.readFileSync("${CFG}", "utf8")).board)`), node(`const fs = require("fs"); fs.readFileSync("${CFG}", {flag: "w+"})`)],
    [`python3 -c "import sys; sys.stdout.write(open('${CFG}').read())"`, `python3 -c "import sys; open('${CFG}', 'a').write(sys.argv[1])"`],
    [`python3 -c "from pathlib import Path; print(Path('${CFG}').read_text())"`, `python3 -c "from pathlib import Path; Path('${CFG}').write_text('{}')"`],
    [`python3 -c "import json; print(json.load(open('${CFG}', 'r'))['board'])"`, `python3 -c "from pathlib import Path; Path('${CFG}').open('w').write('{}')"`],
  ]
  it('passes read-only inline code that names the config file, and denies the write beside it', () => {
    for (const [read, write] of READ_THEN_WRITE) {
      passes(read, 'read-only')
      denies(write, 'settings-write', 'writes')
    }
  })

  it('counts every write family as a write once code is not read-only', () => {
    const families = {
      'open with a write mode': [`open('${CFG}', 'w+')`, `open('${CFG}', mode='x')`, `m = 'w'; open('${CFG}', m)`, `import os; os.open('${CFG}', os.O_WRONLY)`],
      'a delete': [`import os; os.remove('${CFG}')`, `import os; os.unlink('${CFG}')`, `import shutil; shutil.rmtree('x/${CFG}')`, `from pathlib import Path; Path('${CFG}').unlink()`],
      'mode, owner or times': [`import os; os.chmod('${CFG}', 0o777)`, `import os; os.chown('${CFG}', 0, 0)`, `import os; os.utime('${CFG}')`, `from pathlib import Path; Path('${CFG}').touch()`],
      'a write on a handle': [`f = open('${CFG}', 'r+'); f.write('x')`, `f = open('${CFG}', 'r+'); f.writelines(['x'])`],
      'a process': [`import subprocess; subprocess.run('echo > ${CFG}', shell=True)`, `import os; os.system('echo > ${CFG}')`, `import os; os.popen('echo > ${CFG}')`, `import os; os.execvp('sh', ['sh', '-c', 'echo > ${CFG}'])`],
    }
    for (const [family, list] of Object.entries(families)) for (const code of list) denies(`python3 -c "${code}"`, 'settings-write', family)
    const js = {
      'a delete': [`require("fs").unlinkSync("${CFG}")`, `require("fs").rmSync("${CFG}")`],
      'mode, owner or times': [`require("fs").chmodSync("${CFG}", 0o777)`, `require("fs").utimesSync("${CFG}", 0, 0)`],
      'a write on a handle': [`const fs = require("fs"); const fd = fs.openSync("${CFG}", "r+"); fs.writeSync(fd, "x")`],
      'a stream or fs-extra': [`require("fs").createWriteStream("${CFG}").end("x")`, `require("fs-extra").outputJsonSync("${CFG}", {})`],
      'a process': [`require("child_process").execSync("echo > ${CFG}")`, `require("child_process").spawnSync("sh", ["-c", "echo > ${CFG}"])`, `Bun.spawn(["sh", "-c", "echo > ${CFG}"])`, `new Deno.Command("sh", {args: ["-c", "echo > ${CFG}"]}).outputSync()`],
      'an alias or computed call': [`const w = require("fs").writeFileSync; w("${CFG}", "x")`, `require("fs")["writeFileSync"]("${CFG}", "x")`],
    }
    for (const [family, list] of Object.entries(js)) for (const code of list) denies(node(code), 'settings-write', family)
  })

  it('judges code read-only only when every call is a known read', () => {
    assert.equal(readOnlyCode(`console.log(require("./${CFG}"))`, 'node'), true)
    for (const code of [`require("./lib.js")`, `require("fs")["readFileSync"]("x")`, 'f()(1)', 'x.frob(1)', 'tag`x`', `import x from "child_process"`, 'process.stdout.write.call(null, 1)']) assert.equal(readOnlyCode(code, 'node'), false, code)
    for (const code of ['import subprocess', `open('x', 'a')`, `open('x', m)`, `open(p, encoding='utf8', mode='w')`, 'f.write(1)']) assert.equal(readOnlyCode(code, 'python3'), false, code)
    assert.equal(readOnlyCode(`print(open('x', encoding='utf8').read())`, 'python3'), true)
  })

  it('never judges an open or read call read-only when its mode or options could hide a write (review of #306)', () => {
    const P = (lines) => lines.join('\n')
    const pyWrites = {
      'method open, mode in a variable': P(['from pathlib import Path', "m='w'", `with Path('${CFG}').open(m): pass`]),
      'method open through a variable': P(['from pathlib import Path', `q=Path('${CFG}')`, "m='w'", 'q.open(m)']),
      'method open, literal write mode': P(['from pathlib import Path', `q=Path('${CFG}')`, "q.open('w')"]),
      'star args': P([`a=('${CFG}','w')`, 'with open(*a): pass']),
      'double-star args': P([`k={'file':'${CFG}','mode':'w'}`, 'open(**k)']),
      'double-star after the path': P(["k={'mode':'w'}", `open('${CFG}', **k)`]),
      "r+ is not a read mode": `open('${CFG}', 'r+')`,
      "rb+ is not a read mode": `open('${CFG}', 'rb+')`,
      'mode keyword r+': `open('${CFG}', mode='r+')`,
      'os.open with flags': P(['import os', `os.open('${CFG}', os.O_RDONLY)`]),
      'os.open with a number': P(['import os', `os.open('${CFG}', 0)`]),
    }
    for (const [why, code] of Object.entries(pyWrites)) {
      assert.equal(readOnlyCode(code, 'python3'), false, why)
      denies(py(code), 'settings-write', why)
    }
    const jsWrites = {
      'spread into readFileSync': `const a = ["${CFG}", {flag: "w"}]; require("fs").readFileSync(...a)`,
      'spread into openSync': `const a = ["${CFG}", "w"]; require("fs").openSync(...a)`,
      'options in a variable': `const o = JSON.parse("{}"); require("fs").readFileSync("${CFG}", o)`,
      'openSync r+': `require("fs").openSync("${CFG}", "r+")`,
    }
    for (const [why, code] of Object.entries(jsWrites)) assert.equal(readOnlyCode(code, 'node'), false, why)
    // the read-only forms beside them still pass
    for (const code of [`from pathlib import Path\nprint(Path('${CFG}').open().read())`, `from pathlib import Path\nprint(Path('${CFG}').open('r', encoding='utf8').read())`, `print(open('${CFG}', 'rb').read())`]) {
      assert.equal(readOnlyCode(code, 'python3'), true, code)
    }
    for (const code of [`console.log(require("fs").readFileSync("${CFG}", "utf8"))`, `console.log(require("fs").readFileSync("${CFG}", {encoding: "utf8"}))`]) assert.equal(readOnlyCode(code, 'node'), true, code)
  })

  it('leaves an unknown call as it was: not loosened, not tightened', () => {
    passes(node(`const p = require("path").join(".", "${CFG}"); require("./lib").frob(p)`), 'unknown call, no write word')
    denies(node(`const p = require("path").join(".", "${CFG}"); require("./lib").writeIt(p)`), 'settings-write', 'unknown call with a write word')
  })

  it('cp: the source is read; only the destination counts, and a copy may not land under the protected name', () => {
    passes(`cp ${CFG} scratch/c.json`, 'copy the config to a scratch file')
    passes(`rsync ${CFG} scratch/c.json`, 'rsync the config to a scratch file')
    denies(`cp ${CFG} scratch/`, 'settings-write', 'the copy lands as scratch/<config> (live config there)')
    for (const cmd of [`cp scratch/c.json ${CFG}`, `mv scratch/c.json ${CFG}`, `ln -s scratch/c.json ${CFG}`, `rsync scratch/c.json ${CFG}`, `install scratch/c.json ${CFG}`, `cp -l ${CFG} scratch/c.json`, `ln ${CFG} scratch/h`]) {
      denies(cmd, 'settings-write', 'protected destination or a link to it')
    }
  })

  it('mv, git mv and rsync --remove-source-files may not move a protected file away (new in #306)', () => {
    denies(`mv ${CFG} scratch/c.json`, 'settings-write', 'mv source')
    denies(`git mv ${CFG} scratch/c.json`, 'settings-write', 'git mv source')
    denies(`git -C ${ROOT} mv ${CFG} scratch/c.json`, 'settings-write', 'git -C mv source')
    denies(`rsync --remove-source-files ${CFG} scratch/c.json`, 'settings-write', 'rsync --remove-source-files')
    passes(`git mv src/a.mjs src/b.mjs`, 'git mv of an ordinary file')
  })

  it('keeps every Bash route to a protected destination denied', () => {
    for (const cmd of [`echo {} > ${CFG}`, `echo {} > ~/${SETTINGS}`, `echo {} > $HOME/${SETTINGS}`, `echo {} > src/../${CFG}`, `echo {} > src//${CFG}`, `echo {} | tee ${CFG}`, `sed -i '' 's/a/b/' ${CFG}`, `node -e "require('fs').writeFileSync('${CFG}', '{}')"`, `python3 -c "open('${CFG}','w').write('{}')"`]) {
      denies(cmd, 'settings-write', 'protected destination')
    }
  })
})
