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
    // Firefox also fails the expired-session replay without a policy on the production bundle.
    { name: 'firefox', use: devices['Desktop Firefox'], testIgnore: 'session-renewal.spec.ts' },
    { name: 'webkit', use: devices['Desktop Safari'] },
  ],
  webServer: [
    { ...stub, cwd: process.cwd() },
    {
      ...dev,
      name: 'production bundle',
      cwd: process.cwd(),
      command: `npm run build && npx vite preview --port ${APP_PORT} --strictPort`,
    },
  ],
})
