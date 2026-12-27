import { deferred } from '../src/test/deferred'
import { selectedProfileState } from '../src/test/selectedProfileStateFixture'
import { watchingConnection } from '../src/test/continueWatchingFixtures'
import {
  movieItem,
  poster,
  recentlyAddedEdge,
  recentlyAddedShelf,
} from '../src/test/recentlyAddedFixtures'
import { expect, test, type Page } from '@playwright/test'
import type { HomeQuery } from '../src/graphql/generated/graphql'
import {
  actionButtonRadius,
  BARELY_READABLE,
  cornerRadii,
  expectHoverMovesTheFill,
} from './actionButton'
import { routeGraphqlSocket } from './graphqlSocket'
import { STUB_URL } from './ports'

test.use({ viewport: { width: 375, height: 667 }, serviceWorkers: 'block' })

const FEATURED_TITLE = 'A Journey Beyond the Northern Lights'

function movie(index: number) {
  return {
    __typename: 'Movie' as const,
    id: `home-movie-${index}`,
    title: index === 0 ? FEATURED_TITLE : `Movie ${index}`,
    titleSort: `Movie ${index}`,
    tagline: 'An unexpected adventure.',
    summary:
      'A group of friends travels beyond familiar places and discovers a world full of surprises.',
    runtime: 142,
    releaseDate: '2024-01-01',
    addedAt: '2026-08-26T12:00:00Z',
    genres: [
      { id: 'drama', name: 'Drama' },
      { id: 'adventure', name: 'Adventure' },
    ],
    images: [],
    backdropImages: [],
    selectedProfileState: selectedProfileState({
      watchStatus: 'IN_PROGRESS',
      watchProgress: { positionSeconds: 600, percentComplete: 25, durationSeconds: 2400 },
    }),
    files: [{ id: `home-file-${index}` }],
  }
}

const home: HomeQuery = {
  continueWatching: watchingConnection([
    ...Array.from({ length: 5 }, (_, index) => movie(index)),
    { ...movie(5), files: [] },
  ]),
  libraries: ['Movies', 'Family movies', 'Documentaries'].map((name, libraryIndex) => ({
    __typename: 'Library',
    id: `home-library-${libraryIndex}`,
    name,
    type: 'MOVIE',
    recentlyAdded: recentlyAddedShelf(
      Array.from({ length: 18 }, (_, index) =>
        recentlyAddedEdge({
          item: movieItem(movie(10 + libraryIndex * 18 + index)),
          addedAt: new Date(Date.UTC(2026, 7, 28) - index * 3_600_000).toISOString(),
        }),
      ),
    ),
  })),
}

test.beforeEach(async ({ page, request }) => {
  await request.post(`${STUB_URL}/__test/mode`, { data: { mode: 'renewable' } })
  await request.post(`${STUB_URL}/api/auth/refresh`)
  await page.route('**/graphql', async (route) => {
    const { operationName } = route.request().postDataJSON() as { operationName?: string }
    if (operationName === 'Home') return route.fulfill({ json: { data: home } })
    if (operationName === 'Libraries')
      return route.fulfill({ json: { data: { libraries: home.libraries } } })
    return route.continue()
  })
  await page.goto('/')
  await expect(page.getByRole('heading', { name: FEATURED_TITLE })).toBeVisible()
})

// Fragment spreads on Image only match in the cache when the object carries its __typename.
const WHITE_BACKDROP = {
  __typename: 'Image' as const,
  aspectRatio: 1.78,
  blurHash: null,
  ambientColors: null,
  variants: [{ id: 'white', size: 'LARGE', width: 1920, height: 1080, url: '/white-backdrop.svg' }],
}

// The red channel of each screenshot pixel in the box, row by row; the hero's pixels are grey.
async function redChannel(
  page: Page,
  clip: { x: number; y: number; width: number; height: number },
): Promise<number[][]> {
  const png = await page.screenshot({ clip })
  return page.evaluate(async (base64) => {
    const image = new Image()
    image.src = `data:image/png;base64,${base64}`
    await image.decode()
    const canvas = document.createElement('canvas')
    canvas.width = image.width
    canvas.height = image.height
    const context = canvas.getContext('2d')
    if (!context) {
      throw new Error('no 2D canvas to read the screenshot')
    }
    context.drawImage(image, 0, 0)
    const { data } = context.getImageData(0, 0, image.width, image.height)
    return Array.from({ length: image.height }, (_, row) =>
      Array.from({ length: image.width }, (_, column) => data[(row * image.width + column) * 4]),
    )
  }, png.toString('base64'))
}

