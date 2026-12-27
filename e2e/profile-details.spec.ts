import { expect, test, type Page } from '@playwright/test'
import { paintedText, textContrast } from './contrast'
import { expectNothingCutOff } from './nothingCutOff'
import { ALEX, ROBIN, SAM, serveSettingsProfiles } from './settingsProfiles'

test.use({ serviceWorkers: 'block' })

const DETAILS = '/settings/profile/details'
const row = (page: Page, name: string) => page.getByRole('region', { name, exact: true })
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })

test('the keyboard alone renames a Profile', async ({ page, request }) => {
  const profiles = await serveSettingsProfiles(page, request)
  await page.goto(`${DETAILS}?profile=${ROBIN.id}`)
  await button(page, 'Change name').focus()

  await page.keyboard.press('Enter')
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.type('Robbie')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('heading', { level: 1, name: 'Robbie' })).toBeVisible()
  await expect(button(page, 'Change name')).toBeFocused()
  expect(profiles).toContainEqual({ ...ROBIN, name: 'Robbie' })
})

const LONG_NAMES = [
  [1280, 'Maximiliana-Wilhelmina Featherstonehaugh the Third'],
  [390, 'Maximiliana-Wilhelmina Featherstonehaugh the Third'],
  [390, 'Maximilianawilhelminafeatherstonehaughthethirdofthatname'],
] as const
for (const [width, name] of LONG_NAMES) {
  test(`${name} and its form stay inside the panel at ${width}px`, async ({ page, request }) => {
    await page.setViewportSize({ width, height: 860 })
    const robin = { ...ROBIN, name }
    await serveSettingsProfiles(page, request, { managed: [ALEX, robin], watching: robin })
    await page.goto(`${DETAILS}?profile=${ROBIN.id}`)
    await expect(row(page, 'PIN')).toBeVisible()
    await expectNothingCutOff(page, row(page, 'Name'))

    await button(page, 'Change name').click()
    await page.keyboard.press('End')
    await page.keyboard.type('y')
    await expectNothingCutOff(page, row(page, 'Name'))
    await button(page, 'Save').click()
    await expectNothingCutOff(page, page.getByRole('status').locator('..'))

    await page.route('**/graphql', (route) =>
      route.request().postData()?.includes('query ProfileDetails')
        ? route.fulfill({ json: { errors: [{ message: 'boom' }] } })
        : route.fallback(),
    )
    await page.reload()
    await expect(page.getByRole('alert')).toBeVisible()
    await expectNothingCutOff(page, page.getByRole('alert').locator('..'))
  })
}

for (const colorScheme of ['dark', 'light'] as const) {
  test(`what the ${colorScheme} rows and the refusal say can be read`, async ({
    page,
    request,
  }) => {
    await page.emulateMedia({ colorScheme })
    await serveSettingsProfiles(page, request)
    await page.goto(`${DETAILS}?profile=${ROBIN.id}`)
    await button(page, 'Change name').click()
    await page.keyboard.type('y')
    await page.route('**/graphql', (route) => route.abort())
    await page.keyboard.press('Enter')

    const section = page.getByRole('region', { name: 'Profile' })
    for (const words of ['Not set', "Couldn't confirm that the name was saved."])
      expect(textContrast(await paintedText(section.getByText(words)))).toBeGreaterThanOrEqual(4.5)
  })
}

test('Back asks before a new name is lost, and leaves only once the person discards it', async ({
  page,
  request,
}) => {
  await serveSettingsProfiles(page, request)
  await page.goto(`/settings/profile/languages?profile=${SAM.id}`)
  await page.getByRole('link', { name: 'Profile', exact: true }).click()
  await button(page, 'Change name').click()
  await page.keyboard.type('my')

  await page.goBack()
  await expect(page.getByRole('dialog', { name: 'Discard the new name?' })).toBeVisible()
  await button(page, 'Keep editing').click()
  await expect(page.getByRole('textbox', { name: 'Name' })).toBeFocused()
  await expect(page.getByRole('textbox', { name: 'Name' })).toHaveValue('Sammy')

  await page.goBack()
  await button(page, 'Discard').click()
  await expect(page.getByRole('heading', { level: 1, name: "Sam's languages" })).toBeVisible()
})
