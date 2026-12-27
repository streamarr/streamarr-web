import { expect, test, type Locator, type Page } from '@playwright/test'
import { contrast, paintedMark, paintedPixels, paintedText, textContrast } from './contrast'
import {
  comeBack,
  comeBackOnline,
  EXPIRED,
  expectLive,
  expectScanToShowLive,
  expireSignIn,
  goAway,
  leaveTheProfileToChoose,
  MOVIES,
  receivedRequests,
  serveWhileSignedIn,
  watchForTheToast,
} from './expiredSignIn'
import { navigateUnderServiceWorkerControl } from './serviceWorkerControl'
import { movie } from './movieDetail'
import { alexsShares } from './sharingPages'
import { signIn } from './signIn'
import { playbackSession } from './subtitleStream'
import type { LibraryPageQuery } from '../src/graphql/generated/graphql'

// Blocked workers make this a browser that can't renew a sign-in, as every page over plain HTTP is.
test.use({ serviceWorkers: 'block' })

// The page can still be reading when a test ends.
test.afterEach(({ page }) => page.unrouteAll({ behavior: 'ignoreErrors' }))

const PHONE = { width: 390, height: 844 }
const DESKTOP = { width: 1440, height: 900 }
const SHARING = '/settings/profile/sharing'
const LIBRARIES = '/settings/server/libraries'

const toastOf = (page: Page) => page.getByTestId('expired-sign-in')
const signInAgain = (page: Page) => page.getByRole('button', { name: 'Sign in again' })

async function boxOf(element: Locator) {
  const box = await element.boundingBox()
  expect(box).not.toBeNull()
  return box!
}

for (const appearance of ['dark', 'light'] as const) {
  for (const viewport of [DESKTOP, PHONE]) {
    test(`the toast stands whole and readable in the bottom right of a ${appearance} page ${viewport.width}px wide`, async ({
      page,
      request,
    }) => {
      await page.emulateMedia({ colorScheme: appearance })
      await page.setViewportSize(viewport)
      await serveWhileSignedIn(page, request, { ProfileShares: alexsShares })
      await page.goto(SHARING)
      await expect(page.getByRole('button', { name: 'Share with another Household' })).toBeVisible()

      await expireSignIn(request)
      await comeBackOnline(page)

      const sentence = page.getByText(EXPIRED)
      await expect(sentence).toBeInViewport({ ratio: 1 })
      const [toast, words, button] = await Promise.all(
        [toastOf(page), sentence, signInAgain(page)].map(boxOf),
      )
      const edge = viewport === DESKTOP ? 24 : 16
      expect(viewport.width - (toast.x + toast.width)).toBe(edge)
      expect(viewport.height - (toast.y + toast.height)).toBe(edge)
      expect(toast.x).toBeGreaterThanOrEqual(edge)
      expect(toast.width).toBeLessThanOrEqual(480)
      const buttonIsBeside = button.x >= words.x + words.width
      expect(buttonIsBeside).toBe(viewport === DESKTOP)
      if (!buttonIsBeside) expect(button.y).toBeGreaterThanOrEqual(words.y + words.height)

      expect(textContrast(await paintedText(sentence))).toBeGreaterThanOrEqual(4.5)
      expect(textContrast(await paintedText(signInAgain(page)))).toBeGreaterThanOrEqual(4.5)
      const lock = paintedMark(await paintedPixels(toastOf(page).locator('svg')))
      expect(contrast(lock.mark, lock.backdrop)).toBeGreaterThanOrEqual(3)
    })
  }
}

test('a screen reader hears the sentence once, and the person goes on typing', async ({
  page,
  request,
}) => {
  await serveWhileSignedIn(page, request, { ProfileShares: alexsShares })
  await page.goto(SHARING)
  await page.getByRole('button', { name: 'Share with another Household' }).click()
  const field = page.getByRole('textbox', { name: 'Share code from the other Household' })
  await field.pressSequentially('BCD')
  await page.evaluate((sentence) => {
    const heard: string[] = []
    Object.assign(window, { heard })
    // A screen reader reads what is added to a live region that is on the page already.
    for (const region of document.querySelectorAll('[aria-live], [role="status"], output')) {
      new MutationObserver(() => {
        if (region.textContent === sentence) heard.push(sentence)
      }).observe(region, { childList: true, characterData: true, subtree: true })
    }
  }, EXPIRED)

  await expireSignIn(request)
  await comeBackOnline(page)
  await expect(page.getByText(EXPIRED)).toBeVisible()
  await expect(field).toBeFocused()
  await page.keyboard.type('FG')
  await expect(field).toHaveValue(/^BCD-?FG$/)

  await comeBackOnline(page)
  // A page that holds text the person typed may ask before they leave it.
  await field.clear()
  const languages = page.getByRole('link', { name: 'Languages' })
  const address = (await languages.getAttribute('href'))!
  await languages.click()
  await expect(page).toHaveURL(address)
  await expect(page.getByText(EXPIRED)).toBeVisible()
  expect(await page.evaluate(() => (window as unknown as { heard: string[] }).heard)).toEqual([
    EXPIRED,
  ])
})

