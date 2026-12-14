import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { checkCommand, pythonFileOnly } from '../secret-guard/lib/agent-guard.mjs'

// #268: an edit script's strings are the source text it writes, not calls it makes.
const CWD = '/repo/plugins/x'
const check = (command) => checkCommand(command, { cwd: CWD, hookEnv: {} })
const py = (body) => `python3 - <<'EOF'\n${body}\nEOF`

// The three shapes from the card: a GraphQL mutation, REST writes, and prose naming the guard config.
const GQL_EDIT = `p='lib/github.mjs'
s=open(p).read()
def rep(a,b):
    global s
    assert a in s, a[:60]
    s=s.replace(a,b,1)
rep('''const ADD_ITEM =''','''const CREATE_FIELD = \`mutation($p:ID!,$n:String!){createProjectV2Field(input:{projectId:$p,dataType:SINGLE_SELECT,name:$n}){projectV2Field{... on ProjectV2SingleSelectField{id}}}}\`
const ADD_ITEM =''')
rep('''    async boards(owner) {''','''    async createField(project, name) {
      const data = await projectWrite.graphql(CREATE_FIELD, { p: project.id, n: name })
      return data.createProjectV2Field.projectV2Field
    },

    async boards(owner) {''')
open(p,'w').write(s)`
const REST_EDIT = `p='lib/github.mjs'
s=open(p).read()
a='''    async comment(repo, number, body) {'''
assert a in s
s=s.replace(a,'''    async putFile(repo, { branch, filePath, base64, message }) {
      const route = \`/repos/\${repo}/contents/\${filePath}\`
      return write.rest('PUT', route, { message, content: base64, branch })
    },
    async createIssue(repo, { title, milestone }) {
      return write.rest('POST', \`/repos/\${repo}/issues\`, { title, milestone })
    },
    async setRuleset(repo) {
      return write.rest('PUT', \`/repos/\${repo}/rulesets/1\`, {})
    },
'''+a,1)
open(p,'w').write(s)`
const PROSE_EDIT = `p='tools/secret.mjs'; s=open(p).read()
s=s.replace('// reads fleet.config.json', '// reads fleet.config.json, then the user config')
s=s.replace("see .claude/settings.json docs", "see the settings docs")
open(p,'w').write(s)`

describe('python edit scripts are judged by what they do, not the text they write (#268)', () => {
  it('passes the three card cases: a GraphQL mutation, REST writes, prose naming the guard config', () => {
    for (const body of [GQL_EDIT, REST_EDIT, PROSE_EDIT]) assert.equal(check(py(body)), null, body.slice(0, 60))
    assert.equal(check(`cd /repo && ${py(GQL_EDIT)}\necho ok`), null)
    assert.equal(check(`python3 -c "${PROSE_EDIT.replace(/"/g, '\\"')}"`), null)
  })

  it('a plain heredoc into a file still passes', () => {
    assert.equal(check(`cat > lib/filters.mjs <<'EOF'\nawait write.rest('PUT', \`/repos/\${r}/rulesets/1\`, {})\nEOF`), null)
  })

  it('still scans python that can run a process or reach the network', () => {
    for (const head of ['import subprocess', 'import urllib.request', 'from http import client', 'import os; os.system("true")', 'import importlib', 'x = __import__("os")', 'eval("1")', 'import requests']) {
      assert.equal(check(py(`${head}\n${REST_EDIT}`))?.id, 'code-github-write', head)
    }
    assert.equal(check(py(`import subprocess\n${GQL_EDIT}`))?.id, 'code-github-write')
  })

  it('still scans python with an f-string (it runs code) or an unterminated string', () => {
    assert.equal(check(py(`x = f"{1}"\n${REST_EDIT}`))?.id, 'code-github-write')
    assert.equal(pythonFileOnly(`s = 'open`), false)
  })

  it('still refuses a protected file an edit script writes', () => {
    assert.equal(check(py(`open('fleet.config.json','w').write('{}')`))?.id, 'settings-write')
    assert.equal(check(py(`open('../x/fleet.config.json','w').write('{}')`))?.id, 'settings-write')
    assert.equal(check(py(`open('/h/x/.claude/settings.json','a').write('{}')`))?.id, 'settings-write')
    assert.equal(check(py(`open('a b/../.git/config','a').write('[x]')`))?.id, 'git-config-write')
  })

  it('still scans a heredoc fed to node or sh', () => {
    const js = "fetch('https://api.github.com/repos/o/r/rulesets', { method: 'PUT' })"
    assert.equal(check(`node <<'EOF'\n${js}\nEOF`)?.id, 'code-github-write')
    assert.equal(check(`cat <<'EOF' | node\n${js}\nEOF`)?.id, 'code-github-write')
    assert.equal(check(`node - <<'EOF'\nconst q = 'mutation { updateRef(input:{}) { ref } }' // graphql\nEOF`)?.id, 'code-github-write')
    assert.equal(check("sh <<'EOF'\ngh api -X PUT repos/o/r/rulesets/1\nEOF")?.id, 'gh-api-write')
    assert.equal(check("bash <<'EOF'\ngh api -X PUT repos/o/r/rulesets/1\nEOF")?.id, 'gh-api-write')
  })

  it('pythonFileOnly: strings and comments are stripped before the capability check', () => {
    assert.equal(pythonFileOnly("import re, json\ns = 'subprocess.run(x)'  # urllib in a comment\nopen('a','w').write(s)"), true)
    assert.equal(pythonFileOnly('s = """import socket\nsocket.socket()"""'), true)
    assert.equal(pythonFileOnly("import re as r\nfrom os.path import join"), true)
    assert.equal(pythonFileOnly('import socket'), false)
    assert.equal(pythonFileOnly('from subprocess import run'), false)
    assert.equal(pythonFileOnly("import os\nos.popen('x')"), false)
    assert.equal(pythonFileOnly("getattr(__builtins__, 'ex' + 'ec')('1')"), false)
  })
})
