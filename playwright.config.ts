import { defineConfig, devices } from '@playwright/test'
import { APP_PORT, STUB_PORT, STUB_URL } from './e2e/ports'

// Runs against vite dev on purpose: service-worker scope and proxy wiring differ from the build.
const baseURL = `http://localhost:${APP_PORT}`

const SEPARATE_RUNS = ['audio-end.spec.ts', 'aac-5-1.spec.ts']

const CAPABILITY_SPECS = [
  'decoding-info-channels.spec.ts',
  'output-channels.spec.ts',
  'hdr-declaration.spec.ts',
  'seven-one-channel-order.spec.ts',
  'direct-play.spec.ts',
  'subtitle-extraction.spec.ts',
  'subtitles.spec.ts',
  'subtitle-layer.spec.ts',
]

export default defineConfig({
  testDir: './e2e',
  // The helpers' *.test.ts files are Vitest unit tests.
  testMatch: '**/*.spec.ts',
  // Separate runs need generated audio-end fixtures or branded browsers for AAC 5.1.
  testIgnore: SEPARATE_RUNS,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  reporter: process.env.CI ? [['github'], ['html', { open: 'never' }], ['list']] : 'list',
  fullyParallel: false,
  // The stub's mode is process-global, so specs cannot run concurrently.
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  use: {
    baseURL,
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
  },
  projects: [
    // Chromium plays HLS through MediaSource, never in the element.
    {
      name: 'chromium',
      testIgnore: [...SEPARATE_RUNS, 'native-hls-restart.spec.ts'],
      use: { ...devices['Desktop Chrome'] },
    },
    // Firefox and WebKit run only the capability, direct-play, subtitle and subtitle layer specs,
    // whose browser answers differ by engine. Firefox also runs the library card highlight: it
    // leaves a focused card that is partly in view where it is, and paints outlines differently.
    {
      name: 'firefox',
      testMatch: [...CAPABILITY_SPECS, 'library-card-highlight.spec.ts'],
      use: { ...devices['Desktop Firefox'] },
    },
    // WebKit also plays HLS in the element, as Safari does on an iPhone, through its restarts.
    {
      name: 'webkit',
      testMatch: [...CAPABILITY_SPECS, 'native-hls-restart.spec.ts'],
      use: { ...devices['Desktop Safari'] },
    },
    // Branded Chrome is a separate build from Playwright's Chromium, with its own codecs.
    {
      name: 'chrome',
      testMatch: 'seven-one-channel-order.spec.ts',
      use: { ...devices['Desktop Chrome'], channel: 'chrome' },
    },
  ],
  webServer: [
    {
      name: 'stub-api',
      command: 'node e2e/stub-server.mjs',
      port: STUB_PORT,
      env: { STUB_PORT: String(STUB_PORT) },
      reuseExistingServer: false,
      stdout: 'pipe',
      timeout: 120_000,
    },
    {
      name: 'vite-dev',
      command: `npm run dev -- --port ${APP_PORT} --strictPort`,
      url: baseURL,
      env: { STREAMARR_API_TARGET: STUB_URL },
      reuseExistingServer: false,
      timeout: 120_000,
    },
  ],
})
