import { defineConfig } from '@playwright/test'
import production from './playwright.production.config'

export default defineConfig({
  ...production,
  retries: 0,
  webServer: [],
})
