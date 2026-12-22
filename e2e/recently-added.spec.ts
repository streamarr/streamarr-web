import { watchingConnection } from '../src/test/continueWatchingFixtures'
import {
  addedOn,
  episodeTarget,
  movieTarget,
  poster,
  recentlyAddedChange,
  recentlyAddedEdge,
  recentlyAddedPage,
  seasonTarget,
  seriesTarget,
} from '../src/test/recentlyAddedFixtures'
import { expect, test, type Page } from '@playwright/test'
import { routeGraphqlSocket } from './graphqlSocket'
import { STUB_URL } from './ports'

// The counts on the cards follow the browser's locale.
test.use({ serviceWorkers: 'block', locale: 'en-US' })

const PHONE = { width: 390, height: 844 }
const DESKTOP = { width: 1440, height: 900 }
const LONG_TITLE = 'The Remarkable and Entirely Unhurried Voyage of the Northern Lighthouse Keepers'

type Edge = ReturnType<typeof recentlyAddedEdge>

const artwork = (hue: number) => [poster(`/fake-art/${hue}.svg`)]

function film({ index, day = 25 - index }: { index: number; day?: number }) {
  return recentlyAddedEdge({
    target: movieTarget({
      id: `film-${index}`,
      title: `Film ${index}`,
      images: artwork(index * 37),
    }),
    addedAt: addedOn(day),
  })
}

const TARGETS = [
  { opens: '/movie/voyage', says: LONG_TITLE },
  { opens: '/play/file-5?episode=episode-5', says: 'Breakage' },
  { opens: '/season/harbor-2', says: '8 new episodes' },
  { opens: '/series/tidewater', says: '1,250 new episodes' },
]

const ONE_OF_EACH = [
  recentlyAddedEdge({
    target: movieTarget({ id: 'voyage', title: LONG_TITLE, images: artwork(20) }),
    addedAt: addedOn(24),
  }),
  recentlyAddedEdge({
    target: episodeTarget({
      season: { series: { id: 'line', title: 'Northern Line', images: artwork(110) } },
    }),
    addedAt: addedOn(23),
  }),
  recentlyAddedEdge({
    target: seasonTarget({
      id: 'harbor-2',
      images: artwork(200),
      series: { id: 'harbor', title: 'Harbor Watch Investigations', images: artwork(200) },
    }),
    episodeCount: 8,
    addedAt: addedOn(22),
  }),
  recentlyAddedEdge({
    target: seriesTarget({ id: 'tidewater', title: 'Tidewater', images: artwork(290) }),
    episodeCount: 1250,
    addedAt: addedOn(21),
  }),
]

async function openHome(page: Page, shelves: Record<string, Edge[]>) {
  const libraries = Object.keys(shelves).map((name) => ({
    __typename: 'Library' as const,
    id: name,
    name,
    type: name === 'Shows' ? ('SERIES' as const) : ('MOVIE' as const),
  }))
  const held = { shelves, reads: 0 }
  await page.request.post(`${STUB_URL}/__test/mode`, { data: { mode: 'renewable' } })
  await page.request.post(`${STUB_URL}/api/auth/refresh`)
  await page.route('**/fake-art/*.svg', (route) => {
    const hue = /(\d+)\.svg/.exec(route.request().url())![1]
    return route.fulfill({
      contentType: 'image/svg+xml',
      body: `<svg xmlns="http://www.w3.org/2000/svg" width="342" height="513"><rect width="342" height="513" fill="hsl(${hue} 45% 35%)"/><circle cx="171" cy="200" r="90" fill="hsl(${hue} 55% 60%)"/></svg>`,
    })
  })
  await page.route('**/graphql', async (route) => {
    const { operationName, variables } = route.request().postDataJSON() as {
      operationName?: string
      variables: { libraryId: string; first: number; after: string }
    }
    if (operationName === 'RecentlyAddedPage') {
      const recentlyAdded = recentlyAddedPage(held.shelves[variables.libraryId], variables)
      const library = { __typename: 'Library', id: variables.libraryId, recentlyAdded }
      return route.fulfill({ json: { data: { library } } })
    }
    if (operationName === 'Libraries') return route.fulfill({ json: { data: { libraries } } })
    if (operationName !== 'Home') return route.continue()
    held.reads++
    return route.fulfill({
      json: {
        data: {
          continueWatching: watchingConnection([]),
          libraries: libraries.map((library) => ({
            ...library,
            recentlyAdded: recentlyAddedPage(held.shelves[library.name]),
          })),
        },
      },
    })
  })
  const socket = await routeGraphqlSocket(page)
  await page.goto('/')
  // The socket's opening reads Home once more. Every later change is live.
  await expect.poll(() => held.reads).toBe(2)
  return {
    held,
    socket,
    publish(library: string, itemId: string, edge: Edge | null) {
      socket.publish('RecentlyAddedMediaChanged', recentlyAddedChange(library, { itemId, edge }))
    },
  }
}

