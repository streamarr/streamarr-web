import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { serve, stub } from './container.mjs'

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
