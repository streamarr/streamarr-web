import { expect, test, type Locator } from '@playwright/test'
import { STUB_URL } from './ports'

// The settings menu is at its narrowest beside the page between 761 and 1200 pixels.
test.use({ serviceWorkers: 'block', viewport: { width: 1024, height: 768 } })

test.beforeEach(async ({ page, request }) => {
  await request.post(`${STUB_URL}/__test/mode`, { data: { mode: 'renewable' } })
  await request.post(`${STUB_URL}/api/auth/refresh`)
  await page.route('**/graphql', async (route) => {
    const { operationName } = route.request().postDataJSON() as { operationName?: string }
    if (operationName !== 'PendingShareRequests') return route.fallback()
    return route.fulfill({
      json: {
        data: {
          householdShares: {
            __typename: 'ProfileShareConnection',
            edges: [],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      },
    })
  })
})

test('the settings menu shows its title on one line where the menu is narrowest', async ({
  page,
}) => {
  await page.goto('/settings/household/pending-share-requests')
  const title = page
    .getByRole('navigation', { name: 'Dev Household settings' })
    .getByText('Dev Household settings', { exact: true })
  await expect(title).toBeVisible()

  expect(await linesOf(title)).toBe(1)
})

for (const width of [768, 1024, 1280]) {
  test(`the Household settings menu shows each page's name on one line at ${width} pixels wide`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 768 })
    await page.goto('/settings/household/pending-share-requests')
    const menu = page.getByRole('navigation', { name: 'Dev Household settings' })

    for (const name of ['Share codes', 'Pending share requests', 'Shared with Dev Household']) {
      const entry = menu.getByRole('link', { name, exact: true })
      await expect(entry).toBeVisible()
      expect(await linesOf(entry), name).toBe(1)
    }
  })
}

/** On how many lines the element's text stands. */
function linesOf(text: Locator) {
  return text.evaluate((element) => {
    const range = document.createRange()
    range.selectNodeContents(element.lastChild ?? element)
    return range.getClientRects().length
  })
}
