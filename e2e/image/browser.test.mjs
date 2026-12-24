import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { serve, stub } from './container.mjs'

test('only the failed Caddy case keeps a trace across zero-retry image and deployment runs', (t) => {
  const cwd = fs.mkdtempSync(join(tmpdir(), 'caddy-traces-'))
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }))
  fs.symlinkSync(resolve('node_modules'), join(cwd, 'node_modules'))
  fs.mkdirSync(join(cwd, 'e2e'))
  for (const file of [
    'playwright.config.ts',
    'e2e/ports.ts',
    'e2e/playwright.production.config.ts',
    'e2e/playwright.caddy.config.ts',
    'e2e/playwright.deployment.config.ts',
  ])
    fs.copyFileSync(file, join(cwd, file))
  fs.writeFileSync(
    join(cwd, 'e2e/example.production.ts'),
    `import { test, expect } from '@playwright/test'
     test('pass', async ({ page }) => { await page.setContent('ok') })
     test('fail', async ({ page }) => { expect(await page.title()).toBe('synthetic') })`,
  )
  const run = (suite, ...args) => {
    const env = { ...process.env, DEPLOYMENT_ORIGIN: 'https://viewer.example' }
    const result = spawnSync(
      'node_modules/.bin/playwright',
      ['test', '-c', `e2e/playwright.${suite}.config.ts`, '--reporter=json', ...args],
      { cwd, env, encoding: 'utf8', timeout: 60_000 },
    )
    assert.equal(result.status, 1, result.stderr)
    const { config, stats } = JSON.parse(result.stdout)
    assert.equal(config.projects[0].retries, 0)
    assert.equal(stats.expected, 1)
    assert.equal(stats.unexpected, 1)
  }
  run('caddy', '--project=chromium')
  const traces = fs.globSync('e2e/test-results/caddy/*/trace.zip', { cwd })
  assert.equal(traces.length, 1)
  assert.match(traces[0], /-fail-/)
  fs.renameSync(join(cwd, 'e2e/example.production.ts'), join(cwd, 'e2e/example.deployment.ts'))
  run('deployment')
  assert.deepEqual(fs.globSync('**/trace.zip', { cwd }), traces)
})

test('the deployment runner rejects HTTP and non-root URLs before visiting the origin', () => {
  for (const origin of ['http://viewer.example', 'https://viewer.example/path']) {
    const result = spawnSync(
      'node_modules/.bin/playwright',
      ['test', '-c', 'e2e/playwright.deployment.config.ts', '--list'],
      { encoding: 'utf8', env: { ...process.env, DEPLOYMENT_ORIGIN: origin } },
    )
    assert.equal(result.status, 1, origin)
    assert.match(
      result.stderr,
      /Set DEPLOYMENT_ORIGIN to the root of a disposable HTTPS deployment/,
    )
  }
})

test('the production browser checks pass through the image and its API proxy', async (t) => {
  const { args, port } = stub(t)
  const { origin } = await serve(t, { mode: 'http', args })
  const result = spawnSync(
    'node_modules/.bin/playwright',
    ['test', '-c', 'e2e/playwright.caddy.config.ts', '--project=chromium'],
    {
      stdio: 'inherit',
      env: { ...process.env, IMAGE_APP_PORT: new URL(origin).port, IMAGE_STUB_PORT: port },
    },
  )
  assert.ifError(result.error)
  assert.equal(result.status, 0, 'The production Chromium suite must pass through Caddy')
})