test('the hero scrim darkens a bright backdrop out to the edge of its rounded corners', async ({
  page,
}) => {
  await page.route('**/white-backdrop.svg', (route) =>
    route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="1920" height="1080"><rect width="100%" height="100%" fill="#fff"/></svg>',
    }),
  )
  await page.route('**/graphql', async (route) => {
    const { operationName } = route.request().postDataJSON() as { operationName?: string }
    if (operationName !== 'Home') return route.fallback()
    const featured = { ...movie(0), images: [WHITE_BACKDROP] }
    return route.fulfill({
      json: { data: { ...home, continueWatching: watchingConnection([featured]) } },
    })
  })
  await page.reload()

  const hero = (await page.getByTestId('billboard-hero').boundingBox())!
  const size = 24
  // No scrim reaches the top-right corner, so the backdrop shows there once it has faded in.
  const topRight = { x: hero.x + hero.width - size, y: hero.y + size, width: 1, height: 1 }
  await expect.poll(async () => (await redChannel(page, topRight))[0][0]).toBeGreaterThan(250)

  const corner = await redChannel(page, { x: hero.x, y: hero.y, width: size, height: size })
  const outside = corner[0][0]
  // The box's right-hand column lies inside the hero, past the curve, where the scrim is lightest.
  const inside = Math.max(...corner.map((row) => row[row.length - 1]))
  // An edge pixel blends the page behind the hero with the hero, so it can't outshine both.
  expect(Math.max(...corner.flat())).toBeLessThanOrEqual(Math.max(outside, inside) + 2)
})

test('the billboard tagline sits upright under the title', async ({ page }) => {
  const hero = page.getByTestId('billboard-hero')
  const tagline = hero.getByText('An unexpected adventure.', { exact: true })
  await expect(tagline).toHaveCSS('font-style', 'normal')
  const title = await hero.getByRole('heading', { level: 1, name: FEATURED_TITLE }).boundingBox()
  const taglineBox = await tagline.boundingBox()
  expect(taglineBox!.y).toBeGreaterThanOrEqual(title!.y + title!.height)
})

test('the billboard action rounds its corners like every action button', async ({ page }) => {
  const action = page
    .getByTestId('billboard-hero')
    .getByRole('link', { name: 'Resume', exact: true })
  expect(await cornerRadii([action])).toEqual([await actionButtonRadius(page)])
})

test('the billboard action takes the selection color when the title has no ambient colors', async ({
  page,
}) => {
  const action = page
    .getByTestId('billboard-hero')
    .getByRole('link', { name: 'Resume', exact: true })
  await expect(page.getByTestId('billboard-hero')).toHaveCSS('color-scheme', 'dark')
  await expect(action).toHaveCSS('background-image', 'none')
  await expect(action).toHaveCSS(
    'background-color',
    await resolvedColor(page, '--selection-active'),
  )
  await expect(action).toHaveCSS('color', await resolvedColor(page, '--color-white'))
})

/** Reloads Home with a featured title of these colors. */
async function featureTitleOf(page: Page, colors: { accent: string; onAccent: string }) {
  const featured = {
    ...movie(0),
    images: [
      {
        // Fragment spreads on Image only match in the cache when the object carries its __typename.
        __typename: 'Image' as const,
        aspectRatio: 1.78,
        blurHash: null,
        ambientColors: {
          topLeft: '#071f1b',
          topRight: '#071f1b',
          bottomRight: '#071f1b',
          bottomLeft: '#071f1b',
          primary: '#0d322c',
          theme: {
            base: '#071f1b',
            panel: '#0e3b34',
            selected: '#123f38',
            ...colors,
            textPrimary: '#ffffff',
            textSecondary: '#b9d6cf',
          },
        },
        variants: [],
      },
    ],
  }
  const tinted: HomeQuery = {
    ...home,
    continueWatching: watchingConnection([
      featured,
      ...Array.from({ length: 4 }, (_, i) => movie(i + 1)),
    ]),
  }
  await page.route('**/graphql', async (route) => {
    const { operationName } = route.request().postDataJSON() as { operationName?: string }
    if (operationName === 'Home') return route.fulfill({ json: { data: tinted } })
    return route.fallback()
  })
  await page.reload()
}

