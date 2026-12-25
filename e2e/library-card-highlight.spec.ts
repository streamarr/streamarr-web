import { expect, test, type Page } from '@playwright/test'
import type { LibraryPageQuery } from '../src/graphql/generated/graphql'
import { LIBRARY, mediaEdge, movie } from '../src/test/libraryContentsFixtures'
import { selectedProfileState } from '../src/test/selectedProfileStateFixture'
import { contrast, paintedPixels, screenshotPixels } from './contrast'
import { LIGHT_RING, RING } from './focusRing'
import { STUB_URL } from './ports'

test.use({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' })

const GRAY = [128, 128, 128]
const WHITE = [255, 255, 255]
const BLACK = [0, 0, 0]
// From the art to the middle of the focus ring, which is two pixels wide and two pixels away.
const RING_DISTANCE = 3
const FOCUS_COLOR = { light: ringColor(LIGHT_RING), dark: ringColor(RING) }

// Fragment spreads on Image only match in the cache when the object carries its __typename.
const POSTER = {
  __typename: 'Image' as const,
  aspectRatio: 0.67,
  blurHash: null,
  variants: [
    { id: 'plain', size: 'MEDIUM' as const, width: 400, height: 600, url: '/plain-poster.svg' },
  ],
}

const series = {
  __typename: 'Series' as const,
  id: 'c',
  title: 'Charlie',
  titleSort: 'Charlie',
  firstAirDate: '2024-01-01',
  seasons: [{ __typename: 'Season' as const, id: 'c-1' }],
  selectedProfileState: selectedProfileState(),
  images: [POSTER],
}

const halfWatched = {
  ...movie({ id: 'd', title: 'Delta' }),
  selectedProfileState: selectedProfileState({
    watchStatus: 'IN_PROGRESS',
    watchProgress: { __typename: 'WatchProgress' as const, percentComplete: 50 },
  }),
  images: [POSTER],
}

const nodes = [
  { ...movie({ id: 'a', title: 'Alpha' }), images: [POSTER] },
  { ...movie({ id: 'b', title: 'Bravo' }), images: [POSTER] },
  series,
  halfWatched,
]

// More rows than the screen holds, at any width.
const manyMovies = Array.from({ length: 60 }, (_, index) => ({
  ...movie({ id: `many-${index}`, title: `Movie ${index}` }),
  images: [POSTER],
}))

let poster: number[]
let titles: (typeof nodes)[number][]

test.beforeEach(async ({ page, request }) => {
  poster = GRAY
  titles = nodes
  await request.post(`${STUB_URL}/__test/mode`, { data: { mode: 'renewable' } })
  await request.post(`${STUB_URL}/api/auth/refresh`)
  await page.route('**/plain-poster.svg', (route) =>
    route.fulfill({
      contentType: 'image/svg+xml',
      body: `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="600"><rect width="100%" height="100%" fill="rgb(${poster.join()})"/></svg>`,
    }),
  )
  await page.route('**/graphql', async (route) => {
    const { operationName } = route.request().postDataJSON() as { operationName?: string }
    if (operationName !== 'LibraryPage') return route.continue()
    return route.fulfill({ json: { data: libraryOf(titles) } })
  })
  await page.emulateMedia({ reducedMotion: 'reduce' })
})

for (const colorScheme of ['light', 'dark'] as const) {
  test(`hovering a card in the ${colorScheme} appearance draws a white ring, the scrim and the shadow`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme })
    await openLibrary(page)
    const atRest = await look(page, 'Bravo')
    expect(atRest).toMatchObject({ edge: GRAY, art: GRAY, artBottom: GRAY })
    const [, , , ground] = await around(page, 'Bravo', 10)
    expect(atRest.beneath).toEqual(ground)

    await card(page, 'Bravo').hover()

    await expectHoverState(page, 'Bravo', atRest)
    expect(await around(page, 'Bravo', RING_DISTANCE)).not.toContainEqual(FOCUS_COLOR[colorScheme])
    expect(await look(page, 'Alpha')).toMatchObject({ edge: GRAY, artBottom: GRAY })
  })

  test(`keyboard focus in the ${colorScheme} appearance draws the focus ring around the poster, also under the pointer`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme })
    await openLibrary(page)
    const atRest = await look(page, 'Bravo')

    await card(page, 'Alpha').focus()
    await page.keyboard.press('ArrowRight')

    await expect(card(page, 'Bravo')).toBeFocused()
    await expectFocusState(page, 'Bravo', { ring: FOCUS_COLOR[colorScheme], atRest })
    await expect(card(page, 'Bravo')).toHaveCSS('outline-style', 'none')
    expect(await look(page, 'Alpha')).toMatchObject({ edge: GRAY, artBottom: GRAY })

    await card(page, 'Bravo').hover()
    await expectFocusState(page, 'Bravo', { ring: FOCUS_COLOR[colorScheme], atRest })
  })

  for (const [shade, color] of [
    ['dark', BLACK],
    ['pale', WHITE],
  ] as const) {
    test(`the focus ring stands out around a ${shade} poster in the ${colorScheme} appearance`, async ({
      page,
    }) => {
      poster = color
      await page.emulateMedia({ colorScheme })
      await openLibrary(page)
      await card(page, 'Alpha').focus()
      await page.keyboard.press('ArrowRight')
      await expectFocusRing(page, 'Bravo', FOCUS_COLOR[colorScheme])

      const besideTheRing = [
        ...(await around(page, 'Bravo', RING_DISTANCE - 2)),
        ...(await around(page, 'Bravo', RING_DISTANCE + 2)),
      ]
      const ratios = besideTheRing.map((beside) => contrast(FOCUS_COLOR[colorScheme], beside))
      // WCAG 1.4.11 asks for 3:1 between a focus indicator and the colors beside it.
      expect(Math.min(...ratios)).toBeGreaterThanOrEqual(3)
    })
  }
}

