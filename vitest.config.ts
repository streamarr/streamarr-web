import { defineConfig } from 'vitest/config'

// Only the session core is gated: renewal and the subscription socket that renews through it. The
// rest of src/ is reported, not enforced.
const renewalCoreThresholds = { statements: 95, branches: 95, functions: 95, lines: 95 }

export default defineConfig({
  test: {
    // Unit tests only, including those of the browser specs' helpers and the lint rules: the
    // Playwright specs under e2e/ run through their own runner.
    include: ['src/**/*.test.{ts,tsx}', 'e2e/**/*.test.ts', 'eslint-rules/**/*.test.ts'],
    environment: 'jsdom',
    environmentOptions: {
      jsdom: {
        url: 'https://streamarr.test/',
      },
    },
    // Globals are what let @testing-library/react register its afterEach cleanup automatically.
    globals: true,
    restoreMocks: true,
    unstubGlobals: true,
    unstubEnvs: true,
    setupFiles: ['./vitest.setup.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.{ts,tsx}', 'eslint-rules/**/*.ts'],
      exclude: [
        'src/test/**',
        'src/graphql/generated/**',
        'src/api/generated/**',
        'src/routeTree.gen.ts',
        'src/main.tsx',
        'src/sw/sw.ts',
        'src/auth/renewal-worker.ts',
        // JASSUB needs a worker, OffscreenCanvas and WebAssembly, which jsdom lacks; the browser
        // spec e2e/subtitle-layer.spec.ts drives it.
        'src/streaming/jassubSubtitleLayer.ts',
      ],
      reporter: ['text', 'json-summary', 'lcov'],
      thresholds: {
        perFile: true,
        'src/auth/renewal{Bridge,Protocol,Scheduler,SharedWorker}.ts': renewalCoreThresholds,
        'src/sw/{decisions,sessionRenewal,worker}.ts': renewalCoreThresholds,
        'src/graphql/{revalidation,subscriptionTransport}.ts': renewalCoreThresholds,
      },
    },
  },
})
