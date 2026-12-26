import { expect, test, type Page } from '@playwright/test'
import { paintedText, textContrast } from './contrast'
import { expectNothingCutOff } from './nothingCutOff'
import { ALEX, ROBIN, SAM, serveSettingsProfiles } from './settingsProfiles'

test.use({ serviceWorkers: 'block' })

const DETAILS = '/settings/profile/details'
const LOCKED = { ...ROBIN, locked: true }
const row = (page: Page, name: string) => page.getByRole('region', { name, exact: true })
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const pinField = (page: Page) => page.getByLabel('New PIN, 4 to 8 digits')

test('the keyboard alone sets, changes and removes a PIN', async ({ page, request }) => {
  const profiles = await serveSettingsProfiles(page, request)
  await page.goto(`${DETAILS}?profile=${ROBIN.id}`)
  await button(page, 'Set a PIN').focus()
  await page.keyboard.press('Enter')
  await page.keyboard.type('1357')
  await page.keyboard.press('Tab')
  await expect(button(page, 'Save')).toBeFocused()
  // No box awaits a digit now, so a ring says where focus is.
  await page.keyboard.press('Shift+Tab')
  await expect(pinField(page)).toBeFocused()
  await expect(pinField(page).locator('..')).toHaveCSS('outline-style', 'solid')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('status')).toHaveText("You set a PIN for Robin's Profile.")
  await expect(button(page, 'Change PIN')).toBeFocused()

  await page.keyboard.press('Enter')
  await page.keyboard.type('2468')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('status')).toHaveText("You changed the PIN of Robin's Profile.")
  await expect(button(page, 'Change PIN')).toBeFocused()

  await page.keyboard.press('Tab')
  await page.keyboard.press('Enter')
  await expect(
    page.getByRole('heading', { name: "Remove the PIN of Robin's Profile?" }),
  ).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(button(page, 'Remove PIN')).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(button(page, 'Set a PIN')).toBeFocused()
  expect(profiles).toContainEqual({ ...ROBIN, pin: false })
})

const LONG_NAMES = [
  [1280, 'Maximiliana-Wilhelmina Featherstonehaugh the Third'],
  [390, 'Maximiliana-Wilhelmina Featherstonehaugh the Third'],
  [390, 'Maximilianawilhelminafeatherstonehaughthethirdofthatname'],
] as const
for (const [width, name] of LONG_NAMES) {
  test(`the PIN of ${name} stays inside the panel at ${width}px`, async ({ page, request }) => {
    await page.setViewportSize({ width, height: 860 })
    const robin = { ...LOCKED, name }
    await serveSettingsProfiles(page, request, { managed: [ALEX, robin], watching: robin })
    await page.goto(`${DETAILS}?profile=${ROBIN.id}`)
    await expect(row(page, 'PIN')).toContainText('is locked there until it has a PIN.')
    await expectNothingCutOff(page, row(page, 'PIN'))

    await button(page, 'Set a PIN').click()
    // The digits' boxes grow with the PIN, up to the longest one.
    await page.keyboard.type('12345678')

    await expectNothingCutOff(page, row(page, 'PIN'))
    const boxes = page.getByTestId('code-input-cell')
    await expect(boxes).toHaveCount(8)
    const [last, panel] = [await boxes.last().boundingBox(), await row(page, 'PIN').boundingBox()]
    expect(last!.x + last!.width).toBeLessThanOrEqual(panel!.x + panel!.width)

    await button(page, 'Save').click()
    await button(page, 'Remove PIN').click()
    await expectNothingCutOff(page, row(page, 'PIN'))
    await expectNothingCutOff(page, page.getByRole('status').locator('..'))
  })
}

for (const colorScheme of ['dark', 'light'] as const) {
  test(`what the ${colorScheme} rows and forms say can be read`, async ({ page, request }) => {
    await page.emulateMedia({ colorScheme })
    await serveSettingsProfiles(page, request, {
      managed: [{ ...ALEX, pin: true }, LOCKED],
      watching: LOCKED,
    })
    const readable = async (...said: string[]) => {
      for (const words of said) {
        const text = page.getByRole('region', { name: 'Profile' }).getByText(words)
        expect(textContrast(await paintedText(text)), words).toBeGreaterThanOrEqual(4.5)
      }
    }
    await page.goto(`${DETAILS}?profile=${ROBIN.id}`)
    await readable('Not set', 'is locked there until', 'The PIN goes with')

    await page.goto(`${DETAILS}?profile=${ALEX.id}`)
    await button(page, 'Remove PIN').click()
    await page.route('**/graphql', (route) => route.abort())
    await button(page, 'Remove PIN').click()
    await readable('Anyone in a Household', "Couldn't confirm that the PIN was removed.")
  })
}

test('Back asks about each text that would be lost, and keeps both until both are discarded', async ({
  page,
  request,
}) => {
  await serveSettingsProfiles(page, request)
  await page.goto(`/settings/profile/languages?profile=${SAM.id}`)
  await page.getByRole('link', { name: 'Profile', exact: true }).click()
  await button(page, 'Change name').click()
  await page.keyboard.type('my')
  await button(page, 'Set a PIN').click()
  await page.keyboard.type('1357')

  await page.goBack()
  await expect(page.getByRole('dialog', { name: 'Discard the new name?' })).toBeVisible()
  await button(page, 'Discard').click()
  await expect(page.getByRole('dialog', { name: 'Discard the new PIN?' })).toBeVisible()
  await button(page, 'Keep editing').click()
  await expect(pinField(page)).toBeFocused()
  await expect(page.getByRole('textbox', { name: 'Name' })).toHaveValue('Sammy')
  await expect(page).toHaveURL(new RegExp(`${DETAILS}`))

  await page.goBack()
  await button(page, 'Discard').click()
  await expect(page.getByRole('dialog', { name: 'Discard the new PIN?' })).toBeVisible()
  await button(page, 'Discard').click()
  await expect(page.getByRole('heading', { level: 1, name: "Sam's languages" })).toBeVisible()
})
