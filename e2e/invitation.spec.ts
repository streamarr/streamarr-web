import { expect, test } from '@playwright/test'
import { invitationPreviewFixture } from '../src/test/invitationFixtures'
import { paintedText, textContrast } from './contrast'
import { tokenColour } from './tokenColour'

test.use({ serviceWorkers: 'block' })

for (const viewport of [
  { width: 390, height: 844 },
  { width: 1440, height: 900 },
]) {
  test(`Decline on the account invitation page is red and asks first in both appearances at ${viewport.width}px`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport)
    await page.route('**/api/auth/invitation/lookup', (route) =>
      route.fulfill({ json: invitationPreviewFixture() }),
    )

    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme })
      await page.goto('/invite?code=pub-1234.super-secret')
      const decline = page.getByRole('button', { name: 'Decline' })
      const red = await tokenColour(page, '--semantic-error-text')
      await expect(decline).toHaveCSS('color', red)
      await expect(decline).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
      expect(textContrast(await paintedText(decline))).toBeGreaterThanOrEqual(4.5)

      await decline.click()

      const dialog = page.getByRole('dialog')
      const confirm = dialog.getByRole('button', { name: 'Decline' })
      await expect(confirm).toHaveCSS('color', red)
      expect(textContrast(await paintedText(confirm))).toBeGreaterThanOrEqual(4.5)
      const box = (await dialog.boundingBox())!
      expect(box.x).toBeGreaterThanOrEqual(0)
      expect(box.x + box.width).toBeLessThanOrEqual(viewport.width)
    }
  })
}
