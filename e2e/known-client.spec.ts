import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import { STUB_URL } from './ports'
import { expectServiceWorkerControl } from './serviceWorkerControl'

// The stub sets the server's known-client cookie. Once the public login limit is used up, it admits only
// a sign-in that carries this cookie, so a sign-in that succeeds shows that the cookie arrived.

const LOGIN = 'POST /api/auth/login'

for (const serviceWorkers of ['block', 'allow'] as const) {
  const throughWorker = serviceWorkers === 'allow'

  test.describe(throughWorker ? 'Through the service worker' : 'Without a service worker', () => {
    test.use({ serviceWorkers })

    test.beforeEach(async ({ page, request }) => {
      await request.post(`${STUB_URL}/__test/mode`, { data: { mode: 'rejected' } })
      await page.goto('/login')
      if (throughWorker) await expectServiceWorkerControl(page)
    })

    test('a password reset lets this browser sign in during the public login wait', async ({
      page,
      request,
    }) => {
      await useUpPublicLoginLimit(request)
      await signIn(page)
      await expect(page.getByRole('alert')).toContainText('Try again in 15 minutes.')

      await resetPassword(page)
      const answer = await signIn(page)

      await expect(page.getByText('Nothing to watch yet.')).toBeVisible()
      expect(answer.fromServiceWorker()).toBe(throughWorker)
    })

    test('a sign-in lets this browser sign in again after signing out during the public login wait', async ({
      page,
      request,
    }) => {
      await signIn(page)
      await signOut(page)
      await useUpPublicLoginLimit(request)

      const answer = await signIn(page)

      await expect(page.getByText('Nothing to watch yet.')).toBeVisible()
      expect(answer.fromServiceWorker()).toBe(throughWorker)
    })

    test('the known-client cookie goes only to the sign-in request', async ({ page, request }) => {
      await signIn(page)
      await signOut(page)
      await resetPassword(page)
      await signIn(page)
      await expect(page.getByText('Nothing to watch yet.')).toBeVisible()

      // The WebSocket opens after Home shows, so its request can still be on its way.
      await expect
        .poll(async () => [...(await requestsWith(request, { knownClient: false }))])
        .toEqual(
          expect.arrayContaining([
            'POST /graphql',
            'GET /graphql',
            'POST /api/auth/refresh/revoke',
            'POST /api/auth/password-reset/redeem',
          ]),
        )
      expect([...(await requestsWith(request, { knownClient: true }))]).toEqual([LOGIN])
    })

    test('a known client that comes back without a CSRF cookie signs in on the first try', async ({
      page,
      request,
    }) => {
      await signIn(page)
      await signOut(page)
      await loseCsrfCookie(page)
      await useUpPublicLoginLimit(request)
      const answers = signInAnswers(page)

      await page.goto('/')
      await signIn(page)

      await expect(page.getByText('Nothing to watch yet.')).toBeVisible()
      expect(answers).toEqual([200])
    })

    test('a known client whose CSRF cookie expired on the sign-in page signs in on the second try', async ({
      page,
      request,
    }) => {
      await signIn(page)
      await signOut(page)
      await loseCsrfCookie(page)
      await useUpPublicLoginLimit(request)
      const answers = signInAnswers(page)

      await signIn(page)

      await expect(page.getByText('Nothing to watch yet.')).toBeVisible()
      expect(answers).toEqual([403, 200])
    })
  })
}

async function requestsWith(request: APIRequestContext, { knownClient }: { knownClient: boolean }) {
  const answer = await request.get(`${STUB_URL}/__test/received`)
  const { received } = (await answer.json()) as {
    received: { request: string; knownClient: boolean }[]
  }
  return new Set(received.filter((r) => r.knownClient === knownClient).map((r) => r.request))
}

async function loseCsrfCookie(page: Page) {
  await page.context().clearCookies({ name: '__Host-XSRF-TOKEN' })
}

function signInAnswers(page: Page) {
  const statuses: number[] = []
  page.on('response', (response) => {
    if (response.url().endsWith('/api/auth/login')) statuses.push(response.status())
  })
  return statuses
}

async function useUpPublicLoginLimit(request: APIRequestContext) {
  await request.post(`${STUB_URL}/__test/use-up-public-login-limit`)
}

async function signIn(page: Page) {
  await page.getByLabel(/^email/i).fill('owner@example.com')
  await page.getByLabel(/^password/i).fill('Example password')
  const answer = page.waitForResponse('**/api/auth/login')
  await page.getByRole('button', { name: 'Sign in' }).click()
  return answer
}

async function signOut(page: Page) {
  await page.getByRole('button', { name: /profile menu/i }).click()
  const revoked = page.waitForResponse('**/api/auth/refresh/revoke')
  await page.getByRole('button', { name: 'Sign out' }).click()
  await revoked
  await expect(page).toHaveURL('/login')
}

async function resetPassword(page: Page) {
  await page.getByRole('link', { name: 'Use a password reset code from a server admin' }).click()
  await page.getByLabel(/^password reset code/i).fill('Example code')
  await page.getByLabel(/^new password/i).fill('Example password')
  await page.getByLabel(/^confirm password/i).fill('Example password')
  await page.getByRole('button', { name: 'Set new password' }).click()
  await page.getByRole('link', { name: 'Sign in', exact: true }).click()

  await expect(page).toHaveURL('/login')
}