const shelf = (page: Page, name: string) =>
  page
    .locator('section')
    .filter({ has: page.getByRole('heading', { name: `Recently added in ${name}`, exact: true }) })

async function returnToTheTab(page: Page) {
  await page.evaluate(() => {
    for (const value of ['hidden', 'visible']) {
      Object.defineProperty(document, 'visibilityState', { value, configurable: true })
      document.dispatchEvent(new Event('visibilitychange'))
    }
  })
}

const topOf = (page: Page, text: string) =>
  page.getByRole('link', { name: text }).evaluate((node) => node.getBoundingClientRect().top)

for (const [view, viewport] of Object.entries({ phone: PHONE, desktop: DESKTOP })) {
  test.describe(`on a ${view}`, () => {
    test.use({ viewport, hasTouch: view === 'phone' })

    test('cards show their title, context and count inside their own column', async ({
      page,
    }, testInfo) => {
      await openHome(page, { Films: ONE_OF_EACH })
      const cards = shelf(page, 'Films').locator('[data-home-card]')
      await expect(cards).toHaveCount(TARGETS.length)
      for (const [index, { says }] of TARGETS.entries())
        await expect(cards.nth(index)).toContainText(says)
      // A long title ends in an ellipsis. What arrived always shows whole.
      for (const { says } of TARGETS.slice(1)) {
        const line = cards.getByText(says, { exact: true })
        expect(await line.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true)
      }

      const overflowing = await cards.evaluateAll((nodes) =>
        nodes.flatMap((node) =>
          [node, ...node.querySelectorAll('*')]
            .filter((part) => {
              const column = node.getBoundingClientRect()
              const rect = part.getBoundingClientRect()
              return rect.right > column.right + 1 || rect.left < column.left - 1
            })
            .map((part) => part.textContent),
        ),
      )
      expect(overflowing).toEqual([])
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true)
      await shelf(page, 'Films').scrollIntoViewIfNeeded()
      await page.screenshot({ path: testInfo.outputPath(`recently-added-${view}.png`) })
    })

    test('the keyboard and a click or tap open the target of each card', async ({ page }) => {
      await openHome(page, { Films: ONE_OF_EACH })
      for (const [index, { opens }] of TARGETS.entries()) {
        const card = shelf(page, 'Films').locator('[data-home-card]').nth(index)
        await card.focus()
        await page.keyboard.press('Enter')
        await page.waitForURL((url) => url.pathname + url.search === opens)
        await page.goBack()
        await (view === 'phone' ? card.tap() : card.click())
        await page.waitForURL((url) => url.pathname + url.search === opens)
        await page.goBack()
        await expect(card).toBeVisible()
      }
    })
  })
}

