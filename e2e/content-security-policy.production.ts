import { expect, test as testWithViolation } from '@playwright/test'
import { print } from 'graphql'
import { readFile } from 'node:fs/promises'
import { MeDocument } from '../src/graphql/generated/graphql'
import { deferred } from '../src/test/deferred'
import { openMovie } from './movieDetail'
import { test } from './policyTest'
import { STUB_URL } from './ports'

test('the web host protects direct visits and workers with the same policy it ships', async ({
  request,
}) => {
  const response = await request.get('/link')
  expect(response.headers()['content-type']).toContain('text/html')
  // The HTML encoding declaration must fit in the first 1024 bytes as the policy grows.
  expect((await response.body()).subarray(0, 1024).toString()).toContain('<meta charset="UTF-8"')
  const policy = response.headers()['content-security-policy']
  expect(policy).toBeDefined()
  expect(policy.split(/;\s*/).sort()).toEqual(
    [
      "default-src 'none'",
      "base-uri 'none'",
      "form-action 'self'",
      "frame-ancestors 'none'",
      "connect-src 'self'",
      "script-src 'self' 'wasm-unsafe-eval'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data:",
      "font-src 'self'",
      "media-src 'self' blob:",
      "worker-src 'self' blob:",
    ].sort(),
  )
  const worker = await request.get('/sw.js')
  expect(worker.headers()['content-type']).toContain('javascript')
  expect(worker.headers()['content-security-policy']).toBe(policy)
  expect(await readFile('dist/_headers', 'utf8')).toBe(`/*\n  Content-Security-Policy: ${policy}\n`)
})

test.describe('Movie artwork', () => {
  test.use({ serviceWorkers: 'block' })

  test('the movie page loads the placeholder, poster and bundled fonts', async ({
    page,
    request,
  }) => {
    const url = '/api/images/poster'
    const poster = deferred()
    await page.route(url, async (route) => {
      await poster.promise
      await route.fulfill({
        contentType: 'image/svg+xml',
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="360"></svg>',
      })
    })
    const placeholder = page.getByTestId('blur-placeholder')
    try {
      await openMovie(page, request, {
        posterImages: [
          {
            __typename: 'Image',
            aspectRatio: 2 / 3,
            blurHash: 'LPE2kAoLROae~VazR+bHX8t6R+t7',
            ambientColors: null,
            variants: [{ id: 'poster', size: 'LARGE', width: 240, height: 360, url }],
          },
        ],
      })
      await expect(placeholder).toBeVisible()
      await placeholder.evaluate((image: HTMLImageElement) => image.decode())
    } finally {
      poster.resolve()
    }
    await expect(placeholder).toHaveCount(0)
    await expect(page.getByTestId('backdrop-hero').locator('img')).toHaveJSProperty(
      'naturalWidth',
      240,
    )
    for (const font of ['Space Grotesk', 'Space Mono']) {
      const loaded = await page.evaluate(async (name) => {
        const faces = await document.fonts.load(`16px "${name}"`)
        return faces.map((face) => face.status)
      }, font)
      expect(loaded).toContain('loaded')
    }
  })
})

test('a controlled page can renew an expired session and read the signed-in account', async ({
  page,
  request,
}) => {
  const mode = await request.post(`${STUB_URL}/__test/mode`, { data: { mode: 'renewable' } })
  await expect(mode).toBeOK()
  // Sign-in registers the worker without probing the session, so this request sees the expiry.
  await page.goto('/login')
  await page.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated')
  const result = await page.evaluate(async (query): Promise<unknown> => {
    const response = await fetch('/graphql', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ operationName: 'Me', query }),
    })
    return response.json()
  }, print(MeDocument))
  expect(result).toMatchObject({ data: { me: { scope: 'profile' } } })
})

for (const host of ['with the HTTP policy', 'with only the HTML policy']) {
  testWithViolation(`the static web app blocks inline scripts ${host}`, async ({ page }) => {
    if (host === 'with only the HTML policy') {
      await page.route('/login', (route) => route.fulfill({ path: 'dist/index.html' }))
    }
    await page.goto('/login')
    await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible()

    const title = await page.evaluate(() => {
      const script = document.createElement('script')
      script.textContent = 'document.title = "Inline script ran"'
      document.head.append(script)
      return document.title
    })
    expect(title).not.toBe('Inline script ran')
  })
}
