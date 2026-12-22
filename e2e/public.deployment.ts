import { expect, request as api, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from './policyTest'
import type { Schema } from '../src/api/contract'

const email = 'viewer@example.test'
const password = 'Example-' + randomUUID()

async function credentials(page: Page) {
  await page.getByLabel('Email').fill(email)
  await page.getByLabel(/^Password/).fill(password)
}

test.describe.configure({ mode: 'serial' })

test.beforeAll(async ({ browser }) => {
  const page = await browser.newPage()
  try {
    await page.goto('/')
    await expect(page.getByText('Set up your server')).toBeVisible()
    await credentials(page)
    await page.getByLabel('Display name').fill('Viewer')
    await page.getByLabel('Household name').fill('Test household')
    await page.getByLabel('Profile name').fill('Viewer')
    await page.getByRole('button', { name: 'Create account' }).click()
    await expect(page.getByRole('button', { name: 'Viewer' })).toBeVisible()
  } finally {
    await page.close()
  }
})

test('the public pairing page and workers carry this release’s policy', async ({ request }) => {
  for (const path of ['/link', '/sw.js', '/renewal-worker.js']) {
    const res = await request.get(path, { maxRedirects: 0 })
    expect(res.status()).toBe(200)
    expect(res.headers()['content-type']).toContain(path === '/link' ? 'text/html' : 'javascript')
    const policy = res.headers()['content-security-policy']
    expect(`/*\n  Content-Security-Policy: ${policy}\n`).toBe(readFileSync('dist/_headers', 'utf8'))
  }
})

async function signIn(page: Page) {
  await page.goto('/link')
  await credentials(page)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByLabel(/pairing code/i)).toBeVisible()
}

test('the signed-in browser renews on the public origin and keeps the session', async ({
  page,
  context,
  baseURL,
}) => {
  await signIn(page)
  const renewal = context.waitForEvent('response', {
    predicate: (r) => r.url() === baseURL + '/api/auth/refresh' && r.request().method() === 'POST',
    timeout: 60_000,
  })
  const cookies = (await context.cookies()).filter((c) => c.httpOnly && c.secure)
  expect(cookies.some((c) => c.path === '/')).toBe(true)
  expect(cookies.some((c) => c.path === '/api/auth/refresh')).toBe(true)
  expect((await renewal).status()).toBe(200)
  await page.reload()
  await expect(page.getByLabel(/pairing code/i)).toBeVisible()
})

test('the signed-in browser receives a real Library addition over same-origin WSS', async ({
  page,
  baseURL,
}) => {
  await signIn(page)
  await page.goto('/select-profile')
  await page.getByRole('button', { name: 'Viewer' }).click()
  await page.waitForURL('/')
  let subscribed = false
  let received = false
  page.on('websocket', (socket) => {
    if (socket.url() !== baseURL?.replace('https:', 'wss:') + '/graphql') return
    socket.on('framesent', (frame) => {
      if (String(frame.payload).includes('AdminLibraryAdded')) subscribed = true
    })
    socket.on('framereceived', (frame) => {
      const data = String(frame.payload)
      if (data.includes('"libraryAdded"') && data.includes('Test Movies')) received = true
    })
  })
  await page.goto('/settings/server/libraries')
  await expect(page.getByRole('heading', { name: /^Libraries/ })).toBeVisible()
  await expect
    .poll(() => subscribed, { message: 'Waiting for the authenticated Library subscription' })
    .toBe(true)
  const status = await page.evaluate(async (filepath) => {
    const csrf = document.cookie
      .split('; ')
      .find((cookie) => cookie.startsWith('__Host-XSRF-TOKEN='))
    const res = await fetch('/graphql', {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        'X-XSRF-TOKEN': decodeURIComponent(csrf?.split('=')[1] ?? ''),
      },
      body: JSON.stringify({
        query:
          'mutation Add($input:AddLibraryInput!){addLibrary(input:$input){library{id} userErrors{__typename ... on MutationError{message}}}}',
        variables: { input: { filepath, name: 'Test Movies', type: 'MOVIE', backend: 'LOCAL' } },
      }),
    })
    return res.json() as Promise<unknown>
  }, process.env.DEPLOYMENT_LIBRARY ?? '/media/test')
  expect(status).toMatchObject({ data: { addLibrary: { userErrors: [] } } })
  await expect
    .poll(() => received, { message: 'Waiting for the Library addition over WSS' })
    .toBe(true)
  await expect(page.getByRole('article', { name: 'Test Movies settings' })).toBeVisible()
})

test('the public API refuses another origin on WSS and a missing CSRF echo', async ({ page }) => {
  await signIn(page)
  const wrongOrigin = await page.request.get('/graphql', {
    maxRedirects: 0,
    headers: {
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      Origin: 'https://unrelated.example',
      'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Protocol': 'graphql-transport-ws',
      'Sec-WebSocket-Key': Buffer.from(randomUUID().slice(0, 16)).toString('base64'),
    },
  })
  expect(wrongOrigin.status()).toBe(403)
  const noCsrf = await page.request.post('/graphql', {
    data: { query: '{ me { scope } }' },
    maxRedirects: 0,
  })
  expect(noCsrf.status()).toBe(403)
})

test('the device pairs at the advertised public URL after sign-in and reload', async ({
  page,
  request,
  baseURL,
}) => {
  const code = await request.post('/api/auth/device/code', {
    data: { deviceName: 'Test TV', esn: randomUUID() },
    maxRedirects: 0,
  })
  expect(code.status()).toBe(200)
  const grant = (await code.json()) as Schema<'DeviceCodeResponse'>
  expect(grant.verificationUri).toBe(baseURL + '/link')
  await signIn(page)
  await page.reload()
  await page.getByLabel(/pairing code/i).fill(grant.userCode ?? '')
  await expect(page.getByText('Test TV')).toBeVisible()
  const [decision] = await Promise.all([
    page.waitForResponse('**/api/auth/device/authorizations/decision'),
    page.getByRole('button', { name: /approve/i }).click(),
  ])
  expect(decision.status()).toBe(200)
  await expect(page.getByText(/was approved/i)).toBeVisible()
  // Native devices keep no cookie jar, including the CSRF cookie from the code response.
  const device = await api.newContext({ baseURL })
  try {
    const poll = await device.post('/api/auth/device/token', {
      data: { deviceCode: grant.deviceCode },
      maxRedirects: 0,
    })
    expect(poll.status()).toBe(200)
    const tokens = (await poll.json()) as Schema<'AuthTokensResponse'>
    expect(Boolean(tokens.accessToken)).toBe(true)
  } finally {
    await device.dispose()
  }
})
