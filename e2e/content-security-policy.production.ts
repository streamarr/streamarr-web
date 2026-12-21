import { expect, test } from '@playwright/test'
import { print } from 'graphql'
import { readFile } from 'node:fs/promises'
import { MeDocument } from '../src/graphql/generated/graphql'
import { STUB_URL } from './ports'

test('the web host protects direct visits and workers with the same policy it ships', async ({
  request,
}) => {
  const response = await request.get('/link')
  expect(response.headers()['content-type']).toContain('text/html')
  const policy = response.headers()['content-security-policy']
  expect(policy).toBeDefined()
  expect(policy.split('; ')).toEqual(
    expect.arrayContaining([
      "default-src 'none'",
      "base-uri 'none'",
      "form-action 'self'",
      "frame-ancestors 'none'",
      "connect-src 'self'",
      "script-src 'self' 'wasm-unsafe-eval'",
    ]),
  )
  const worker = await request.get('/sw.js')
  expect(worker.headers()['content-type']).toContain('javascript')
  expect(worker.headers()['content-security-policy']).toBe(policy)
  expect(await readFile('dist/_headers', 'utf8')).toBe(`/*\n  Content-Security-Policy: ${policy}\n`)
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

test('the static web app blocks inline scripts even on a host without response headers', async ({
  page,
}) => {
  await page.route('/login', (route) => route.fulfill({ path: 'dist/index.html' }))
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
