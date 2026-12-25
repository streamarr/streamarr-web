import { expect, test, type APIRequestContext, type Page, type Request } from '@playwright/test'
import { STUB_URL } from './ports'
import { expectServiceWorkerControl } from './serviceWorkerControl'
import { signIn, signOut } from './signIn'

test.beforeEach(async ({ page, request }) => {
  await request.post(`${STUB_URL}/__test/mode`, { data: { mode: 'rejected' } })
  await page.goto('/login')
  await expectServiceWorkerControl(page)
  await signIn(page)
  await expect(page.getByText('Nothing to watch yet.')).toBeVisible()
})

test('sign-in opens once and leads back to the page when several requests are refused', async ({
  page,
  request,
}) => {
  await page.goto('/notifications?from=menu')
  await expect(page.getByRole('heading', { name: 'Notifications' })).toBeVisible()
  const address = new URL(page.url())
  const refusals = await refuseTogetherWhenTheSessionEnds(page, request)
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expectSeveralHeld(request)

  await request.post(`${STUB_URL}/__test/end-session`)

  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible()
  await refusals.settled()
  const wayBack = encodeURIComponent(`${address.pathname}${address.search}`)
  expect(refusals.opened).toEqual([`/login?redirect=${wayBack}`])

  await signIn(page)

  await expect(page.getByRole('heading', { name: 'Notifications' })).toBeVisible()
  await expect(page).toHaveURL(address.href)
  expect(address.searchParams.get('from')).toBe('menu')
})

test('a sign-out leaves no way back when the requests that the page sends beside it are refused', async ({
  page,
  request,
}) => {
  const refusals = await refuseTogetherWhenTheSessionEnds(page, request)

  await signOut(page)

  await refusals.settled()
  expect(refusals.opened).toEqual(['/login'])
})

/** Lets the stub hold the page's requests, and notes what the page does once they are refused. */
async function refuseTogetherWhenTheSessionEnds(page: Page, request: APIRequestContext) {
  const opened: string[] = []
  const underway = new Set<Request>()
  let refused = 0
  page.on('request', (sent) => {
    if (sent.url().endsWith('/graphql')) underway.add(sent)
  })
  page.on('requestfinished', (sent) => underway.delete(sent))
  page.on('requestfailed', (sent) => underway.delete(sent))
  page.on('response', (answer) => {
    if (answer.url().endsWith('/graphql') && answer.status() === 401) refused += 1
  })
  page.on('framenavigated', (frame) => {
    const { pathname, search } = new URL(frame.url())
    opened.push(`${pathname}${search}`)
  })
  await request.post(`${STUB_URL}/__test/hold-requests-until-the-session-ends`)
  return {
    /** Each address that the page has opened since. */
    opened,
    /** Waits until no request is under way, and the page has acted on every refusal. */
    settled: async () => {
      await expect.poll(() => underway.size).toBe(0)
      expect(refused).toBeGreaterThan(1)
      await page.evaluate(() => new Promise((resolve) => requestIdleCallback(resolve)))
    },
  }
}

async function expectSeveralHeld(request: APIRequestContext) {
  await expect
    .poll(async () => {
      const report = await request.get(`${STUB_URL}/__test/held-requests`)
      return ((await report.json()) as { held: number }).held
    })
    .toBeGreaterThan(1)
}
