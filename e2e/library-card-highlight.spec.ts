import { expect, test, type Page } from '@playwright/test'
import type { LibraryPageQuery } from '../src/graphql/generated/graphql'
import { LIBRARY, mediaEdge, movie } from '../src/test/libraryContentsFixtures'
import { selectedProfileState } from '../src/test/selectedProfileStateFixture'
import { paintedPixels, screenshotPixels } from './contrast'
import { RING } from './focusRing'
import { STUB_URL } from './ports'

test.use({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' })

const GRAY = [128, 128, 128]
const WHITE = [255, 255, 255]
const FOCUS_COLOR = channels(RING.outline.slice('2px solid '.length))

// Fragment spreads on Image only match in the cache when the object carries its __typename.
const GRAY_POSTER = {
  __typename: 'Image' as const,
  aspectRatio: 0.67,
  blurHash: null,
  variants: [
    { id: 'gray', size: 'MEDIUM' as const, width: 400, height: 600, url: '/gray-poster.svg' },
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
  images: [GRAY_POSTER],
}

const halfWatched = {
  ...movie({ id: 'd', title: 'Delta' }),
  selectedProfileState: selectedProfileState({
    watchStatus: 'IN_PROGRESS',
    watchProgress: { __typename: 'WatchProgress' as const, percentComplete: 50 },
  }),
  images: [GRAY_POSTER],
}

const nodes = [
  { ...movie({ id: 'a', title: 'Alpha' }), images: [GRAY_POSTER] },
  { ...movie({ id: 'b', title: 'Bravo' }), images: [GRAY_POSTER] },
  series,
  halfWatched,
]

const library: LibraryPageQuery = {
  library: {
    ...{ __typename: 'Library' as const },
    id: LIBRARY,
    name: 'Everything',
    itemCount: nodes.length,
    alphabetIndex: [],
    items: {
      edges: nodes.map((node) => mediaEdge({ cursor: `cursor-${node.id}`, node })),
      pageInfo: {
        hasNextPage: false,
        hasPreviousPage: false,
        startCursor: 'cursor-a',
        endCursor: 'cursor-d',
      },
    },
  },
}

test.beforeEach(async ({ page, request }) => {
  await request.post(`${STUB_URL}/__test/mode`, { data: { mode: 'renewable' } })
  await request.post(`${STUB_URL}/api/auth/refresh`)
  await page.route('**/gray-poster.svg', (route) =>
    route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="600"><rect width="100%" height="100%" fill="rgb(128, 128, 128)"/></svg>',
    }),
  )
  await page.route('**/graphql', async (route) => {
    const { operationName } = route.request().postDataJSON() as { operationName?: string }
    if (operationName !== 'LibraryPage') return route.continue()
    return route.fulfill({ json: { data: library } })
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
    expect(atRest).toMatchObject({ ring: GRAY, art: GRAY, artBottom: GRAY })

    await card(page, 'Bravo').hover()

    await expectHighlight(page, 'Bravo', { ring: WHITE, atRest })
    expect(await look(page, 'Alpha')).toMatchObject({ ring: GRAY, artBottom: GRAY })
  })

  test(`keyboard focus in the ${colorScheme} appearance draws the focus ring on the card, also under the pointer`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme })
    await openLibrary(page)
    const atRest = await look(page, 'Bravo')

    await card(page, 'Alpha').focus()
    await page.keyboard.press('ArrowRight')

    await expect(card(page, 'Bravo')).toBeFocused()
    // The art keeps the dark palette in both appearances, so its ring is the dark surfaces' one.
    await expectHighlight(page, 'Bravo', { ring: FOCUS_COLOR, atRest })
    await expect(card(page, 'Bravo')).toHaveCSS('outline-style', 'none')
    expect(await look(page, 'Alpha')).toMatchObject({ ring: GRAY, artBottom: GRAY })

    await card(page, 'Bravo').hover()
    await expectHighlight(page, 'Bravo', { ring: FOCUS_COLOR, atRest })
  })
}

test('a card focused by a press of the pointer shows only the hover state', async ({ page }) => {
  await openLibrary(page)
  const atRest = await look(page, 'Bravo')
  await card(page, 'Bravo').hover()
  await page.mouse.down()

  await expect(card(page, 'Bravo')).toBeFocused()
  await expectHighlight(page, 'Bravo', { ring: WHITE, atRest })
})

