import { expect, test, type Locator, type Page } from '@playwright/test'
import { paintedMark, paintedPixels, paintedText, textContrast } from './contrast'
import { LONG_NAME, serveHouseholds } from './households'
import { expectNothingCutOff } from './nothingCutOff'

// The page's GraphQL requests must reach page.route, which a service worker would answer first.
test.use({ serviceWorkers: 'block' })

const PHONE = { width: 390, height: 844 }
const DESKTOP = { width: 1440, height: 900 }

/** Each path that the page goes to from now on. */
function pathsVisited(page: Page) {
  const paths: string[] = []
  page.on('framenavigated', (frame) => paths.push(new URL(frame.url()).pathname))
  return paths
}

/** Opens Home and its Profile menu, and answers with the menu. */
async function openTheMenu(page: Page) {
  await page.goto('/')
  await page.getByRole('button', { name: /^Profile menu/ }).click()
  return page.getByTestId('profile-menu')
}

test('a switch from the menu keeps the Profile, the page and the focus, by keyboard alone', async ({
  page,
  request,
}) => {
  const session = await serveHouseholds(page, request)
  await page.goto('/')
  const chip = page.getByRole('button', { name: /^Profile menu \(Alex\)/ })
  await expect(chip).toBeVisible()
  const visited = pathsVisited(page)

  await chip.focus()
  await page.keyboard.press('Enter')
  await page.keyboard.press('Tab')
  await expect(page.getByRole('button', { name: 'Switch Household' })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('button', { name: 'Cabin', exact: true })).toBeFocused()
  await page.keyboard.press('Enter')

  await expect.poll(() => session.household.name).toBe('Cabin')
  await expect(page.getByTestId('profile-menu')).toHaveCount(0)
  await expect(chip).toBeFocused()
  expect(session.profileSelected).toBe(true)
  expect(visited).toEqual([])
  await page.keyboard.press('Enter')
  await expect(page.getByRole('group', { name: 'Household: Cabin' })).toBeVisible()
  await expect(page.getByRole('button', { name: /^Smith Family settings/ })).toHaveCount(0)
})

test('a picker that is slow to open lets no failure of the page before it show', async ({
  page,
  request,
}) => {
  await serveHouseholds(page, request, { pin: true })
  const menu = await openTheMenu(page)
  await menu.getByRole('button', { name: 'Switch Household' }).click()
  await page.route(/select-profile\.tsx/, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1_000))
    await route.fallback()
  })
  await page.evaluate(() => {
    const failures: (string | null)[] = []
    Object.assign(window, { failures })
    new MutationObserver(() =>
      document
        .querySelectorAll('[role=alert]')
        .forEach((alert) => failures.push(alert.textContent)),
    ).observe(document.body, { childList: true, subtree: true })
  })

  await menu.getByRole('button', { name: 'Cabin', exact: true }).click()

  await expect(page.getByRole('heading', { name: /Enter Alex.s PIN/ })).toBeVisible()
  await expect(page.getByLabel('PIN')).toBeFocused()
  await expect(page).toHaveURL(/\/select-profile\?profile=profile-1$/)
  expect(await page.evaluate(() => (window as unknown as { failures: [] }).failures)).toEqual([])
})

for (const colorScheme of ['light', 'dark'] as const) {
  for (const viewport of [PHONE, DESKTOP]) {
    test(`the menu holds a long Household name and reads well, in ${colorScheme} at ${viewport.width} pixels wide`, async ({
      page,
      request,
    }) => {
      await page.emulateMedia({ colorScheme })
      await page.setViewportSize(viewport)
      await serveHouseholds(page, request, { homeName: LONG_NAME })

      const menu = await openTheMenu(page)
      const role = menu.getByText(`Admin of ${LONG_NAME}`)
      await expect(role).toBeVisible()
      await expectTheCurrentRowToStandOut(menu)
      await expectEachButtonToHoldItsWords(page, menu)
      expect(await readability(role)).toBeGreaterThanOrEqual(4.5)

      await menu.getByRole('button', { name: 'Switch Household' }).click()
      await expect(menu.getByRole('button', { name: LONG_NAME })).toBeVisible()
      await expectTheCurrentRowToStandOut(menu)
      await expectEachButtonToHoldItsWords(page, menu)
      const memberships = ['Your Household', "You're a visitor"].map((words) =>
        menu.getByText(words),
      )
      for (const membership of memberships)
        expect(await readability(membership)).toBeGreaterThanOrEqual(4.5)
    })
  }
}

test('forced colours still tell which appearance is chosen', async ({ page, request }) => {
  await page.emulateMedia({ forcedColors: 'active' })
  await serveHouseholds(page, request)
  const menu = await openTheMenu(page)

  // The computed style says what the page asked for, and the pixels what forced colours made of it.
  const painted = async (name: string) =>
    paintedMark(await paintedPixels(menu.getByTitle(name))).backdrop

  expect(await painted('System')).not.toEqual(await painted('Light'))
  expect(await painted('Dark')).toEqual(await painted('Light'))
})

test.describe('on a touch screen', () => {
  test.use({ hasTouch: true, viewport: PHONE })

  test('every control of the menu is big enough for a finger', async ({ page, request }) => {
    await serveHouseholds(page, request)
    const menu = await openTheMenu(page)

    await expectFingerSize(menu)
    await menu.getByRole('button', { name: 'Switch Household' }).click()
    await expect(menu.getByRole('button', { name: 'Cancel' })).toBeVisible()
    await expectFingerSize(menu)
  })
})

/** The contrast of a text with what the browser painted behind it: the menu's ground is a gradient. */
async function readability(text: Locator) {
  const { color } = await paintedText(text)
  const { backdrop } = paintedMark(await paintedPixels(text))
  return textContrast({
    color,
    layers: [{ background: `rgb(${backdrop.join(', ')})`, opacity: '1' }],
  })
}

/** Checks that the selected Profile, or the current Household, has a ground of its own. */
async function expectTheCurrentRowToStandOut(menu: Locator) {
  await expect(menu.locator('[aria-current=true]')).not.toHaveCSS(
    'background-color',
    'rgba(0, 0, 0, 0)',
  )
}

async function expectEachButtonToHoldItsWords(page: Page, menu: Locator) {
  for (const button of await menu.getByRole('button').all()) await expectNothingCutOff(page, button)
}

async function expectFingerSize(menu: Locator) {
  const controls = menu.getByRole('button').or(menu.getByRole('radio'))
  for (const control of await controls.all()) {
    const { width = 0, height = 0 } = (await control.boundingBox()) ?? {}
    const smallest = Math.min(width, height)
    const name = (await control.getAttribute('aria-label')) ?? (await control.textContent())
    expect(smallest, name ?? undefined).toBeGreaterThanOrEqual(44)
  }
}