test("the billboard action takes the featured title's accent", async ({ page }) => {
  await featureTitleOf(page, { accent: '#6fe0bf', onAccent: '#06231c' })

  const action = page
    .getByTestId('billboard-hero')
    .getByRole('link', { name: 'Resume', exact: true })
  await expect(page.getByTestId('billboard-hero')).toHaveCSS('color-scheme', 'dark')
  await expect(action).toHaveCSS('background-image', 'none')
  await expect(action).toHaveCSS('background-color', 'rgb(111, 224, 191)')
  await expect(action).toHaveCSS('color', 'rgb(6, 35, 28)')
})

test("a hover moves the billboard action toward its words, and a title's own color away from them", async ({
  page,
}) => {
  const action = page
    .getByTestId('billboard-hero')
    .getByRole('link', { name: 'Resume', exact: true })
  await expectHoverMovesTheFill(action, 'toward its words')

  for (const colors of BARELY_READABLE) {
    await featureTitleOf(page, colors)
    await expectHoverMovesTheFill(action, 'away from its words')
  }
})

// A custom property's color as the browser computes it, for comparing with a computed style.
async function resolvedColor(page: Page, property: string) {
  return page.evaluate((name) => {
    const probe = document.createElement('span')
    probe.style.color = `var(${name})`
    document.body.append(probe)
    const color = getComputedStyle(probe).color
    probe.remove()
    return color
  }, property)
}

test('continue-watching cards fit the shelf and grow with the available width', async ({
  page,
}) => {
  const shelf = page
    .locator('section')
    .filter({ has: page.getByRole('heading', { name: 'Continue watching' }) })
  const card = shelf.getByText(FEATURED_TITLE, { exact: true }).locator('..')
  const track = shelf.getByTestId('shelf-track')
  const phoneWidth = await card.evaluate((element) => element.clientWidth)
  const shelfWidth = await track.evaluate((element) => element.clientWidth)
  expect(phoneWidth).toBeLessThanOrEqual(shelfWidth)
  expect(phoneWidth).toBeGreaterThan(shelfWidth * 0.65)
  const unavailableCard = shelf.getByText('Movie 5', { exact: true }).locator('..')
  expect(await unavailableCard.evaluate((element) => element.clientWidth)).toBe(phoneWidth)

  await page.setViewportSize({ width: 1440, height: 900 })
  await expect
    .poll(() => card.evaluate((element) => element.clientWidth))
    .toBeGreaterThan(phoneWidth)
  expect(await unavailableCard.evaluate((element) => element.clientWidth)).toBe(
    await card.evaluate((element) => element.clientWidth),
  )
  const art = await card.getByTestId('still-art').boundingBox()
  expect(art!.width / art!.height).toBeCloseTo(16 / 9, 2)
})

test('shelf cards keep a readable minimum on narrow screens without overflowing the shelf', async ({
  page,
}) => {
  const shelf = page
    .locator('section')
    .filter({ has: page.getByRole('heading', { name: 'Continue watching' }) })
  const card = shelf.getByText(FEATURED_TITLE, { exact: true }).locator('..')
  const track = shelf.getByTestId('shelf-track')
  for (const width of [320, 280]) {
    await page.setViewportSize({ width, height: 568 })
    const rootFontSize = await page.evaluate(() =>
      parseFloat(getComputedStyle(document.documentElement).fontSize),
    )
    const availableWidth = await track.evaluate((element) => element.clientWidth)
    const cardWidth = await card.evaluate((element) => element.clientWidth)
    expect(cardWidth).toBeGreaterThanOrEqual(Math.min(16 * rootFontSize, availableWidth) - 1)
    expect(cardWidth).toBeLessThanOrEqual(availableWidth)
  }
})