test('a series card and a movie card show the same state', async ({ page }) => {
  await openLibrary(page)
  await card(page, 'Bravo').hover()
  const hoveredMovie = await look(page, 'Bravo')
  await card(page, 'Charlie').hover()

  expect(await look(page, 'Charlie')).toEqual(hoveredMovie)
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

test('no poster color shows past the ring at the rounded corners', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' })
  await openLibrary(page)
  await card(page, 'Bravo').hover()
  await expectRing(page, 'Bravo', WHITE)

  const { x, y } = await artBox(page, 'Bravo')
  const [ground] = await colorAt(page, x + 1, y - 8)
  // This square holds only the page, the ring and the smoothed edge between them.
  const clip = { x: Math.round(x), y: Math.round(y), width: 4, height: 4 }
  const corner = await screenshotPixels(page, await page.screenshot({ clip }))
  expect(Math.min(...corner.map(([red]) => red))).toBeGreaterThanOrEqual(ground - 5)
})

test('the shadow stays beneath its card, clear of the next poster and of the edge of the grid', async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: 'light' })
  await openLibrary(page)
  await card(page, 'Bravo').hover()
  await expectRing(page, 'Bravo', WHITE)
  const alpha = await artBox(page, 'Alpha')
  const [nextPoster] = await colorAt(page, alpha.x + alpha.width - 2, alpha.y + alpha.height / 2)
  expect(GRAY[0] - nextPoster).toBeLessThanOrEqual(1)

  await card(page, 'Alpha').hover()
  await expectRing(page, 'Alpha', WHITE)
  const below = alpha.y + alpha.height + 3
  // One pixel clear of the edge on each side, which can fall inside a pixel.
  const [outside] = await colorAt(page, alpha.x - 2, below)
  const [inside] = await colorAt(page, alpha.x + 1, below)
  // The grid clips at the card's left edge, where a step this small does not read as a line.
  expect(outside - inside).toBeLessThanOrEqual(10)
})

test('the highlighted card moves nothing and leaves its title as bright as before', async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: 'dark' })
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
  const title = card(page, 'Bravo').getByTestId('poster-title')
  const boxesAtRest = await boxes()
  const titleAtRest = await paintedPixels(title)
  await card(page, 'Bravo').hover()
  await expectRing(page, 'Bravo', WHITE)

  expect(await boxes()).toEqual(boxesAtRest)
  const highlighted = await paintedPixels(title)
  const dimmedBy = titleAtRest
    .map(([red], pixel) => ({ red, dimmedBy: red - highlighted[pixel][0] }))
    .filter(({ red }) => red > 200)
    .map((letterPixel) => letterPixel.dimmedBy)
  expect(dimmedBy.length).toBeGreaterThan(0)
  expect(Math.max(...dimmedBy)).toBeLessThanOrEqual(1)
})

for (const { reducedMotion, transitions } of [
  { reducedMotion: 'no-preference', transitions: true },
  { reducedMotion: 'reduce', transitions: false },
] as const) {
  test(`the state ${transitions ? 'fades in' : 'appears at once'} when the motion preference is ${reducedMotion}`, async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion })
    await openLibrary(page)
    const started = page.evaluate(
      () =>
        new Promise<boolean>((resolve) => {
          document.addEventListener('transitionrun', () => resolve(true), { once: true })
          document.addEventListener('settled', () => resolve(false), { once: true })
        }),
    )
    await card(page, 'Bravo').hover()
    await expectRing(page, 'Bravo', WHITE)
    await page.evaluate(() => document.dispatchEvent(new Event('settled')))

    expect(await started).toBe(transitions)
  })
}

// Opens the library and waits until every poster has faded in.
async function openLibrary(page: Page) {
  await page.goto(`/library/${LIBRARY}`)
  for (const { title } of nodes) {
    await expect.poll(async () => (await look(page, title)).art).toEqual(GRAY)
  }
}

function grid(page: Page) {
  return page.getByRole('grid', { name: 'Items' })
}

function card(page: Page, title: string) {
  return grid(page).getByRole('link', { name: new RegExp(title) })
}

async function artBox(page: Page, title: string) {
  const image = card(page, title).getByRole('img', { name: title })
  await expect(image).toBeVisible()
  return (await image.boundingBox())!
}

/** The colors painted on and around a card's art, at the places where its state shows. */
async function look(page: Page, title: string) {
  const { x, y, width, height } = await artBox(page, title)
  const center = x + width / 2
  return {
    ring: await colorAt(page, x + 1, y + height / 4),
    art: await colorAt(page, x + 6, y + height / 4),
    artBottom: await colorAt(page, center, y + height - 12),
    beneath: await colorAt(page, center, y + height + 3),
  }
}

async function expectRing(page: Page, title: string, color: number[]) {
  await expect.poll(async () => (await look(page, title)).ring).toEqual(color)
}

async function expectHighlight(
  page: Page,
  title: string,
  { ring, atRest }: { ring: number[]; atRest: Awaited<ReturnType<typeof look>> },
) {
  await expectRing(page, title, ring)
  const { art, artBottom, beneath } = await look(page, title)
  expect(art).toEqual(GRAY)
  expect(artBottom[0]).toBeLessThan(GRAY[0] / 2)
  expect(beneath[0]).toBeLessThan(atRest.beneath[0])
}

async function colorAt(page: Page, x: number, y: number) {
  const clip = { x: Math.floor(x), y: Math.floor(y), width: 1, height: 1 }
  const [color] = await screenshotPixels(page, await page.screenshot({ clip }))
  return color
}

function channels(color: string) {
  return color.match(/\d+/g)!.map(Number)
}
