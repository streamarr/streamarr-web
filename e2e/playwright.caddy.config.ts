import { defineConfig } from '@playwright/test'
import production from './playwright.production.config'

export default defineConfig({
  ...production,
  retries: 0,
  outputDir: 'test-results/caddy',
  use: { ...production.use, trace: 'retain-on-failure' },
  webServer: [],
})
