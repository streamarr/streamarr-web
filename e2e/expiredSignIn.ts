import { expect, type APIRequestContext, type APIResponse, type Page } from '@playwright/test'
import type { ManagedLibrary } from '../src/admin/libraries/libraryModel'
import { STUB_URL } from './ports'

type Answer = Record<string, unknown> | ((variables: Record<string, unknown>) => object)

export const EXPIRED = 'Your sign-in expired, so this page has stopped updating.'

/**
 * Signs in to the stub. It answers each operation in `answers` with that data for as long as the
 * stub accepts the sign-in and its Profile, and passes the stub's refusal on once it does not.
 */
export async function serveWhileSignedIn(
  page: Page,
  request: APIRequestContext,
  answers: Record<string, Answer> = {},
) {
  await request.post(`${STUB_URL}/__test/mode`, { data: { mode: 'renewable' } })
  await request.post(`${STUB_URL}/api/auth/refresh`)
  await page.route('**/graphql', async (route) => {
    const { operationName, variables } = route.request().postDataJSON() as {
      operationName: string
      variables: Record<string, unknown>
    }
    const answer = answers[operationName]
    if (!answer) return route.fallback()
    const response = await route.fetch()
    if (!response.ok() || (await asksForProfile(response))) return route.fulfill({ response })
    const data = typeof answer === 'function' ? answer(variables) : answer
    return route.fulfill({ json: { data } })
  })
}

async function asksForProfile(response: APIResponse) {
  const { errors = [] } = (await response.json()) as {
    errors?: { extensions?: { code: string } }[]
  }
  return errors.some((error) => error.extensions?.code === 'PROFILE_REQUIRED')
}

/** From now on, the person chooses a Profile after each sign-in, as on the server. */
export async function leaveTheProfileToChoose(request: APIRequestContext) {
  await request.post(`${STUB_URL}/__test/leave-the-profile-to-choose`)
}

/** Lets the sign-in expire: the stub closes each socket and refuses requests and handshakes. */
export async function expireSignIn(request: APIRequestContext) {
  await request.post(`${STUB_URL}/__test/expire-sign-in`)
}

/** Stops the stub, as a server that restarts: its sockets drop, and it refuses requests and handshakes. */
export async function goAway(request: APIRequestContext) {
  await request.post(`${STUB_URL}/__test/go-away`)
}

export async function comeBack(request: APIRequestContext) {
  await request.post(`${STUB_URL}/__test/come-back`)
}

/** Reads the page again, as a browser that comes back online does. */
export async function comeBackOnline(page: Page) {
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
}

/** Waits until the page's live connection carries this subscription. */
export async function expectLive(request: APIRequestContext, subscription = 'WatchStateChanged') {
  await expect
    .poll(async () => {
      const report = await request.get(`${STUB_URL}/__test/socket`)
      return ((await report.json()) as { live: string[] }).live
    })
    .toContain(subscription)
}

/** Notes from now on whether the page ever says that the sign-in expired, even for a moment. */
export async function watchForTheToast(page: Page) {
  await page.evaluate((sentence) => {
    const seen: string[] = []
    Object.assign(window, { seen })
    new MutationObserver(() => {
      if (document.body.textContent.includes(sentence)) seen.push(sentence)
    }).observe(document.body, { childList: true, characterData: true, subtree: true })
  }, EXPIRED)
  return () => page.evaluate(() => (window as unknown as { seen: string[] }).seen)
}

/** The requests that the stub has received since the sign-in, as "POST /graphql". */
export async function receivedRequests(request: APIRequestContext): Promise<string[]> {
  const report = await request.get(`${STUB_URL}/__test/received`)
  const { received } = (await report.json()) as { received: { request: string }[] }
  return received.map((entry) => entry.request)
}

export async function signInAsDev(page: Page) {
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible()
  await page.getByLabel('Email').fill('dev@streamarr.test')
  await page.getByLabel(/^password/i).fill('correct horse battery staple')
  await page.getByRole('button', { name: 'Sign in' }).click()
}

/** The one library of the server settings' Libraries page, whose status changes arrive live. */
export const MOVIES: ManagedLibrary = {
  __typename: 'Library',
  id: 'movies',
  name: 'Movies',
  type: 'MOVIE',
  backend: 'LOCAL',
  administration: {
    filepathUri: 'file:///media/movies/',
    status: 'HEALTHY',
    scanStartedOn: '2026-09-21T13:00:00Z',
    scanCompletedOn: '2026-09-21T13:01:00Z',
  },
}

/**
 * Starts a scan elsewhere, and waits until the open Libraries page says so without a reload. The page
 * reads everything again once it has subscribed, and the answer here never says that a scan runs. An
 * answer that arrives after the change replaces it, so the change goes out until the page shows it.
 */
export async function expectScanToShowLive(page: Page, request: APIRequestContext) {
  const status = page
    .getByRole('article', { name: 'Movies settings' })
    .locator('[data-library-status]')
  await expect(status).toHaveText('Healthy')
  await expectLive(request, 'LibraryStatusChanged')
  const administration = { ...MOVIES.administration, status: 'SCANNING' }
  await expect(async () => {
    await request.post(`${STUB_URL}/__test/socket/publish`, {
      data: {
        operationName: 'LibraryStatusChanged',
        payload: { data: { libraryStatusChanged: { ...MOVIES, administration } } },
      },
    })
    await expect(status).toHaveText('Scanning', { timeout: 1000 })
  }).toPass({ timeout: 15_000 })
}
