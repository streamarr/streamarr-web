import { expect, test, type Locator, type Page } from '@playwright/test'
import { paintedText, textContrast } from './contrast'
import { LONG_NAME } from './households'
import { expectNothingCutOff } from './nothingCutOff'
import { ALEX, ROBIN, SAM, serveSettingsProfiles, type ManagedProfile } from './settingsProfiles'

test.use({ serviceWorkers: 'block' })

const LANGUAGES = '/settings/profile/languages'
const NAMES = ['Bo', 'Cleo', 'Dana', 'Eli', 'Finn', 'Gus', 'Hana']
const TEN: ManagedProfile[] = [
  ALEX,
  ROBIN,
  SAM,
  ...NAMES.map((name, index) => ({
    id: `profile-${index + 4}`,
    name,
    household: index % 3 === 0 ? 'Lake House' : 'Smith Family',
  })),
]

const controlIn = (page: Page) => page.getByRole('button', { name: /, choose another Profile$/ })
const listIn = (page: Page) => page.getByRole('list', { name: 'Profiles' })
const boxOf = async (element: Locator) => (await element.boundingBox())!

for (const width of [1280, 390]) {
  test(`the box opens in place at ${width}px, so the sections move down and nothing is covered`, async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width, height: 860 })
    await serveSettingsProfiles(page, request)
    await page.goto(LANGUAGES)
    const control = controlIn(page)
    const section = page.getByRole('link', { name: 'Languages' })
    await expect(control).toBeVisible()
    const [closed, before] = [await boxOf(control), await boxOf(section)]

    await control.click()
    const [list, after] = [await boxOf(listIn(page)), await boxOf(section)]

    // The chosen Profile keeps its place at the top of the same box.
    expect(await boxOf(control)).toEqual(closed)
    expect(list.x).toBeCloseTo(closed.x, 0)
    expect(list.y).toBeCloseTo(closed.y + closed.height, 0)
    expect(after.y).toBeCloseTo(before.y + list.height, 0)
    expect(after.y).toBeGreaterThan(list.y + list.height)
    await expect(listIn(page).getByRole('button').first()).toBeFocused()
  })

  test(`ten Profiles scroll at ${width}px, and a cut row shows that there are more`, async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width, height: 860 })
    await serveSettingsProfiles(page, request, { managed: TEN })
    await page.goto(LANGUAGES)
    await controlIn(page).click()
    const rows = listIn(page).getByRole('button')
    await expect(rows).toHaveCount(9)

    const list = await boxOf(listIn(page))
    const seventh = await boxOf(rows.nth(6))
    expect(Math.abs(list.y + list.height - (seventh.y + seventh.height / 2))).toBeLessThan(2)
    await page.keyboard.press('End')
    await expect(rows.last()).toBeFocused()
    await expect(rows.last()).toBeInViewport({ ratio: 1 })
  })

  test(`long names wrap inside the box and the heading at ${width}px`, async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width, height: 860 })
    const robin = { ...ROBIN, name: 'Maximiliana-Wilhelmina Featherstonehaugh the Third' }
    await serveSettingsProfiles(page, request, {
      managed: [ALEX, robin, { ...SAM, household: LONG_NAME }],
      watching: robin,
    })
    await page.goto(LANGUAGES)
    await controlIn(page).click()

    await expectNothingCutOff(page, controlIn(page))
    await expectNothingCutOff(page, listIn(page).getByRole('button').last())
    const heading = page.getByRole('heading', { level: 1 })
    expect(await heading.evaluate((node) => node.scrollWidth - node.clientWidth)).toBe(0)
    // The avatar stays beside the heading, however many lines that has.
    const avatar = page.getByRole('region', { name: 'Languages' }).getByText('MT', { exact: true })
    const [mark, words] = [await boxOf(avatar), await boxOf(heading)]
    expect(words.x).toBeGreaterThan(mark.x + mark.width)
  })
}

for (const colorScheme of ['dark', 'light'] as const) {
  test(`what the ${colorScheme} box says can be read, also under the pointer`, async ({
    page,
    request,
  }) => {
    await page.emulateMedia({ colorScheme })
    await serveSettingsProfiles(page, request, { watching: ROBIN })
    await page.goto(LANGUAGES)
    await controlIn(page).click()
    const row = listIn(page).getByRole('button', { name: 'Sam, Belongs to Cabin' })
    const said = [
      controlIn(page).getByText('Watching now'),
      controlIn(page).getByText('Robin', { exact: true }),
      row.getByText('Belongs to Cabin'),
      page.getByRole('region', { name: 'Languages' }).getByText('Watching now'),
    ]
    const readable = async () => {
      for (const words of said)
        expect(textContrast(await paintedText(words))).toBeGreaterThanOrEqual(4.5)
    }

    await readable()
    await row.hover()
    await readable()
  })
}

test('a chosen Profile is still the one after a reload, and the ring around the control is whole', async ({
  page,
  request,
}) => {
  await serveSettingsProfiles(page, request)
  await page.goto(LANGUAGES)
  await controlIn(page).focus()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('End')
  await page.keyboard.press('Enter')

  await expect(page.getByRole('heading', { level: 1, name: "Sam's languages" })).toBeVisible()
  await expect(controlIn(page)).toBeFocused()
  // The box hides what reaches past its edge, so the ring is drawn inside it.
  await expect(controlIn(page)).toHaveCSS('outline-offset', '-2px')
  await expect(controlIn(page)).toHaveCSS('outline-style', 'solid')
  await page.reload()
  await expect(page.getByRole('heading', { level: 1, name: "Sam's languages" })).toBeVisible()
  await expect(controlIn(page)).toHaveAccessibleName(
    'Sam, Belongs to Cabin, choose another Profile',
  )
})

test('Back asks before a typed share code is lost, and leaves only once the person discards it', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 390, height: 860 })
  await serveSettingsProfiles(page, request)
  await page.goto('/settings/profile/sharing')
  await controlIn(page).click()
  await listIn(page).getByRole('button', { name: 'Robin' }).click()
  await expect(page.getByRole('heading', { name: "Sharing Robin's Profile" })).toBeVisible()
  await page.getByRole('button', { name: 'Share with another Household' }).click()
  const field = page.getByRole('textbox', { name: 'Share code from the other Household' })
  await field.fill('BCDF')
  const robins = page.url()

  await page.goBack()
  const question = page.getByRole('dialog', { name: 'Discard the share code?' })
  await expect(question).toBeVisible()
  await expectNothingCutOff(page, question)
  await question.getByRole('button', { name: 'Keep editing' }).click()
  await expect(question).toBeHidden()
  await expect(field).toHaveValue('BCDF')
  await expect(field).toBeFocused()
  expect(page.url()).toBe(robins)

  await page.goBack()
  await question.getByRole('button', { name: 'Discard' }).click()
  await expect(page.getByRole('heading', { name: 'Sharing your Profile' })).toBeVisible()
})
