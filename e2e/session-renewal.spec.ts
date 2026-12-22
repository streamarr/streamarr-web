import { expect, type APIRequestContext, type Page } from '@playwright/test'
import { test } from './policyTest'
import { STUB_URL } from './ports'

// Proves the app keeps sessions alive: the service worker takes control of the page,
// renews an expired access token transparently, and sends a dead session to sign-in.

async function setStubMode(request: APIRequestContext, mode: 'renewable' | 'rejected') {
  await request.post(`${STUB_URL}/__test/mode`, { data: { mode } })
}

async function expectServiceWorkerControl(page: Page) {
  await expect
    .poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null), {
      message: 'service worker never took control',
    })
    .toBe(true)
}

async function navigateUnderServiceWorkerControl(page: Page) {
  // The guard may bounce the uncontrolled first load to /login (its probe races clients.claim()),
  // so navigate again once the worker controls the page.
  await page.goto('/')
  await expectServiceWorkerControl(page)
  await page.goto('/')
}

test.beforeEach(async ({ request }) => {
  await setStubMode(request, 'renewable')
})

test('the service worker takes control of the page', async ({ page }) => {
  await page.goto('/')
  await expectServiceWorkerControl(page)
})

test(
  'an expired session renews and replays into the signed-in shell',
  { tag: '@worker-navigation' },
  async ({ page }) => {
    await navigateUnderServiceWorkerControl(page)

    await expect(page.getByText('Nothing to watch yet.')).toBeVisible()
    await expect(
      page
        .getByRole('navigation', { name: 'Primary' })
        .getByRole('link', { name: 'Movies', exact: true }),
    ).toBeVisible()
    await expect(page.getByRole('alert')).toHaveCount(0)
  },
)

test(
  'a dead refresh session lands on sign-in instead of wedging',
  { tag: '@worker-navigation' },
  async ({ page, request }) => {
    await setStubMode(request, 'rejected')

    await navigateUnderServiceWorkerControl(page)

    await expect(page).toHaveURL(/\/login/)
  },
)
