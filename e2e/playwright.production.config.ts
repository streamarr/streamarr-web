import { defineConfig, devices } from '@playwright/test'
import base from '../playwright.config'
import { APP_PORT } from './ports'

const [stub, dev] = Array.isArray(base.webServer) ? base.webServer : []

export default defineConfig({
  ...base,
  testDir: '.',
  testMatch: [
    '**/*.production.ts',
    'appearance.spec.ts',
    'live-status-proxy.spec.ts',
    'session-renewal.spec.ts',
    'subtitle-layer.spec.ts',
  ],
  projects: [
    { name: 'chromium', use: devices['Desktop Chrome'] },
    // Playwright Firefox loses the controller when the worker passes a navigation through.
    // https://github.com/microsoft/playwright/issues/37012. First-page renewal still runs.
    { name: 'firefox', use: devices['Desktop Firefox'], grepInvert: /@worker-navigation/ },
    { name: 'webkit', use: devices['Desktop Safari'] },
  ],
  webServer: [
    { ...stub, cwd: process.cwd() },
    {
      ...dev,
      name: 'production bundle',
      timeout: 300_000,
      cwd: process.cwd(),
      command: `npm run build && npx vite preview --port ${APP_PORT} --strictPort`,
    },
  ],
})