for (const viewport of [
  { width: 1440, height: 900 },
  { width: 375, height: 667 },
]) {
  test(`the grid never cuts the focus ring off at ${viewport.width}x${viewport.height}`, async ({
    page,
  }) => {
    titles = manyMovies
    await page.setViewportSize(viewport)
    await page.emulateMedia({ colorScheme: 'dark' })
    await openLibrary(page)
    const columns = await grid(page).getByRole('row').first().getByRole('gridcell').count()
    const press = async (key: string, index: number) => {
      await page.keyboard.press(key)
      await expect(card(page, `Movie ${index}`)).toBeFocused()
      await expectFocusRing(page, `Movie ${index}`, FOCUS_COLOR.dark)
    }

    await card(page, 'Movie 1').focus()
    await press('Home', 0)
    await press('End', columns - 1)
    // Down past the bottom of the screen, then up past its top, so the grid scrolls both ways.
    for (const row of [1, 2, 3, 4]) await press('ArrowDown', (row + 1) * columns - 1)
    for (const row of [3, 2, 1, 0]) await press('ArrowUp', (row + 1) * columns - 1)
  })
}

test('a card focused by a press of the pointer shows only the hover state', async ({ page }) => {
  await openLibrary(page)
  const atRest = await look(page, 'Bravo')
  await card(page, 'Bravo').hover()
  await page.mouse.down()

  await expect(card(page, 'Bravo')).toBeFocused()
  await expectHoverState(page, 'Bravo', atRest)
  await expect(card(page, 'Bravo')).toHaveCSS('outline-style', 'none')
  expect(await around(page, 'Bravo', RING_DISTANCE)).not.toContainEqual(FOCUS_COLOR.light)
})

