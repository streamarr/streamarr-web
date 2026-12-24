import { defineConfig } from '@playwright/test'

const target = new URL(process.env.DEPLOYMENT_ORIGIN ?? '')
if (target.protocol !== 'https:' || target.href !== target.origin + '/') {
  throw new Error('Set DEPLOYMENT_ORIGIN to the root of a disposable HTTPS deployment')
}

export default defineConfig({
  testDir: '.',
  testMatch: '**/*.deployment.ts',
  workers: 1,
  retries: 0,
  forbidOnly: true,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  reporter: 'list',
  use: {
    baseURL: target.origin,
    browserName: 'chromium',
    actionTimeout: 15_000,
    trace: 'off',
    screenshot: 'off',
  },
})
