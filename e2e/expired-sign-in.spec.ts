import { expect, test, type Locator, type Page } from '@playwright/test'
import { contrast, paintedMark, paintedPixels, paintedText, textContrast } from './contrast'
import {
  comeBack,
  comeBackOnline,
  EXPIRED,
  expectLive,
  expireSignIn,
  goAway,
  receivedRequests,
  serveWhileSignedIn,
  signInAsDev,
  watchForTheToast,
} from './expiredSignIn'
import { navigateUnderServiceWorkerControl } from './serviceWorkerControl'
import { alexsShares } from './sharingPages'
import { playbackSession } from './subtitleStream'

// Blocked workers make this a browser that can't renew a sign-in, as every page over plain HTTP is.
test.use({ serviceWorkers: 'block' })

// The page can still be reading when a test ends.
test.afterEach(({ page }) => page.unrouteAll({ behavior: 'ignoreErrors' }))

const PHONE = { width: 390, height: 844 }
const DESKTOP = { width: 1440, height: 900 }
const SHARING = '/settings/profile/sharing'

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
  await page.getByRole('link', { name: 'Languages' }).click()
  await expect(page).toHaveURL('/settings/profile/languages')
  await expect(page.getByText(EXPIRED)).toBeVisible()
  expect(await page.evaluate(() => (window as unknown as { heard: string[] }).heard)).toEqual([
    EXPIRED,
  ])
})

test('signing in from the toast leads back to the same page', async ({ page, request }) => {
  await serveWhileSignedIn(page, request, { ProfileShares: alexsShares })
  await page.goto(`${SHARING}?from=menu`)
  await expect(page.getByRole('button', { name: 'Share with another Household' })).toBeVisible()
  await expireSignIn(request)
  await comeBackOnline(page)

  await signInAgain(page).click()

  await expect(page).toHaveURL(/\/login\?redirect=/)
  await expect(page.getByText(EXPIRED)).toBeHidden()
  await signInAsDev(page)
  await expect(page).toHaveURL(`${SHARING}?from=menu`)
  await expect(page.getByRole('button', { name: 'Share with another Household' })).toBeVisible()
  await expect(page.getByText(EXPIRED)).toBeHidden()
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