test.describe('on a touch screen', () => {
  test.skip(({ browserName }) => browserName === 'firefox', 'Firefox cannot emulate a phone') // NOSONAR: Playwright refuses isMobile in Firefox
  test.use({ hasTouch: true, isMobile: true })

  test('a tap leaves no highlight behind on the card', async ({ page }) => {
    await openLibrary(page)
    const atRest = await look(page, 'Bravo')
    // The viewer stays in the library, as after a long press or a tap that goes nowhere.
    await page.evaluate(() =>
      document.addEventListener('click', (event) => event.preventDefault(), { capture: true }),
    )
    await card(page, 'Bravo').tap()

    await expect(card(page, 'Bravo')).toBeFocused()
    // The browser flashes a tapped link; only a highlight that stays keeps this from settling.
    await expect.poll(() => look(page, 'Bravo')).toEqual(atRest)
  })
})

test('a series card shows the same states as a movie card', async ({ page }) => {
  await openLibrary(page)
  const atRest = await look(page, 'Charlie')
  await card(page, 'Bravo').hover()
  await expectHoverRing(page, 'Bravo')
  const hoveredMovie = await look(page, 'Bravo')

  await card(page, 'Charlie').hover()
  await expectHoverState(page, 'Charlie', atRest)
  expect(await look(page, 'Charlie')).toEqual(hoveredMovie)

  await card(page, 'Bravo').focus()
  await page.keyboard.press('ArrowRight')
  await expect(card(page, 'Charlie')).toBeFocused()
  await expectFocusState(page, 'Charlie', { ring: FOCUS_COLOR.light, atRest })
})

test('the scrim leaves the progress bar as bright as before, with the ring drawn over it', async ({
  page,
}) => {
  await openLibrary(page)
  const bar = async () => {
    const { x, y, width, height } = await artBox(page, 'Delta')
    return {
      watched: await colorAt(page, x + width / 4, y + height - 3),
      unwatchedEdge: await colorAt(page, x + (width * 3) / 4, y + height - 1),
    }
  }
  const atRest = await bar()
  expect(atRest.watched).toEqual(WHITE)
  expect(atRest.unwatchedEdge).not.toEqual(WHITE)
  await card(page, 'Delta').hover()

  await expect.poll(bar).toEqual({ watched: WHITE, unwatchedEdge: WHITE })
})

test('neither the poster nor the scrim shows past the hover ring', async ({ page }) => {
  poster = BLACK
  await page.emulateMedia({ colorScheme: 'light' })
  await openLibrary(page)
  await card(page, 'Bravo').hover()
  await expectHoverRing(page, 'Bravo')

  const { x, y, width, height } = await artBox(page, 'Bravo')
  const [left, right] = [Math.round(x), Math.round(x + width)]
  const [top, bottom] = [Math.round(y), Math.round(y + height)]
  const darkest = async (clip: { x: number; y: number; width: number; height: number }) =>
    Math.min(...(await screenshotPixels(page, await page.screenshot({ clip }))).flat())
  // Each square holds only the page, the ring and the smoothed edge between them, so the page
  // right above or below it is as dark as it may get.
  for (const cornerX of [left, right - 4]) {
    const above = await darkest({ x: cornerX, y: top - 2, width: 4, height: 1 })
    const topCorner = await darkest({ x: cornerX, y: top, width: 4, height: 4 })
    expect(topCorner).toBeGreaterThanOrEqual(above - 3)
    const below = await darkest({ x: cornerX, y: bottom + 1, width: 4, height: 1 })
    const bottomCorner = await darkest({ x: cornerX, y: bottom - 4, width: 4, height: 4 })
    expect(bottomCorner).toBeGreaterThanOrEqual(below - 3)
  }
  // The side of a card can fall inside a pixel, which holds some of the ring and some of the page.
  // Read below the corner and above the shadow, which darkens the page further down.
  const besideTheArt = await darkest({ x: right + 2, y: top + 14, width: 1, height: 4 })
  const side = await darkest({ x: Math.floor(x + width), y: top + 14, width: 1, height: 4 })
  expect(side).toBeGreaterThanOrEqual(besideTheArt - 3)
})

