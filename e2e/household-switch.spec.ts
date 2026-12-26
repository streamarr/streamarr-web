import { expect, test } from '@playwright/test'
import { LONG_NAME, PIN, serveHouseholds } from './households'
import { expectNothingCutOff } from './nothingCutOff'

// The page's GraphQL requests must reach page.route, which a service worker would answer first.
test.use({ serviceWorkers: 'block' })

const PENDING_SHARE_REQUESTS = '/settings/household/pending-share-requests'
const PHONE = { width: 390, height: 844 }
const DESKTOP = { width: 1440, height: 900 }

for (const colorScheme of ['light', 'dark'] as const) {
  for (const { viewport, widestMenu } of [
    { viewport: PHONE, widestMenu: PHONE.width },
    { viewport: DESKTOP, widestMenu: 300 },
  ]) {
    test(`an old link leads back to the page it was for, in ${colorScheme} at ${viewport.width} pixels wide`, async ({
      page,
      request,
    }) => {
      await page.emulateMedia({ colorScheme })
      await page.setViewportSize(viewport)
      await serveHouseholds(page, request, { visiting: true, homeName: LONG_NAME })
      await page.goto(PENDING_SHARE_REQUESTS)
      const button = page.getByRole('button', { name: `Switch to ${LONG_NAME}` })
      await expect(
        page.getByText(`You're watching in Cabin. These settings are for ${LONG_NAME}.`),
      ).toBeVisible()
      await expect(page.getByRole('button', { name: "Accept Mara's Profile" })).toHaveCount(0)
      await expectNothingCutOff(page, button)

      await button.focus()
      await page.keyboard.press('Enter')

      await expect(page.getByRole('button', { name: "Accept Mara's Profile" })).toBeVisible()
      await expect(
        page.getByRole('region', { name: 'Pending share requests' }).first(),
      ).toBeFocused()
      await expect(page).toHaveURL(new RegExp(`${PENDING_SHARE_REQUESTS}$`))
      const menu = page.getByRole('navigation', { name: `${LONG_NAME} settings` })
      await expectNothingCutOff(page, menu.getByText(`${LONG_NAME} settings`))
      await expectNothingCutOff(page, menu.getByText(`Shared with ${LONG_NAME}`))
      expect((await menu.boundingBox())?.width).toBeLessThanOrEqual(widestMenu)
    })
  }
}

for (const viewport of [PHONE, DESKTOP]) {
  test(`Review asks for the PIN and then opens the request, at ${viewport.width} pixels wide`, async ({
    page,
    request,
  }) => {
    await page.setViewportSize(viewport)
    await serveHouseholds(page, request, { visiting: true, pin: true, homeName: LONG_NAME })
    await page.goto('/notifications')
    const review = page.getByRole('button', { name: `Review in ${LONG_NAME}` })
    await expect(review).toBeVisible()
    await expectNothingCutOff(page, review)

    await review.click()
    await expect(page.getByRole('heading', { name: /Enter Alex.s PIN/ })).toBeVisible()
    await page.keyboard.type(PIN)
    await page.keyboard.press('Enter')

    await expect(page).toHaveURL(new RegExp(`${PENDING_SHARE_REQUESTS}$`))
    await expect(page.getByRole('button', { name: "Accept Mara's Profile" })).toBeVisible()
    await page.goBack()
    await expect(page.getByRole('link', { name: 'Review' })).toBeVisible()
  })
}
