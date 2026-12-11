import { expect, test, type Page } from '@playwright/test'
import { LIGHT_RING, RING, ringOnActiveElement } from './focusRing'
import { STUB_URL } from './ports'

async function focusByKeyboard(page: Page, name: RegExp) {
  await page.getByRole('button', { name }).focus()
  await page.keyboard.press('Shift+Tab')
  await page.keyboard.press('Tab')
}

for (const colorScheme of ['light', 'dark'] as const) {
  test(`keyboard focus draws the ${colorScheme} ring on the sign-in button`, async ({ page }) => {
    await page.emulateMedia({ colorScheme })
    await page.goto('/login')
    await focusByKeyboard(page, /sign in/i)
    const ring = colorScheme === 'light' ? LIGHT_RING : RING
    expect(await ringOnActiveElement(page)).toEqual({ name: 'Sign in', ...ring })
  })
}

test.describe('a media title that does not exist', () => {
  // A worker-sent request would bypass page.route.
  test.use({ serviceWorkers: 'block' })

  test('keyboard focus draws the theme ring on Back', async ({ page, request }) => {
    await request.post(`${STUB_URL}/__test/mode`, { data: { mode: 'renewable' } })
    await request.post(`${STUB_URL}/api/auth/refresh`)
    await page.route('**/graphql', async (route) => {
      const { operationName } = route.request().postDataJSON() as { operationName?: string }
      if (operationName !== 'MovieDetail') return route.continue()
      return route.fulfill({ json: { data: { movie: null } } })
    })
    await page.goto('/movie/m1')
    await expect(page.getByRole('alert')).toHaveText("This movie doesn't exist or was removed.")

    await focusByKeyboard(page, /^back$/i)

    expect(await ringOnActiveElement(page)).toEqual({ name: 'Back', ...RING })
  })
})