test('shelf arrows have comfortable minimum target sizes', async ({ page }) => {
  for (const name of ['Scroll left', 'Scroll right']) {
    const bounds = await page.getByRole('button', { name, exact: true }).boundingBox()
    expect(bounds!.width).toBeGreaterThanOrEqual(44)
    expect(bounds!.height).toBeGreaterThanOrEqual(44)
  }
})

test('the hero grows for its content and adapts to the viewport without clipping text', async ({
  page,
}, testInfo) => {
  const hero = page.getByTestId('billboard-hero')
  for (const viewport of [
    { width: 375, height: 667 },
    { width: 812, height: 375 },
    { width: 1440, height: 900 },
  ]) {
    await page.setViewportSize(viewport)
    const layout = await hero.evaluate((element) => {
      const bounds = element.getBoundingClientRect()
      const text = [...element.querySelectorAll('h1, p, a')]
      return text.map((node) => {
        const rect = node.getBoundingClientRect()
        return {
          contained:
            rect.top >= bounds.top &&
            rect.bottom <= bounds.bottom &&
            rect.left >= bounds.left &&
            rect.right <= bounds.right,
          fitsWidth: node.scrollWidth <= node.clientWidth,
        }
      })
    })
    expect(layout.every((item) => item.contained && item.fitsWidth)).toBe(true)
    await page.screenshot({ path: testInfo.outputPath(`home-${viewport.width}.png`) })
  }
  const initialHeight = await hero.evaluate((element) => element.clientHeight)
  await page.setViewportSize({ width: 1440, height: 1200 })
  await expect
    .poll(() => hero.evaluate((element) => element.clientHeight))
    .toBeGreaterThan(initialHeight)
})

test('recent libraries keep readable posters and size their scroll panels to the screen', async ({
  page,
}, testInfo) => {
  const sections = page
    .locator('section')
    .filter({ has: page.getByRole('heading', { name: /^Recently added in / }) })
  const firstSection = sections.first()
  const body = firstSection.getByTestId('section-body')
  const phoneBodyHeight = await body.evaluate((element) => element.clientHeight)
  expect(phoneBodyHeight).toBeLessThan(667 * 0.8)
  const firstPoster = firstSection.getByText('Movie 10', { exact: true }).locator('..')
  const posterWidth = await firstPoster.evaluate((element) => element.clientWidth)
  const sectionWidth = await firstSection.evaluate((element) => element.clientWidth)
  expect(posterWidth).toBeGreaterThan(375 * 0.25)
  expect(posterWidth).toBeLessThan(sectionWidth * 0.6)
  await firstSection.scrollIntoViewIfNeeded()
  await page.screenshot({ path: testInfo.outputPath('home-phone-recent.png') })

  await page.setViewportSize({ width: 1440, height: 900 })
  await expect
    .poll(() => body.evaluate((element) => element.clientHeight))
    .toBeGreaterThan(phoneBodyHeight)
  const desktopSections = await sections.evaluateAll((elements) =>
    elements.map((element) => {
      const bounds = element.getBoundingClientRect()
      return { top: bounds.top, left: bounds.left }
    }),
  )
  expect(desktopSections[0].top).toBe(desktopSections[1].top)
  expect(desktopSections[1].left).toBeGreaterThan(desktopSections[0].left)
})

test('a recently added card shows its poster', async ({ page }) => {
  await page.route('**/white-poster.svg', (route) =>
    route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="600"><rect width="100%" height="100%" fill="#fff"/></svg>',
    }),
  )
  await page.route('**/graphql', async (route) => {
    const { operationName } = route.request().postDataJSON() as { operationName?: string }
    if (operationName !== 'Home') return route.fallback()
    const item = movieItem({ ...movie(10), images: [poster('/white-poster.svg')] })
    const recentlyAdded = recentlyAddedShelf([recentlyAddedEdge({ item })])
    const library = { ...home.libraries![0], recentlyAdded }
    return route.fulfill({ json: { data: { ...home, libraries: [library] } } })
  })
  await page.reload()

  const image = page.getByRole('img', { name: 'Movie 10' })
  await image.scrollIntoViewIfNeeded()
  const middle = async () => {
    const { x, y, width, height } = (await image.boundingBox())!
    return redChannel(page, { x: x + width / 2, y: y + height / 2, width: 1, height: 1 })
  }
  await expect.poll(middle).toEqual([[255]])
})

