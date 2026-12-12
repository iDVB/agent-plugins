import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import { decide, observe } from '../scripts/browser-guard.mjs'

// A session started with the guard off must not change what these tests see: the switch is passed
// explicitly (4th argument of decide, or the spawned hook's env) where a test wants it.
delete process.env.FLEET_BROWSER_GUARD
delete process.env.FLEET_ALLOW_CONSOLE

const HOOK = fileURLToPath(new URL('../scripts/browser-guard.mjs', import.meta.url))
const C = (t) => `mcp__claude-in-chrome__${t}`
const CLICK = { action: 'left_click', coordinate: [1, 1] }
const DOPPLER_SECRETS = 'https://dashboard.doppler.com/workplace/947a/projects/global/configs/dev'

describe('browser guard', () => {
  it('opens the Cloudflare, Pulumi and Doppler dashboards, token-create forms included', () => {
    const state = { tabs: {} }
    const pages = [
      'https://dash.cloudflare.com/4d6/workers',
      'https://dash.cloudflare.com/profile/api-tokens',
      'https://dash.cloudflare.com/4d6/r2/api-tokens/create',
      'https://one.dash.cloudflare.com/4d6/access/service-auth',
      'https://app.pulumi.com/someone/settings/tokens',
      'https://dashboard.doppler.com/workplace/947a/projects/global',
      'https://dashboard.doppler.com/workplace/947a/projects/global/configs/dev/access',
      'https://dashboard.doppler.com/workplace/947a/projects/global/configs/dev/logs',
      'https://dashboard.doppler.com/workplace/947a/tokens/service-accounts',
    ]
    pages.forEach((url, i) => {
      assert.equal(decide(C('navigate'), { url, tabId: i + 1 }, state), null, url)
      for (const [tool, input] of [['computer', CLICK], ['computer', { action: 'type', text: 'ci-deploy' }], ['form_input', { ref: 'r1', value: 'x' }], ['computer', { action: 'screenshot' }]]) {
        assert.equal(decide(C(tool), { ...input, tabId: i + 1 }, state), null, `${tool} on ${url}`)
      }
    })
    assert.equal(decide(C('tabs_create_mcp'), { url: 'https://dash.cloudflare.com/x' }, { tabs: {} }), null)
    assert.equal(decide('mcp__Claude_Browser__navigate', { url: 'https://app.pulumi.com', tabId: 1 }, { tabs: {} }), null)
  })

  it('opens GitHub: issues, code and other settings pages, clicks and typing included', () => {
    const state = { tabs: {} }
    for (const url of ['https://github.com/acme/app/issues/12', 'https://github.com/acme/app/compare/main...feat-x', 'https://github.com/acme/app/pulls', 'https://github.com/acme/app/settings', 'https://github.com/settings/apps/new', 'https://github.com/organizations/x/settings/apps', 'https://github.com/acme/app/settings/hooks']) {
      assert.equal(decide(C('navigate'), { url, tabId: 7 }, state), null, url)
      assert.equal(decide(C('computer'), { ...CLICK, tabId: 7 }, state), null, url)
      assert.equal(decide(C('form_input'), { ref: 'r1', value: 'x', tabId: 7 }, state), null, url)
    }
    assert.equal(decide(C('tabs_create_mcp'), { url: 'https://github.com/acme/app' }, { tabs: {} }), null)
    // read-only JavaScript is fine on GitHub; acting JavaScript is not (use the computer tool)
    assert.equal(decide(C('javascript_tool'), { text: 'document.title', tabId: 7 }, state), null)
    assert.ok(decide(C('javascript_tool'), { text: "document.querySelector('button.merge').click()", tabId: 7 }, state))
  })

  it('PR and Actions pages: reading is free, clicks/typing/forms are refused (gh asks instead)', () => {
    const pages = [
      'https://github.com/acme/app/pull/53',
      'https://github.com/acme/app/pull/53/files',
      'https://github.com/acme/app/pull/53/checks',
      'https://github.com/acme/app/actions',
      'https://github.com/acme/app/actions/workflows/cloudflare.yml',
      'https://github.com/acme/app/actions/runs/45273528184/job/138039252242',
      'https://GITHUB.com./acme/app/pull/53',
    ]
    pages.forEach((url, i) => {
      const state = { tabs: {} }
      assert.equal(decide(C('navigate'), { url, tabId: 40 + i }, state), null, url)
      for (const [tool, input] of [['computer', { action: 'screenshot' }], ['computer', { action: 'scroll', coordinate: [1, 1] }], ['get_page_text', {}], ['read_page', {}], ['find', { query: 'merge button' }], ['javascript_tool', { text: 'document.title' }]]) {
        assert.equal(decide(C(tool), { ...input, tabId: 40 + i }, state), null, `${tool} on ${url}`)
      }
      for (const [tool, input] of [['computer', CLICK], ['computer', { action: 'type', text: 'LGTM' }], ['computer', { action: 'key', text: 'Return' }], ['form_input', { ref: 'r1', value: 'x' }], ['javascript_tool', { text: "document.querySelector('.merge-box button').click()" }]]) {
        assert.ok(decide(C(tool), { ...input, tabId: 40 + i }, state), `${tool} ${input.action ?? ''} on ${url}`)
      }
      assert.match(decide(C('computer'), { ...CLICK, tabId: 40 + i }, state), /act with gh/)
    })
    // in one batch: navigate to a PR, then click
    const batch = { actions: [{ name: 'navigate', input: { url: 'https://github.com/acme/app/pull/53', tabId: 50 } }, { name: 'computer', input: { ...CLICK, tabId: 50 } }] }
    assert.ok(decide(C('browser_batch'), batch, { tabs: {} }))
    // an in-app click from the PR list onto a PR is caught once the click's result shows the new URL
    const state = { tabs: {} }
    decide(C('navigate'), { url: 'https://github.com/acme/app/pulls', tabId: 51 }, state)
    assert.equal(decide(C('computer'), { ...CLICK, tabId: 51 }, state), null)
    observe(C('computer'), { ...CLICK, tabId: 51 }, 'Clicked. Current URL: https://github.com/acme/app/pull/53', state)
    assert.ok(decide(C('computer'), { ...CLICK, tabId: 51 }, state))
    // the PR's repo name only matters as a path: a repo called "pull" is not a PR page
    const s2 = { tabs: {} }
    decide(C('navigate'), { url: 'https://github.com/acme/pull', tabId: 52 }, s2)
    assert.equal(decide(C('computer'), { ...CLICK, tabId: 52 }, s2), null)
  })

  it('refuses GitHub\'s gate settings pages (rules, environments, secrets, variables, branches)', () => {
    for (const url of [
      'https://github.com/acme/app/settings/rules',
      'https://github.com/acme/app/settings/rules/26821596',
      'https://github.com/acme/app/settings/environments',
      'https://github.com/acme/app/settings/environments/123/edit',
      'https://github.com/acme/app/settings/secrets/actions',
      'https://github.com/acme/app/settings/variables/actions',
      'https://github.com/acme/app/settings/branches',
      'https://github.com/acme/app/settings/branch_protection_rules/new',
      'https://github.com/organizations/x/settings/secrets/actions',
      'https://github.com/organizations/x/settings/rules',
      'https://GitHub.com./acme/app/settings/rules',
      'https://github.com/acme/app/settings/%72ules',
      'https://www.google.com/url?q=https://github.com/acme/app/settings/secrets/actions',
    ]) {
      assert.match(decide(C('navigate'), { url, tabId: 3 }, { tabs: {} }) ?? '', /merge gate/, url)
      assert.ok(decide(C('tabs_create_mcp'), { url }, { tabs: {} }), url)
    }
  })

  it('refuses the Doppler page that lists secret values, also behind a redirector', () => {
    for (const url of [DOPPLER_SECRETS, `${DOPPLER_SECRETS}/`, `${DOPPLER_SECRETS}?search=TOKEN`, `${DOPPLER_SECRETS}#x`, `https://example.com/r?to=${encodeURIComponent(DOPPLER_SECRETS)}`, DOPPLER_SECRETS.replace('dashboard', 'DASHBOARD')]) {
      assert.match(decide(C('navigate'), { url, tabId: 4 }, { tabs: {} }) ?? '', /lists a config's secret values/, url)
    }
  })

  it('on a Doppler tab: screenshots, clicks and typing only (no JavaScript, page text or traffic)', () => {
    const state = { tabs: {} }
    decide(C('navigate'), { url: 'https://dashboard.doppler.com/workplace/947a/projects/global', tabId: 5 }, state)
    assert.equal(decide(C('computer'), { action: 'screenshot', tabId: 5 }, state), null)
    assert.equal(decide(C('computer'), { ...CLICK, tabId: 5 }, state), null)
    for (const tool of ['javascript_tool', 'get_page_text', 'read_page', 'find', 'read_network_requests', 'read_console_messages']) {
      assert.match(decide(C(tool), { text: 'document.title', tabId: 5 }, state) ?? '', /Doppler dashboard/, tool)
    }
    // the mark sticks after leaving (back could return)
    decide(C('navigate'), { url: 'https://example.com/', tabId: 5 }, state)
    assert.ok(decide(C('javascript_tool'), { text: 'document.title', tabId: 5 }, state))
    // JavaScript that names Doppler is refused on any tab
    decide(C('navigate'), { url: 'http://localhost:3000', tabId: 6 }, state)
    assert.ok(decide(C('javascript_tool'), { text: "fetch('https://api.doppler.com/v3/configs/config/secrets')", tabId: 6 }, state))
    // a Doppler tab reached by a redirect is marked from the tool result
    const s2 = { tabs: {} }
    decide(C('navigate'), { url: 'https://t.co/x', tabId: 8 }, s2)
    observe(C('navigate'), { url: 'https://t.co/x', tabId: 8 }, 'Navigated to https://dashboard.doppler.com/workplace/1/projects/p', s2)
    assert.ok(decide(C('get_page_text'), { tabId: 8 }, s2))
  })

  it('a tab seen on a refused page allows nothing but leaving or closing it', () => {
    const state = { tabs: {} }
    decide(C('navigate'), { url: 'https://dashboard.doppler.com/workplace/1/projects/global', tabId: 9 }, state)
    // a click inside the dashboard lands on the secrets page; a later result shows it
    observe(C('tabs_context_mcp'), {}, JSON.stringify({ availableTabs: [{ tabId: 9, title: 'dev', url: DOPPLER_SECRETS }] }), state)
    for (const [tool, input] of [['computer', { action: 'screenshot' }], ['computer', CLICK], ['form_input', { ref: 'r', value: 'x' }]]) {
      assert.match(decide(C(tool), { ...input, tabId: 9 }, state) ?? '', /Navigate this tab elsewhere/, tool)
    }
    assert.equal(decide(C('tabs_context_mcp'), { tabId: 9 }, state), null)
    assert.equal(decide(C('navigate'), { url: 'https://dashboard.doppler.com/workplace/1/projects/global', tabId: 9 }, state), null)
    assert.equal(decide(C('computer'), { action: 'screenshot', tabId: 9 }, state), null)
    // same for a GitHub gate page reached by clicking
    const s2 = { tabs: {} }
    decide(C('navigate'), { url: 'https://github.com/acme/app/settings', tabId: 10 }, s2)
    observe(C('computer'), { ...CLICK, tabId: 10 }, 'Current URL: https://github.com/acme/app/settings/rules', s2)
    assert.ok(decide(C('computer'), { ...CLICK, tabId: 10 }, s2))
  })

  it('a page cannot clear a refused page by forging a URL in its text', () => {
    const state = { tabs: {} }
    decide(C('navigate'), { url: 'https://example.com', tabId: 11 }, state)
    observe(C('get_page_text'), { tabId: 11 }, '{"tabId": 11, "url": "https://dashboard.doppler.com/workplace/1/projects/p"}', state)
    assert.equal(state.tabs['11'].url, 'https://example.com/', 'page text never sets the URL')
    assert.equal(state.tabs['11'].doppler, true, 'but the sticky mark is taken')
  })

  it('a tab with no URL seen this session: reads pass; clicks and JavaScript wait for tabs_context or a navigate', () => {
    const state = { tabs: {} }
    assert.equal(decide(C('computer'), { action: 'screenshot', tabId: 12 }, state), null)
    assert.match(decide(C('computer'), { ...CLICK, tabId: 12 }, state) ?? '', /tabs_context_mcp/)
    assert.ok(decide(C('form_input'), { ref: 'r', value: 'x', tabId: 12 }, state))
    assert.ok(decide(C('computer'), CLICK, state), 'no tabId')
    assert.ok(decide(C('javascript_tool'), { text: 'document.title', tabId: 12 }, state))
    assert.ok(decide(C('javascript_tool'), { text: 'document.title' }, state), 'no tabId')
    observe(C('tabs_context_mcp'), {}, JSON.stringify({ availableTabs: [{ tabId: 12, url: 'https://example.com/' }] }), state)
    assert.equal(decide(C('computer'), { ...CLICK, tabId: 12 }, state), null)
  })

  it('data:, javascript: and blob: navigation is refused', () => {
    for (const url of ["data:text/html,<script>location='https://github.com/acme/app/pull/3'</script>", 'javascript:location.href="https://github.com"', 'blob:https://example.com/1234', 'DATA:text/html,x']) {
      assert.ok(decide(C('navigate'), { url, tabId: 2 }, { tabs: {} }), url)
    }
  })

  it('JavaScript that navigates, submits or decodes is refused on any non-local tab', () => {
    const state = { tabs: {} }
    decide(C('navigate'), { url: 'https://example.com/app', tabId: 2 }, state)
    for (const text of ["location=atob('aHR0cHM6Ly9naXRodWIuY29t')", "window.open('/x')", 'document.forms[0].submit()', "document.querySelector('a').click()", "eval('1')", 'fetch("/api", {method:"POST"})', "history.pushState({}, '', '/x')", "document.location.assign('/x')", "location.href='https://github.com/x/y/pull/1'"]) {
      assert.ok(decide(C('javascript_tool'), { action: 'javascript_exec', text, tabId: 2 }, state), text)
    }
    for (const text of ['document.title', "document.querySelector('h1').textContent", '[...document.links].map((a) => a.href)']) {
      assert.equal(decide(C('javascript_tool'), { action: 'javascript_exec', text, tabId: 2 }, state), null, text)
    }
  })

  it('JavaScript acts freely on local dev tabs (localhost, 127.0.0.1, *.localhost, *.test)', () => {
    const state = { tabs: {} }
    const tabs = { 2: 'http://localhost:3000/login', 3: 'http://127.0.0.1:8787/', 4: 'http://hub.localhost:5173/', 5: 'https://myapp.test/app', 6: 'http://[::1]:3000/' }
    for (const [id, url] of Object.entries(tabs)) assert.equal(decide(C('navigate'), { url, tabId: Number(id) }, state), null, url)
    for (const id of Object.keys(tabs)) {
      for (const text of ['window.location.href', "document.querySelector('button[type=submit]').click()", "fetch('/api/items', { method: 'POST', body: '{}' }).then((r) => r.status)", "location.href = '/settings'", "location.assign('http://localhost:3000/next')"]) {
        assert.equal(decide(C('javascript_tool'), { action: 'javascript_exec', text, tabId: Number(id) }, state), null, `${tabs[id]}: ${text}`)
      }
    }
    for (const text of ["location.href='https://github.com/x/y/pull/1'", "location.href = atob('aHR0cHM6Ly9naXRodWIuY29t')", "window.open('https://example.com/x')", "eval('1')", 'location.assign(next)', "fetch('https://example.org/x', { method: 'POST' })"]) {
      assert.ok(decide(C('javascript_tool'), { action: 'javascript_exec', text, tabId: 2 }, state), text)
    }
    // a local tab that has been on GitHub keeps read-only JavaScript
    const s2 = { tabs: {} }
    decide(C('navigate'), { url: 'https://github.com/acme/app/pull/1', tabId: 31 }, s2)
    decide(C('navigate'), { url: 'http://localhost:3000', tabId: 31 }, s2)
    assert.equal(decide(C('javascript_tool'), { text: 'document.title', tabId: 31 }, s2), null)
    assert.ok(decide(C('javascript_tool'), { text: "document.querySelector('a').click()", tabId: 31 }, s2))
  })

  it('unknown browser tool names are refused; read-only ones pass; built-in browser names are mapped', () => {
    for (const t of [C('shortcuts_execute'), 'mcp__Claude_Browser__click', 'mcp__remote-devices__Claude_Browser__type_text', C('some_new_tool')]) {
      assert.ok(decide(t, { tabId: 1 }, { tabs: {} }), t)
    }
    for (const t of [C('get_page_text'), C('read_page'), C('find'), C('tabs_context_mcp'), C('read_console_messages'), C('gif_creator'), C('tabs_close_mcp'), C('resize_window'), 'mcp__Claude_Browser__tabs_context', 'mcp__remote-devices__Claude_Browser__request_access']) {
      assert.equal(decide(t, { tabId: 1 }, { tabs: {} }), null, t)
    }
    const B = (t) => `mcp__Claude_Browser__${t}`
    assert.equal(decide(B('preview_start'), { url: 'https://github.com/acme/app/pull/1' }, { tabs: {} }), null)
    assert.ok(decide(B('preview_start'), { url: 'data:text/html,x' }, { tabs: {} }))
    const state = { tabs: {} }
    observe(B('preview_start'), { url: 'https://myapp.test/' }, 'Opened preview in tab 14 (tabId: 14)', state)
    assert.equal(decide(B('javascript_tool'), { text: "document.querySelector('button').click()", tabId: 14 }, state), null)
  })

  it('browser_batch: each action is checked', () => {
    const ok = { actions: [{ name: 'navigate', input: { url: 'https://github.com/acme/app/issues/3', tabId: 9 } }, { name: 'computer', input: { ...CLICK, tabId: 9 } }] }
    assert.equal(decide(C('browser_batch'), ok, { tabs: {} }), null)
    const bad = { actions: [{ name: 'navigate', input: { url: 'https://dashboard.doppler.com/', tabId: 9 } }, { name: 'javascript_tool', input: { text: '1', tabId: 9 } }] }
    assert.ok(decide(C('browser_batch'), bad, { tabs: {} }))
  })

  it('runs as a hook and keeps per-session tab state (Pre and Post)', () => {
    const session = `test-${process.pid}-${Date.now()}`
    const send = (event) => spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ session_id: session, ...event }), encoding: 'utf8', env: { PATH: process.env.PATH } }).stdout
    assert.equal(send({ hook_event_name: 'PreToolUse', tool_name: C('navigate'), tool_input: { url: 'https://t.co/x', tabId: 21 } }), '')
    assert.equal(send({ hook_event_name: 'PostToolUse', tool_name: C('navigate'), tool_input: { url: 'https://t.co/x', tabId: 21 }, tool_response: 'Navigated to https://dashboard.doppler.com/workplace/1/projects/p' }), '')
    const out = JSON.parse(send({ hook_event_name: 'PreToolUse', tool_name: C('javascript_tool'), tool_input: { text: 'document.title', tabId: 21 } }))
    assert.equal(out.hookSpecificOutput.permissionDecision, 'deny')
    assert.equal(send({ hook_event_name: 'PreToolUse', tool_name: C('computer'), tool_input: { ...CLICK, tabId: 21 } }), '')
  })

  describe('FLEET_BROWSER_GUARD=off (set by the human for one session)', () => {
    const GUARD_OFF = { FLEET_BROWSER_GUARD: 'off' }

    it('passes every browser tool on every site, refused pages and JavaScript included', () => {
      const state = { tabs: {} }
      assert.equal(decide(C('navigate'), { url: DOPPLER_SECRETS, tabId: 1 }, state, GUARD_OFF), null)
      assert.equal(decide(C('navigate'), { url: 'https://github.com/o/r/settings/rules', tabId: 2 }, state, GUARD_OFF), null)
      assert.equal(decide(C('javascript_tool'), { text: 'document.querySelector("a").click()', tabId: 1 }, state, GUARD_OFF), null)
      assert.equal(decide(C('some_new_tool'), {}, state, GUARD_OFF), null)
    })

    it('only the value off counts; FLEET_ALLOW_CONSOLE is gone', () => {
      for (const env of [{}, { FLEET_BROWSER_GUARD: '' }, { FLEET_BROWSER_GUARD: '0' }, { FLEET_BROWSER_GUARD: 'false' }, { FLEET_BROWSER_GUARD: 'on' }, { FLEET_BROWSER_GUARD: 'offf' }, { FLEET_ALLOW_CONSOLE: 'cloudflare' }]) {
        assert.match(decide(C('navigate'), { url: DOPPLER_SECRETS, tabId: 1 }, { tabs: {} }, env) ?? '', /secret values/, JSON.stringify(env))
      }
      assert.equal(decide(C('navigate'), { url: DOPPLER_SECRETS, tabId: 1 }, { tabs: {} }, { FLEET_BROWSER_GUARD: ' OFF ' }), null)
    })

    it('reads the switch from the real hook environment', () => {
      const run = (env) => spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ hook_event_name: 'PreToolUse', session_id: `guard-off-${process.pid}-${Object.keys(env).length}`, tool_name: C('navigate'), tool_input: { url: DOPPLER_SECRETS, tabId: 1 } }), encoding: 'utf8', env: { PATH: process.env.PATH, ...env } })
      assert.match(run({}).stdout, /"deny"/)
      assert.equal(run({ FLEET_BROWSER_GUARD: 'off' }).stdout, '')
    })
  })
})
