import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { appConfigs } from '../tools/lib/app-tokens.mjs'
import { dopplerSettings, firstError, forbiddenConfig, isCI, LOCAL_FORBIDDEN_CONFIG, repoSettings } from '../tools/lib/env.mjs'

function tree(specs, settings) {
  const root = mkdtempSync(join(tmpdir(), 'app-tokens-'))
  writeFileSync(join(root, 'fleet.config.json'), JSON.stringify(settings))
  for (const [path, sources] of Object.entries(specs)) {
    mkdirSync(join(root, path), { recursive: true })
    writeFileSync(join(root, path, 'deploy.env.json'), JSON.stringify({ sources }))
  }
  return root
}

test('app tokens: configByStage/configByLane/config, never the own project, prod or a skipped spec', () => {
  const root = tree(
    {
      'apps/web': [
        { project: 'shared', configByLane: { prod: 'prd', dev: 'dev' } },
        { project: 'web', configByLane: { prod: 'prd', dev: 'dev' }, tokenEnv: 'DOPPLER_TOKEN_WEB' },
      ],
      'apps/api': [{ project: 'api', configByStage: { prod: 'prd', dev: 'dev' } }],
      'apps/sync': [{ project: 'sync-job', config: 'prd' }],
      'infra/core': [
        { project: 'shared', configByLane: { prod: 'prd', dev: 'dev-platform' } },
        { project: 'core', configByLane: { prod: 'prd', dev: 'dev' } },
      ],
      '.hidden/apps/x': [{ project: 'old', configByStage: { dev: 'dev' } }],
    },
    { doppler: { project: 'shared' } },
  )
  try {
    const names = appConfigs(root, { specFiles: ['deploy.env.json'], skipSpecsUsing: '^dev-platform' }).map((a) => a.name).sort()
    assert.deepEqual(names, ['DOPPLER_TOKEN_API_DEV', 'DOPPLER_TOKEN_WEB_DEV'])
    assert.deepEqual(appConfigs(root, {}), [], 'no specFiles: the step is off')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('forbidden configs: prod and platform built in, the repo can add names', () => {
  for (const c of ['prd', 'prd_hotfix', 'prod', 'production', 'dev-platform', 'dev_platform_x']) assert.ok(LOCAL_FORBIDDEN_CONFIG.test(c), c)
  for (const c of ['dev', 'dev_feat-x', 'dev-platformx', 'stg']) assert.ok(!LOCAL_FORBIDDEN_CONFIG.test(c), c)
  const re = forbiddenConfig({ doppler: { forbiddenConfigs: ['stg'] } })
  assert.ok(re.test('stg') && re.test('prd') && !re.test('dev'))
})

test('doppler settings from fleet.config.json, with defaults', () => {
  assert.deepEqual(
    { ...dopplerSettings({}), appTokens: null },
    { project: null, devConfig: 'dev', projects: [], workplace: null, appTokens: null, tokenLabel: 'local' },
  )
  const d = dopplerSettings({ doppler: { project: 'shared', devConfig: 'dev2', workplace: 'acme' } })
  assert.equal(d.project, 'shared')
  assert.equal(d.devConfig, 'dev2')
  assert.equal(d.workplace, 'acme')
  const root = mkdtempSync(join(tmpdir(), 'settings-'))
  try {
    mkdirSync(join(root, 'a', 'b'), { recursive: true })
    writeFileSync(join(root, 'fleet.config.json'), JSON.stringify({ doppler: { project: 'p' } }))
    assert.equal(repoSettings(join(root, 'a', 'b')).doppler.project, 'p')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('firstError skips the Doppler environment notice that hides the real error', () => {
  const stderr = 'Using DOPPLER_CONFIG_DIR from the environment. To disable this, use --no-read-env.\nDoppler Error: Could not find requested secret: NOPE\n'
  assert.equal(firstError(stderr), 'Doppler Error: Could not find requested secret: NOPE')
  assert.equal(firstError('Using DOPPLER_TOKEN from the environment\n\nUnable to authenticate\n'), 'Unable to authenticate')
  assert.equal(firstError('only line'), 'only line')
  assert.equal(firstError(''), '')
})

test('isCI needs GITHUB_ACTIONS and no agent harness; CI=true alone does not count', () => {
  assert.equal(isCI({ CI: 'true' }), false)
  assert.equal(isCI({ GITHUB_ACTIONS: 'true', CLAUDECODE: '1' }), false)
  assert.equal(isCI({ GITHUB_ACTIONS: 'true' }), true)
})