test('recent-content panels keep enough height for a poster on short screens', async ({ page }) => {
  await page.setViewportSize({ width: 812, height: 320 })
  const section = page
    .locator('section')
    .filter({ has: page.getByRole('heading', { name: 'Recently added in Movies', exact: true }) })
  const body = section.getByTestId('section-body')
  const posterHeight = await section
    .getByText('Movie 10', { exact: true })
    .locator('..')
    .evaluate((element) => element.clientHeight)
  const visibleHeight = await body.evaluate((element) => {
    const style = getComputedStyle(element)
    return element.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)
  })
  expect(visibleHeight).toBeGreaterThanOrEqual(posterHeight)
})

test('the shelf arrows scroll smoothly, and jump at once for a viewer who prefers reduced motion', async ({
  page,
}) => {
  const shelf = page
    .locator('section')
    .filter({ has: page.getByRole('heading', { name: 'Continue watching' }) })
  const scrollRight = shelf.getByRole('button', { name: 'Scroll right', exact: true })
  const offsetRightAfterClick = () =>
    scrollRight.evaluate((button: HTMLButtonElement) => {
      const track = button
        .closest('section')!
        .querySelector<HTMLElement>('[data-testid="shelf-track"]')!
      track.scrollTo({ left: 0, behavior: 'instant' })
      button.click()
      return track.scrollLeft
    })

  expect(await offsetRightAfterClick()).toBe(0)

  await page.emulateMedia({ reducedMotion: 'reduce' })
  expect(await offsetRightAfterClick()).toBeGreaterThan(0)
})

function failed(...path: (string | number)[]) {
  return { path, message: 'Storage is offline.', extensions: { code: 'UNAVAILABLE' } }
}

async function retryShelf(page: Page, empty = false) {
  const response = deferred()
  const [movies, ...others] = home.libraries!
  await page.route('**/graphql', async (route) => {
    const { operationName } = route.request().postDataJSON() as { operationName: string }
    if (operationName === 'Home')
      return route.fulfill({
        json: {
          data: { ...home, libraries: [{ ...movies, recentlyAdded: null }, ...others] },
          errors: [failed('libraries', 0, 'recentlyAdded')],
        },
      })
    if (operationName !== 'RecentlyAdded') return route.fallback()
    await response.promise
    return route.fulfill({
      json: {
        data: {
          library: {
            __typename: 'Library',
            id: movies.id,
            recentlyAdded: empty ? recentlyAddedShelf() : movies.recentlyAdded,
          },
        },
      },
    })
  })
  await page.reload()
  const retry = page.getByRole('button', { name: 'Retry' })
  await retry.focus()
  await page.keyboard.press('Enter')
  await expect(retry).toHaveAttribute('aria-busy', 'true')
  await expect(retry).toBeFocused()
  await page.keyboard.press('Enter')
  return response.resolve
}

for (const outcome of [
  'the library moves',
  'the library disappears',
  'the viewer tabs away',
] as const) {
  test(`refresh places focus after Retry when ${outcome}`, async ({ page, browserName }) => {
    const [movies, ...others] = home.libraries!
    const response = deferred()
    let refreshing = false
    await page.route('**/graphql', async (route) => {
      const { operationName } = route.request().postDataJSON() as { operationName: string }
      if (operationName !== 'Home') return route.fallback()
      if (!refreshing)
        return route.fulfill({
          json: {
            data: { ...home, libraries: [{ ...movies, recentlyAdded: null }, ...others] },
            errors: [failed('libraries', 0, 'recentlyAdded')],
          },
        })
      await response.promise
      const libraries = outcome === 'the library disappears' ? others : [...others, movies]
      return route.fulfill({ json: { data: { ...home, libraries } } })
    })
    await page.reload()
    const retry = page.getByRole('button', { name: 'Retry' })
    await retry.focus()
    refreshing = true
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
    const next = page.getByRole('link', { name: 'See all' }).first()
    if (outcome === 'the viewer tabs away') {
      const macWebKit = browserName === 'webkit' && process.platform === 'darwin'
      await page.keyboard.press(macWebKit ? 'Alt+Tab' : 'Tab')
      await expect(next).toBeFocused()
    }
    response.resolve()
    await expect(retry).toHaveCount(0)
    const target =
      outcome === 'the library moves' ? page.getByRole('link', { name: /Movie 10/ }) : next
    await expect(target).toBeFocused()
  })
}