test('signing in from the toast leads back to the same page, which is live again', async ({
  page,
  request,
}) => {
  await serveWhileSignedIn(page, request, { AdminLibraries: { libraries: [MOVIES] } })
  await page.goto(`${LIBRARIES}?from=menu`)
  await expectLive(request)
  const address = page.url()
  await expireSignIn(request)

  await signInAgain(page).click()

  await expect(page).toHaveURL(/\/login\?redirect=/)
  await expect(page.getByText(EXPIRED)).toBeHidden()
  await signIn(page)
  await expect(page).toHaveURL(address)
  expect(new URL(address).searchParams.get('from')).toBe('menu')
  await expect(page.getByText(EXPIRED)).toBeHidden()
  await expectScanToShowLive(page, request)
})

test('signing in from the toast leads back to the same page once the person has picked a Profile', async ({
  page,
  request,
}) => {
  await serveWhileSignedIn(page, request, { AdminLibraries: { libraries: [MOVIES] } })
  await page.goto(`${LIBRARIES}?from=menu`)
  await expectLive(request)
  const address = page.url()
  await leaveTheProfileToChoose(request)
  await expireSignIn(request)

  await signInAgain(page).click()
  await signIn(page)
  await expect(page.getByRole('heading', { name: "Who's watching?" })).toBeVisible()
  await page.getByRole('button', { name: 'Dev' }).click()

  await expect(page).toHaveURL(address)
  expect(new URL(address).searchParams.get('from')).toBe('menu')
  await expectScanToShowLive(page, request)
})

test('a sign-in in another tab takes the toast away, and the page is live again', async ({
  page,
  context,
  request,
}) => {
  await serveWhileSignedIn(page, request, { AdminLibraries: { libraries: [MOVIES] } })
  await page.goto(LIBRARIES)
  await expectLive(request)
  await expireSignIn(request)
  await expect(page.getByText(EXPIRED)).toBeVisible()

  const otherTab = await context.newPage()
  await otherTab.goto('/login')
  await signIn(otherTab)
  await expect(otherTab).toHaveURL('/')
  await otherTab.close()

  await expect(page.getByText(EXPIRED)).toBeHidden()
  await expectScanToShowLive(page, request)
})

test('the player stays clear of the toast, which waits on the page behind it', async ({
  page,
  request,
}) => {
  const session = playbackSession({
    id: 'sess-1',
    streamUrl: '/api/stream/sess-1/multivariant.m3u8',
  })
  await page.route('**/api/stream/**', () => {})
  await serveWhileSignedIn(page, request, {
    CreatePlaybackSession: { createPlaybackSession: { playbackSession: session, userErrors: [] } },
  })
  await page.goto('/')
  await expect(page.getByText('Nothing to watch yet.')).toBeVisible()
  await page.evaluate(() => {
    window.history.pushState({}, '', '/play/file-1')
    window.dispatchEvent(new PopStateEvent('popstate'))
  })
  await expect(page.locator('video')).toBeAttached()

  await expireSignIn(request)
  const refused = page.waitForResponse((response) => response.status() === 401)
  await comeBackOnline(page)
  await refused
  await expect(page.getByText(EXPIRED)).toBeHidden()

  await page.goBack()
  await expect(page.getByText(EXPIRED)).toBeVisible()
})

test('a page that nobody touches says so once the server ends its live connection', async ({
  page,
  request,
}) => {
  await serveWhileSignedIn(page, request)
  await page.goto('/')
  await expect(page.getByText('Nothing to watch yet.')).toBeVisible()
  await expectLive(request)

  await expireSignIn(request)

  await expect(page.getByText(EXPIRED)).toBeVisible()
  await expect(page.getByText('Nothing to watch yet.')).toBeVisible()
})

test('a page whose server goes away and comes back shows no toast', async ({ page, request }) => {
  await serveWhileSignedIn(page, request)
  await page.goto('/')
  await expect(page.getByText('Nothing to watch yet.')).toBeVisible()
  await expectLive(request)
  const toasts = await watchForTheToast(page)
  const before = (await receivedRequests(request)).length

  await goAway(request)
  // The page tries the connection again, then asks over HTTP why it was refused.
  await expect
    .poll(async () => (await receivedRequests(request)).slice(before))
    .toEqual(expect.arrayContaining(['GET /graphql', 'POST /graphql']))
  await comeBack(request)

  await expectLive(request)
  expect(await toasts()).toEqual([])
})