test('the shadow stays beneath its card, clear of the next poster and of the edge of the grid', async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: 'light' })
  await openLibrary(page)
  await card(page, 'Bravo').hover()
  await expectHoverRing(page, 'Bravo')
  const alpha = await artBox(page, 'Alpha')
  // The shadow spreads widest at the foot of the card.
  const [nextPoster] = await colorAt(page, alpha.x + alpha.width - 2, alpha.y + alpha.height - 12)
  expect(GRAY[0] - nextPoster).toBeLessThanOrEqual(1)

  await card(page, 'Alpha').hover()
  await expectHoverRing(page, 'Alpha')
  const below = alpha.y + alpha.height + 3
  const gridEdge = alpha.x - 4
  // One pixel clear of the edge on each side, which can fall inside a pixel.
  const [outside] = await colorAt(page, gridEdge - 2, below)
  const [inside] = await colorAt(page, gridEdge + 1, below)
  // The grid clips the shadow there, where a step this small does not read as a line.
  expect(outside - inside).toBeLessThanOrEqual(10)
})

test('a highlighted card moves no card in any row', async ({ page }) => {
  titles = manyMovies
  await openLibrary(page)
  const boxes = () =>
    grid(page)
      .getByRole('gridcell')
      .evaluateAll((cells) =>
        cells.map((cell) => {
          const { x, y, width, height } = cell.getBoundingClientRect()
          return { x, y, width, height }
        }),
      )
  const atRest = await boxes()
  expect(new Set(atRest.map(({ y }) => y)).size).toBeGreaterThan(1)

  await card(page, 'Movie 1').hover()
  await expectHoverRing(page, 'Movie 1')
  expect(await boxes()).toEqual(atRest)

  await card(page, 'Movie 0').focus()
  await page.keyboard.press('ArrowRight')
  await expectFocusRing(page, 'Movie 1', FOCUS_COLOR.light)
  expect(await boxes()).toEqual(atRest)
})

test('the room for the focus ring leaves the first card in line with the screen around it', async ({
  page,
}) => {
  await openLibrary(page)
  const art = await artBox(page, 'Alpha')
  const heading = (await page.getByRole('heading', { name: 'Everything' }).boundingBox())!
  const rail = (await page.getByRole('navigation', { name: 'Jump to letter' }).boundingBox())!

  expect(art.x).toBeCloseTo(heading.x, 1)
  expect(art.y).toBeCloseTo(rail.y, 1)
})

test('the corners of a poster are rounded to ten pixels', async ({ page }) => {
  await openLibrary(page)
  await expect(card(page, 'Bravo').getByTestId('poster-art')).toHaveCSS('border-radius', '10px')
})

test('the shadow of a hovered card leaves its title as bright as before', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' })
  await openLibrary(page)
  const title = card(page, 'Bravo').getByTestId('poster-title')
  const atRest = await paintedPixels(title)
  await card(page, 'Bravo').hover()
  await expectHoverRing(page, 'Bravo')

  const highlighted = await paintedPixels(title)
  const dimmedBy = atRest
    .map(([red], pixel) => ({ red, dimmedBy: red - highlighted[pixel][0] }))
    .filter(({ red }) => red > 200)
    .map((letterPixel) => letterPixel.dimmedBy)
  expect(dimmedBy.length).toBeGreaterThan(0)
  expect(Math.max(...dimmedBy)).toBeLessThanOrEqual(1)
})

for (const { reducedMotion, fading } of [
  { reducedMotion: 'no-preference', fading: ['::after opacity', '::before opacity', 'box-shadow'] },
  { reducedMotion: 'reduce', fading: [] },
] as const) {
  test(`the ring, the scrim and the shadow ${fading.length ? 'fade in' : 'appear at once'} when the motion preference is ${reducedMotion}`, async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion })
    await openLibrary(page)
    const transitions = await page.evaluateHandle(() => {
      const started: string[] = []
      document.addEventListener('transitionrun', ({ pseudoElement, propertyName }) =>
        started.push(`${pseudoElement} ${propertyName}`.trim()),
      )
      return started
    })
    await card(page, 'Bravo').hover()
    await expectHoverRing(page, 'Bravo')

    expect((await transitions.jsonValue()).toSorted()).toEqual(fading)
  })
}