test('keyboard Retry keeps focus until its recovered poster appears', async ({ page }) => {
  const release = await retryShelf(page)
  release()
  await expect(page.getByRole('link', { name: /Movie 10/ })).toBeFocused()
})

test('an empty retry focuses the first control of the next library', async ({ page }) => {
  const release = await retryShelf(page, true)
  release()
  await expect(page.getByRole('link', { name: 'See all' }).first()).toBeFocused()
})

test('a late shelf leaves focus and the reading position on another poster', async ({ page }) => {
  const release = await retryShelf(page)
  const card = page.getByRole('link', { name: /Movie 32/ })
  await card.focus()
  const y = async () => (await card.boundingBox())!.y
  const initial = await y()
  release()
  await expect(page.getByRole('heading', { name: 'Recently added in Movies' })).toBeVisible()
  await expect(card).toBeFocused()
  expect(Math.abs((await y()) - initial)).toBeLessThan(2)
})

test('focus follows Retry from row to panel and then to Home navigation on empty success', async ({
  page,
}) => {
  const failing = { data: { ...home, libraries: null }, errors: [failed('libraries')] }
  const empty = { libraries: [{ ...home.libraries![0], recentlyAdded: recentlyAddedShelf() }] }
  const server = { answer: failing as object, reads: 0 }
  const asked = deferred()
  const release = deferred()
  await page.route('**/graphql', async (route) => {
    const { operationName } = route.request().postDataJSON() as { operationName: string }
    if (operationName === 'Home') {
      server.reads++
      return route.fulfill({ json: server.answer })
    }
    if (operationName !== 'HomeLibraries') return route.fallback()
    asked.resolve()
    await release.promise
    return route.fulfill({ json: { data: empty } })
  })
  await routeGraphqlSocket(page)
  await page.reload()
  // The socket's opening reads Home once more. After that, only this test starts a read.
  await expect.poll(() => server.reads).toBe(2)
  const retry = page.getByRole('button', { name: 'Retry' })
  await expect(retry).toHaveAttribute('aria-busy', 'false')
  await retry.focus()

  // Without a title being watched, the failure takes the whole panel.
  server.answer = {
    ...failing,
    data: { ...failing.data, continueWatching: watchingConnection([]) },
  }
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect(page.getByRole('main').getByRole('button', { name: 'Sign out' })).toBeVisible()
  await expect(retry).toHaveAttribute('aria-busy', 'false')
  await expect(retry).toBeFocused()

  await page.keyboard.press('Enter')
  await asked.promise
  await expect(retry).toHaveAttribute('aria-busy', 'true')
  await expect(retry).toBeFocused()
  // The recovered shelf subscribes and reads Home again, which must agree with the retry.
  server.answer = { data: { continueWatching: watchingConnection([]), ...empty } }
  release.resolve()
  await expect(page.getByRole('link', { name: 'Home' })).toBeFocused()
})

test('a panel retry moves focus to the recovered card and leaves an actionable row', async ({
  page,
}) => {
  let retrying = false
  await page.route('**/graphql', async (route) => {
    const { operationName } = route.request().postDataJSON() as { operationName: string }
    if (operationName !== 'Home') return route.fallback()
    return route.fulfill({
      json: {
        data: { continueWatching: retrying ? home.continueWatching : null, libraries: null },
        errors: retrying
          ? [failed('libraries')]
          : [failed('continueWatching'), failed('libraries')],
      },
    })
  })
  await page.reload()
  const retry = page.getByRole('button', { name: 'Retry' })
  await retry.focus()
  retrying = true
  await page.keyboard.press('Enter')
  await expect(page.getByRole('link', { name: new RegExp(FEATURED_TITLE) })).toBeFocused()
  await expect(retry).toBeEnabled()
  await expect(page.getByRole('main').getByRole('button', { name: 'Sign out' })).toHaveCount(0)
})