test.describe('in a browser that renews', () => {
  test.use({ serviceWorkers: 'allow' })

  test('a sign-in that is renewed shows no toast', async ({ page, request }) => {
    await serveWhileSignedIn(page, request)
    await navigateUnderServiceWorkerControl(page)
    await expect(page.getByText('Nothing to watch yet.')).toBeVisible()
    await expectLive(request)
    const toasts = await watchForTheToast(page)
    const before = (await receivedRequests(request)).length

    await expireSignIn(request)
    await expect
      .poll(async () => (await receivedRequests(request)).slice(before))
      .toEqual(expect.arrayContaining(['POST /api/auth/refresh', 'GET /graphql']))

    await expectLive(request)
    expect(await toasts()).toEqual([])
  })
})

/** How far the element ends above the toast; less than nothing while the toast covers it. */
async function clearance(page: Page, element: Locator) {
  const [toast, box] = await Promise.all([toastOf(page), element].map(boxOf))
  return toast.y - (box.y + box.height)
}

const EMPTY_LIBRARY_OF_EVERY_LETTER: LibraryPageQuery = {
  library: {
    ...{ __typename: 'Library' as const },
    id: 'movies',
    name: 'Movies',
    itemCount: 26,
    alphabetIndex: [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map((letter) => ({
      letter: letter as LibraryPageQuery['library']['alphabetIndex'][number]['letter'],
      count: 1,
    })),
    items: {
      edges: [],
      pageInfo: { hasNextPage: false, hasPreviousPage: false, startCursor: null, endCursor: null },
    },
  },
}

const PAGE_ENDS = [
  {
    kind: 'a page that scrolls inside the window',
    path: SHARING,
    viewport: PHONE,
    last: (page: Page) => page.getByRole('button', { name: 'Earlier share requests' }),
  },
  {
    kind: "a title's page",
    path: '/movie/m1',
    viewport: { width: 390, height: 600 },
    last: (page: Page) => page.getByText('Supporting Actor'),
  },
  {
    kind: 'a page without the top bar',
    path: '/link',
    viewport: { width: 390, height: 420 },
    last: (page: Page) => page.getByTestId('code-input-cell').last(),
  },
]

for (const { kind, path, viewport, last } of PAGE_ENDS) {
  test(`the end of ${kind} scrolls clear of the toast`, async ({ page, request }) => {
    await page.setViewportSize(viewport)
    await serveWhileSignedIn(page, request, { ProfileShares: alexsShares, MovieDetail: movie })
    await page.goto(path)
    await expect(last(page)).toBeAttached()
    await expireSignIn(request)
    await comeBackOnline(page)
    await expect(page.getByText(EXPIRED)).toBeVisible()

    await page.mouse.move(viewport.width / 2, 200)
    await page.mouse.wheel(0, 10_000)

    await expect.poll(() => clearance(page, last(page))).toBeGreaterThan(0)
  })
}

test('a control that takes focus scrolls clear of the toast', async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 700 })
  await serveWhileSignedIn(page, request, { ProfileShares: alexsShares })
  await page.goto(SHARING)
  const share = page.getByRole('button', { name: 'Share with another Household' })
  await expect(share).toBeAttached()
  await expireSignIn(request)
  await comeBackOnline(page)
  await expect(page.getByText(EXPIRED)).toBeVisible()

  await page.getByRole('button', { name: 'Cancel request to Lake House' }).focus()
  await page.keyboard.press('Tab')

  await expect(share).toBeFocused()
  await expect.poll(() => clearance(page, share)).toBeGreaterThan(0)
})

test("the library's last letter stays above the toast", async ({ page, request }) => {
  await page.setViewportSize(DESKTOP)
  await serveWhileSignedIn(page, request, { LibraryPage: EMPTY_LIBRARY_OF_EVERY_LETTER })
  await page.goto('/library/movies?by=TITLE&direction=ASC')
  const lastLetter = page.getByRole('button', { name: 'Z', exact: true })
  await expect(lastLetter).toBeVisible()

  await expireSignIn(request)
  await comeBackOnline(page)

  await expect(page.getByText(EXPIRED)).toBeVisible()
  await expect.poll(() => clearance(page, lastLetter)).toBeGreaterThan(0)
})

test('the Profile menu ends above the toast on a small screen', async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 500 })
  await serveWhileSignedIn(page, request)
  await page.goto('/')
  await expect(page.getByText('Nothing to watch yet.')).toBeVisible()
  await expireSignIn(request)
  await comeBackOnline(page)
  await expect(page.getByText(EXPIRED)).toBeVisible()

  await page.getByRole('button', { name: /^Profile menu/ }).click()

  expect(await clearance(page, page.getByTestId('profile-menu'))).toBeGreaterThan(0)
})