function libraryOf(items: typeof titles): LibraryPageQuery {
  return {
    library: {
      ...{ __typename: 'Library' as const },
      id: LIBRARY,
      name: 'Everything',
      itemCount: items.length,
      alphabetIndex: [],
      items: {
        edges: items.map((node) => mediaEdge({ cursor: `cursor-${node.id}`, node })),
        pageInfo: {
          hasNextPage: false,
          hasPreviousPage: false,
          startCursor: `cursor-${items[0].id}`,
          endCursor: `cursor-${items.at(-1)!.id}`,
        },
      },
    },
  }
}

// Opens the library and waits until the posters of the first row have faded in.
async function openLibrary(page: Page) {
  await page.goto(`/library/${LIBRARY}`)
  const firstRow = grid(page).getByRole('row').first().getByRole('img')
  await expect(firstRow.first()).toBeVisible()
  for (const image of await firstRow.all()) {
    const title = (await image.getAttribute('alt'))!
    await expect.poll(async () => (await look(page, title)).art).toEqual(poster)
  }
}

function grid(page: Page) {
  return page.getByRole('grid', { name: 'Items' })
}

function card(page: Page, title: string) {
  return grid(page).getByRole('link', { name: new RegExp(`^${title}\\b`) })
}

async function artBox(page: Page, title: string) {
  const image = card(page, title).getByRole('img', { name: title })
  await expect(image).toBeVisible()
  return (await image.boundingBox())!
}

// The colors painted on and beneath a card's art, at the places where its state shows.
async function look(page: Page, title: string) {
  const { x, y, width, height } = await artBox(page, title)
  const center = x + width / 2
  return {
    edge: await colorAt(page, x + 1, y + height / 4),
    art: await colorAt(page, x + 6, y + height / 4),
    artBottom: await colorAt(page, center, y + height - 12),
    beneath: await colorAt(page, center, y + height + 5),
  }
}

// The color this far outside a card's art, above it, to its right, beneath it and to its left.
async function around(page: Page, title: string, distance: number) {
  const { x, y, width, height } = await artBox(page, title)
  return [
    await colorAt(page, x + width / 2, y - distance),
    await colorAt(page, x + width + distance, y + height / 4),
    await colorAt(page, x + width / 2, y + height + distance),
    await colorAt(page, x - distance, y + height / 4),
  ]
}

async function expectFocusRing(page: Page, title: string, color: number[]) {
  await expect
    .poll(() => around(page, title, RING_DISTANCE))
    .toEqual(Array.from({ length: 4 }, () => color))
}

async function expectHoverRing(page: Page, title: string) {
  await expect.poll(async () => (await look(page, title)).edge).toEqual(WHITE)
}

type Look = Awaited<ReturnType<typeof look>>

async function expectHoverState(page: Page, title: string, atRest: Look) {
  await expectHoverRing(page, title)
  const { art, artBottom, beneath } = await look(page, title)
  expect(art).toEqual(GRAY)
  expect(artBottom[0]).toBeLessThan(GRAY[0] / 2)
  expect(beneath[0]).toBeLessThan(atRest.beneath[0])
}

// No shadow: it would darken the page beside the ring.
async function expectFocusState(
  page: Page,
  title: string,
  { ring, atRest }: { ring: number[]; atRest: Look },
) {
  await expectFocusRing(page, title, ring)
  const { artBottom, ...elsewhere } = await look(page, title)
  expect(artBottom[0]).toBeLessThan(GRAY[0] / 2)
  expect(elsewhere).toEqual({ edge: GRAY, art: GRAY, beneath: atRest.beneath })
}

async function colorAt(page: Page, x: number, y: number) {
  const clip = { x: Math.floor(x), y: Math.floor(y), width: 1, height: 1 }
  const [color] = await screenshotPixels(page, await page.screenshot({ clip }))
  return color
}

function ringColor({ outline }: { outline: string }) {
  return outline.slice('2px solid '.length).match(/\d+/g)!.map(Number)
}