test.describe('while a shelf changes', () => {
  test.use({ viewport: PHONE })
  const films = Array.from({ length: 18 }, (_, index) => film({ index }))

  test('titles that arrive above leave a scrolled shelf where it is', async ({ page }) => {
    const home = await openHome(page, { Films: films })
    const reading = page.getByRole('link', { name: 'Film 9' })
    await reading.scrollIntoViewIfNeeded()
    await page.mouse.wheel(0, 0)
    const before = await topOf(page, 'Film 9')

    for (let index = 20; index < 26; index++)
      home.publish('Films', `film-${index}`, film({ index, day: 26 }))
    await expect(shelf(page, 'Films').locator('[data-home-card]')).toHaveCount(24)

    expect(Math.abs((await topOf(page, 'Film 9')) - before)).toBeLessThanOrEqual(1)
  })

  test('a focused card that moves to the front stays focused and visible', async ({ page }) => {
    const home = await openHome(page, { Films: films, Shows: [film({ index: 30, day: 24 })] })
    await page.getByRole('link', { name: 'Film 12' }).focus()
    const headingTop = () =>
      page
        .getByRole('heading', { name: 'Recently added in Films' })
        .evaluate((node) => node.getBoundingClientRect().top)
    const before = await headingTop()

    home.publish('Films', 'film-12', film({ index: 12, day: 28 }))
    await expect(shelf(page, 'Films').locator('[data-home-card]').first()).toContainText('Film 12')

    await expect(page.getByRole('link', { name: 'Film 12' })).toBeFocused()
    await expect(page.getByRole('link', { name: 'Film 12' })).toBeInViewport({ ratio: 1 })
    expect(Math.abs((await headingTop()) - before)).toBeLessThanOrEqual(1)
  })

  test('a focused card that moves to the end stays focused, visible and ready to open', async ({
    page,
  }) => {
    const home = await openHome(page, { Films: films })
    const card = page.getByRole('link', { name: 'Film 0' })
    await card.focus()

    home.publish('Films', 'film-0', film({ index: 0, day: 1 }))
    await expect(shelf(page, 'Films').locator('[data-home-card]').last()).toContainText('Film 0')

    await expect(card).toBeFocused()
    await expect(card).toBeInViewport({ ratio: 0.99 })
    await page.keyboard.press('Enter')
    await page.waitForURL('**/movie/film-0')
  })

  test('titles that arrive above a focused card leave it where it is', async ({ page }) => {
    const home = await openHome(page, { Films: films })
    await page.getByRole('link', { name: 'Film 0' }).focus()
    const places = async () => [
      await topOf(page, 'Film 0'),
      await page
        .getByRole('heading', { name: 'Recently added in Films' })
        .evaluate((node) => node.getBoundingClientRect().top),
    ]
    const before = await places()

    for (let index = 20; index < 30; index++)
      home.publish('Films', `film-${index}`, film({ index, day: 26 }))
    await expect(shelf(page, 'Films').locator('[data-home-card]')).toHaveCount(28)

    // The page and the shelf each scroll by whole pixels.
    const after = await places()
    for (const [index, place] of after.entries())
      expect(Math.abs(place - before[index])).toBeLessThan(2)
  })

  test('a focused card that the viewer scrolled away from does not pull the shelf back', async ({
    page,
  }) => {
    const home = await openHome(page, { Films: films })
    const card = page.getByRole('link', { name: 'Film 0' })
    await card.focus()
    const panel = shelf(page, 'Films').getByTestId('section-body')
    await panel.evaluate((node) => node.scrollTo(0, 800))
    await expect(card).not.toBeInViewport()

    home.publish('Films', 'film-0', film({ index: 0, day: 1 }))
    await expect(shelf(page, 'Films').locator('[data-home-card]').last()).toContainText('Film 0')

    await expect(card).toBeFocused()
    await expect(card).not.toBeInViewport()
  })

  test('a shelf that appears above leaves the shelf being read where it is', async ({ page }) => {
    const home = await openHome(page, {
      Films: [],
      Shows: films,
      Extras: [film({ index: 40, day: 24 })],
    })
    const heading = page.getByRole('heading', { name: 'Recently added in Shows' })
    const top = () => heading.evaluate((node) => node.getBoundingClientRect().top)
    await heading.evaluate((node) => node.scrollIntoView({ block: 'start' }))
    const before = await top()

    home.publish('Films', 'film-50', film({ index: 50, day: 20 }))
    await expect(page.getByRole('heading', { name: 'Recently added in Films' })).toBeAttached()

    expect(Math.abs((await top()) - before)).toBeLessThanOrEqual(1)
  })

  for (const cause of ['a return to the tab', 'a new connection']) {
    test(`focus stays on a card past the first page after ${cause}`, async ({ page }) => {
      const older = Array.from({ length: 24 }, (_, index) => film({ index }))
      const newer = Array.from({ length: 6 }, (_, index) =>
        film({ index: 45 - index, day: 31 - index }),
      )
      const home = await openHome(page, { Films: older, Shows: [film({ index: 30, day: 24 })] })
      home.held.shelves.Films = [...newer, ...older]
      for (const edge of newer) home.publish('Films', edge.node.id, edge)
      const cards = shelf(page, 'Films').locator('[data-home-card]')
      await expect(cards).toHaveCount(24)
      const last = page.getByRole('link', { name: 'Film 17' })
      await last.focus()
      const before = await topOf(page, 'Film 17')

      /** Reads Home again, which ends when the next title takes the place of the one in Shows. */
      const recover = async (index: number) => {
        home.held.shelves.Shows = [film({ index, day: 24 })]
        await (cause === 'a new connection' ? home.socket.closeAll(1001) : returnToTheTab(page))
        await expect(page.getByRole('link', { name: `Film ${index}` })).toBeAttached()
      }
      await recover(31)
      await expect(cards).toHaveCount(24)
      await expect(last).toBeFocused()
      await expect(last).toBeInViewport({ ratio: 0.99 })
      expect(Math.abs((await topOf(page, 'Film 17')) - before)).toBeLessThan(2)

      // Its removal on the server gives its place, and the focus, to the next card.
      home.held.shelves.Films = [...newer, ...older].filter(({ node }) => node.id !== 'film-17')
      await recover(32)
      await expect(last).toHaveCount(0)
      await expect(page.getByRole('link', { name: 'Film 18' })).toBeFocused()
      await page.keyboard.press('Enter')
      await page.waitForURL('**/movie/film-18')
    })
  }

  test('focus moves to the card that takes the place of a removed one', async ({ page }) => {
    const home = await openHome(page, { Films: films })
    await page.getByRole('link', { name: 'Film 12' }).focus()

    home.publish('Films', 'film-12', null)

    await expect(page.getByRole('link', { name: 'Film 13' })).toBeFocused()
    await expect(page.getByRole('link', { name: 'Film 13' })).toBeInViewport({ ratio: 1 })
  })
})
