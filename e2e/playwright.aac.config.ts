import { defineConfig } from '@playwright/test'

export default defineConfig({
  testMatch: 'aac-5-1.spec.ts',
  forbidOnly: !!process.env.CI,
  workers: 1,
  timeout: 60_000,
  reporter: 'list',
  projects: [
    { name: 'chrome', use: { channel: 'chrome' } },
    { name: 'msedge', use: { channel: 'msedge' } },
  ],
})
