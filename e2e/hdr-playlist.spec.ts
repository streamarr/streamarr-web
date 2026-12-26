import {
  expect,
  test,
  type APIRequestContext,
  type Locator,
  type Page,
  type Request,
} from '@playwright/test'
import { fileURLToPath } from 'node:url'
import type {
  ClientCapabilityDeclarationInput,
  CreatePlaybackSessionMutationVariables,
} from '../src/graphql/generated/graphql'
import { contrast, paintedMark, paintedPixels, paintedText, textContrast } from './contrast'
import { STUB_URL } from './ports'

// The player gives hls.js a video preference built from its declaration. These specs play a PQ
// stream through hls.js in a real engine: two seconds of synthetic 10-bit AV1 tagged BT.2020 and
// PQ, from e2e/fixtures/pq/generate.sh.

test.use({ viewport: { width: 1512, height: 850 }, serviceWorkers: 'block' })

const PQ_CODECS = 'av01.0.04M.10.0.110.09.16.09.0'
const SDR_CODECS = 'av01.0.04M.08'

// As the server writes an HDR copy: every variant has the source's PQ range.
const PQ_ONLY_MULTIVARIANT = [
  '#EXTM3U',
  `#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360,FRAME-RATE=24.000,CODECS="${PQ_CODECS}",VIDEO-RANGE=PQ`,
  'pq-360.m3u8?t=playback-token',
  `#EXT-X-STREAM-INF:BANDWIDTH=600000,RESOLUTION=640x360,FRAME-RATE=24.000,CODECS="${PQ_CODECS}",VIDEO-RANGE=PQ`,
  'pq-360-low.m3u8?t=playback-token',
  '',
].join('\n')

// Beyond what the server writes: one ladder with an SDR and a PQ variant, so the preference alone
// decides which variant hls.js starts on.
const SDR_AND_PQ_MULTIVARIANT = [
  '#EXTM3U',
  `#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360,FRAME-RATE=24.000,CODECS="${SDR_CODECS}",VIDEO-RANGE=SDR`,
  'sdr-360.m3u8?t=playback-token',
  `#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360,FRAME-RATE=24.000,CODECS="${PQ_CODECS}",VIDEO-RANGE=PQ`,
  'pq-360.m3u8?t=playback-token',
  '',
].join('\n')

const MEDIA_PLAYLIST = [
  '#EXTM3U',
  '#EXT-X-VERSION:7',
  '#EXT-X-TARGETDURATION:2',
  '#EXT-X-PLAYLIST-TYPE:VOD',
  '#EXT-X-MAP:URI="init.mp4"',
  '#EXTINF:2.0,',
  'segment0.m4s',
  '#EXT-X-ENDLIST',
  '',
].join('\n')

const PQ_SESSION = {
  createPlaybackSession: {
    playbackSession: {
      id: 'playback-pq',
      formatAttemptCount: 1,
      maximumFormatAttempts: 4,
      requestedChoice: 'AUTO',
      playbackChoice: 'AUTO',
      formatChange: null,
      formatChangeCause: null,
      trackSwitchFailure: null,
      audioSelection: null,
      offeredChoices: ['ORIGINAL', 'AUTO', 'MEDIUM_480P', 'LOW_360P'],
      imageSubtitleTracks: [],
      decisions: [],
      currentFormatAttempt: {
        __typename: 'ReadyPlaybackFormatAttempt',
        streamSession: {
          __typename: 'HlsStreamSession',
          id: 'sess-pq',
          streamUrl: '/api/stream/pq/multivariant.m3u8?t=playback-token',
          transcodeMode: 'REMUX',
          videoRange: 'PQ',
          mediaEndSeconds: null,
          startingSubtitleRendition: null,
          replacementAudioTracks: [],
          subtitleTracks: [],
          fonts: [],
        },
      },
    },
    userErrors: [],
  },
}

// A playback of the PQ source whose Quality menu shows the HDR toggle.
interface HdrSourcePlayback {
  choice: 'ORIGINAL' | 'MEDIUM_480P'
  /** The choice's label on the quality button. */
  label: string
  /** The range of the stream that plays. */
  videoRange: 'PQ' | 'SDR'
  displaysHdr: boolean
  /** The toggle this playback shows. */
  toggle: { on: boolean; unavailable: boolean }
}

// Original keeps the source's range, so the viewer cannot turn its HDR off.
const ORIGINAL: HdrSourcePlayback = {
  choice: 'ORIGINAL',
  label: 'Original',
  videoRange: 'PQ',
  displaysHdr: true,
  toggle: { on: true, unavailable: true },
}

// A fixed quality takes the viewer's HDR choice.
const FIXED_QUALITY_IN_HDR: HdrSourcePlayback = {
  choice: 'MEDIUM_480P',
  label: '480p',
  videoRange: 'PQ',
  displaysHdr: true,
  toggle: { on: true, unavailable: false },
}

// No choice shows HDR on a display without it, so the toggle stays off.
const FIXED_QUALITY_ON_AN_SDR_DISPLAY: HdrSourcePlayback = {
  choice: 'MEDIUM_480P',
  label: '480p',
  videoRange: 'SDR',
  displaysHdr: false,
  toggle: { on: false, unavailable: true },
}

function sessionOf({ choice, videoRange }: HdrSourcePlayback) {
  const { playbackSession } = PQ_SESSION.createPlaybackSession
  const { streamSession } = playbackSession.currentFormatAttempt
  return {
    createPlaybackSession: {
      ...PQ_SESSION.createPlaybackSession,
      playbackSession: {
        ...playbackSession,
        playbackChoice: choice,
        decisions: [{ video: { source: { videoRange: 'PQ' } } }],
        currentFormatAttempt: {
          ...playbackSession.currentFormatAttempt,
          streamSession: { ...streamSession, videoRange },
        },
      },
    },
  }
}

const OPERATIONS: Record<string, unknown> = {
  CreatePlaybackSession: PQ_SESSION,
  PlayerMediaTitle: {
    episode: {
      __typename: 'Episode',
      id: 'e1',
      title: 'Breakage',
      episodeNumber: 5,
      season: {
        __typename: 'Season',
        id: 'season-2',
        seasonNumber: 2,
        series: { __typename: 'Series', id: 'series-1', title: 'Northern Line' },
      },
    },
  },
  ReportStreamSessionTimeline: { reportStreamSessionTimeline: true },
  DestroyPlaybackSession: {
    destroyPlaybackSession: { playbackSessionId: 'playback-pq', userErrors: [] },
  },
}

function operationName(call: Request): string {
  const body = call.postDataJSON() as { operationName?: string } | null
  return body?.operationName ?? ''
}

// The display answers the media queries the declaration and hls.js read as `highDynamicRange` says.
async function onDisplay(page: Page, highDynamicRange: boolean): Promise<void> {
  await page.addInitScript((matches) => {
    const matchMedia = window.matchMedia.bind(window)
    window.matchMedia = (query) =>
      query.includes('dynamic-range') ? { ...matchMedia(query), matches } : matchMedia(query)
  }, highDynamicRange)
}

interface PlayedStream {
  declarations: ClientCapabilityDeclarationInput[]
  mediaPlaylists: string[]
}

// Serves the PQ stream session with `multivariant`, and answers every media playlist and segment
// with the PQ fixtures. Records each declaration the player sends and each media playlist it loads.
async function servePqStream(
  page: Page,
  request: APIRequestContext,
  multivariant: string,
): Promise<PlayedStream> {
  const played: PlayedStream = { declarations: [], mediaPlaylists: [] }
  await request.post(`${STUB_URL}/__test/mode`, { data: { mode: 'renewable' } })
  await request.post(`${STUB_URL}/api/auth/refresh`)
  await page.route('**/graphql*', async (route) => {
    const name = operationName(route.request())
    if (name === 'CreatePlaybackSession') {
      const { variables } = route.request().postDataJSON() as {
        variables: CreatePlaybackSessionMutationVariables
      }
      played.declarations.push(variables.input.capabilities)
    }
    const data = OPERATIONS[name]
    return data ? route.fulfill({ json: { data } }) : route.continue()
  })
  await page.route('**/api/stream/pq/multivariant.m3u8*', (route) =>
    route.fulfill({ contentType: 'application/vnd.apple.mpegurl', body: multivariant }),
  )
  await page.route(/\/api\/stream\/pq\/(sdr|pq)-[\w-]+\.m3u8/, (route) => {
    played.mediaPlaylists.push(new URL(route.request().url()).pathname.split('/').pop() ?? '')
    return route.fulfill({ contentType: 'application/vnd.apple.mpegurl', body: MEDIA_PLAYLIST })
  })
  for (const [segment, fixture] of [
    ['init.mp4', 'initialization-segment.mp4'],
    ['segment0.m4s', 'media-segment.m4s'],
  ]) {
    const path = fileURLToPath(new URL(`fixtures/pq/${fixture}`, import.meta.url))
    await page.route(`**/api/stream/pq/${segment}*`, (route) =>
      route.fulfill({ contentType: 'video/mp4', path }),
    )
  }
  return played
}

function declaresPq(declaration: ClientCapabilityDeclarationInput): boolean {
  return declaration.video.some((entry) => entry.hls && entry.compatibleBases.includes('PQ'))
}

// The element has decoded the stream's first frame at the picture's size.
async function expectFirstPqFrame(page: Page): Promise<void> {
  await expect
    .poll(() =>
      page.locator('video').evaluate((video: HTMLVideoElement) => ({
        decoded: video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA,
        width: video.videoWidth,
        height: video.videoHeight,
        error: video.error?.code ?? null,
      })),
    )
    .toEqual({ decoded: true, width: 640, height: 360, error: null })
}

test('a PQ-only ladder plays through hls.js on a display that shows HDR', async ({
  page,
  request,
}) => {
  await onDisplay(page, true)
  const played = await servePqStream(page, request, PQ_ONLY_MULTIVARIANT)

  await page.goto('/play/file-1?episode=e1')

  await expectFirstPqFrame(page)
  expect(played.declarations.map(declaresPq)).toEqual([true])
  expect(played.mediaPlaylists[0]).toBe('pq-360.m3u8')
})

test('a PQ-only ladder still plays through hls.js when the declaration lists only SDR', async ({
  page,
  request,
}) => {
  await onDisplay(page, false)
  const played = await servePqStream(page, request, PQ_ONLY_MULTIVARIANT)

  await page.goto('/play/file-1?episode=e1')

  await expectFirstPqFrame(page)
  expect(played.declarations.map(declaresPq)).toEqual([false])
})

test('hls.js starts on the range the declaration prefers when a ladder lists SDR and PQ', async ({
  page,
  request,
}) => {
  await onDisplay(page, true)
  const onHdrDisplay = await servePqStream(page, request, SDR_AND_PQ_MULTIVARIANT)
  await page.goto('/play/file-1?episode=e1')
  await expect.poll(() => onHdrDisplay.mediaPlaylists.length).toBeGreaterThan(0)

  const sdrPage = await page.context().newPage()
  await onDisplay(sdrPage, false)
  const onSdrDisplay = await servePqStream(sdrPage, request, SDR_AND_PQ_MULTIVARIANT)
  await sdrPage.goto('/play/file-1?episode=e1')
  await expect.poll(() => onSdrDisplay.mediaPlaylists.length).toBeGreaterThan(0)

  expect(onHdrDisplay.mediaPlaylists[0]).toBe('pq-360.m3u8')
  expect(onSdrDisplay.mediaPlaylists[0]).toBe('sdr-360.m3u8')
})

// Plays the PQ source as `playback` says and opens the Quality menu, whose last row is the HDR
// toggle in the state `playback` names.
async function openQualityMenu(
  page: Page,
  request: APIRequestContext,
  playback: HdrSourcePlayback,
): Promise<{ menu: Locator; toggle: Locator }> {
  await onDisplay(page, playback.displaysHdr)
  await servePqStream(page, request, PQ_ONLY_MULTIVARIANT)
  await page.route('**/graphql*', (route) =>
    operationName(route.request()) === 'CreatePlaybackSession'
      ? route.fulfill({ json: { data: sessionOf(playback) } })
      : route.fallback(),
  )
  await page.goto('/play/file-1?episode=e1')
  await page.getByRole('button', { name: `Quality: ${playback.label}` }).click()
  const menu = page.getByRole('menu', { name: 'Quality' })
  const toggle = menu.getByRole('menuitemcheckbox', { name: /^HDR/ })
  await expect(toggle).toHaveAttribute('aria-checked', String(playback.toggle.on))
  expect(await toggle.getAttribute('aria-disabled')).toBe(
    playback.toggle.unavailable ? 'true' : null,
  )
  return { menu, toggle }
}

test('the HDR toggle that Original holds on keeps its highlight under the pointer', async ({
  page,
  request,
}) => {
  const { menu, toggle } = await openQualityMenu(page, request, ORIGINAL)
  const highlight = await menu
    .getByRole('menuitemradio', { checked: true })
    .evaluate((row) => getComputedStyle(row).backgroundColor)
  await expect(toggle).toHaveCSS('background-color', highlight)

  await toggle.hover()

  await expect(toggle).toHaveCSS('background-color', highlight)
})

test('the HDR toggle that Original holds on keeps its label readable, at rest and under the pointer', async ({
  page,
  request,
}) => {
  const { toggle } = await openQualityMenu(page, request, ORIGINAL)
  const label = toggle.getByText('HDR', { exact: true })
  const underThePointer = () => toggle.evaluate((row) => row.matches(':hover'))
  expect(await underThePointer()).toBe(false)

  const atRest = textContrast(await paintedText(label))
  await toggle.hover()
  expect(await underThePointer()).toBe(true)
  const hovered = textContrast(await paintedText(label))

  expect.soft(atRest, 'at rest').toBeGreaterThanOrEqual(4.5)
  expect(hovered, 'under the pointer').toBeGreaterThanOrEqual(4.5)
})

test('the HDR toggle that Original holds on reads apart from a choice the viewer can change', async ({
  page,
  request,
}) => {
  const { menu, toggle } = await openQualityMenu(page, request, ORIGINAL)
  const original = menu.getByRole('menuitemradio', { checked: true })
  const weight = (row: Locator) =>
    row.evaluate((element) => Number(getComputedStyle(element).fontWeight))

  expect(await weight(toggle)).toBeLessThan(await weight(original))
  await expect(original).toHaveCSS('cursor', 'pointer')
  await expect(toggle).toHaveCSS('cursor', 'default')
})

test('the HDR toggle that is off and unavailable writes its label in the disabled text color', async ({
  page,
  request,
}) => {
  const { toggle } = await openQualityMenu(page, request, FIXED_QUALITY_ON_AN_SDR_DISPLAY)
  // text.tertiary, as the page resolves the token.
  const disabledText = await toggle.evaluate((row) => {
    const probe = row.appendChild(document.createElement('span'))
    probe.style.color = 'var(--text-tertiary)'
    const { color } = getComputedStyle(probe)
    probe.remove()
    return color
  })

  await expect(toggle.getByText('HDR', { exact: true })).toHaveCSS('color', disabledText)
  await expect(toggle.locator('svg')).toHaveCount(0)
})

test('the HDR toggle that is off and unavailable takes no fill under the pointer', async ({
  page,
  request,
}) => {
  const { toggle } = await openQualityMenu(page, request, FIXED_QUALITY_ON_AN_SDR_DISPLAY)
  const atRest = await toggle.evaluate((row) => getComputedStyle(row).backgroundColor)

  await toggle.hover()

  expect(await toggle.evaluate((row) => row.matches(':hover'))).toBe(true)
  await expect(toggle).toHaveCSS('background-color', atRest)
})

// The check is judged by the pixels the browser paints: a color or an opacity set on any part of the
// icon changes them. At two device pixels to a CSS pixel its stroke covers whole pixels, so a
// screenshot holds its solid color.
test.describe(() => {
  test.use({ deviceScaleFactor: 2 })

  // An icon on a selected row takes the row's own color, whether or not the viewer can change the
  // row.
  for (const [held, playback] of [
    ['Original holds on', ORIGINAL],
    ['the viewer can turn off', FIXED_QUALITY_IN_HDR],
  ] as const) {
    test(`the HDR toggle that ${held} draws its check in its label's color`, async ({
      page,
      request,
    }) => {
      const { toggle } = await openQualityMenu(page, request, playback)
      const check = toggle.locator('svg')
      await expect(check).toHaveCount(1)
      const label = await toggle
        .getByText('HDR', { exact: true })
        .evaluate((element) => getComputedStyle(element).color)

      const { mark } = paintedMark(await paintedPixels(check))

      expect(`rgb(${mark.join(', ')})`).toBe(label)
    })
  }

  // Forced colors remove every row's fill, so the check is the mark that is left to show HDR is on.
  test('the HDR toggle that Original holds on keeps its check when the system forces its colors', async ({
    page,
    request,
  }) => {
    const { toggle } = await openQualityMenu(page, request, ORIGINAL)
    const check = toggle.locator('svg')
    await expect(check).toHaveCount(1)

    for (const palette of ['light', 'dark'] as const) {
      await page.emulateMedia({ forcedColors: 'active', colorScheme: palette })
      expect(await page.evaluate(() => matchMedia('(forced-colors: active)').matches)).toBe(true)
      const { mark, backdrop } = paintedMark(await paintedPixels(check))

      expect
        .soft(contrast(mark, backdrop), `in a ${palette} forced palette`)
        .toBeGreaterThanOrEqual(3)
    }
  })
})

// As the server refuses a session it has no transcode slot for, in its own words.
const CAPACITY_WORDS = "The server can't start this video right now. Try again in a few minutes."
const CAPACITY_REFUSED = {
  createPlaybackSession: {
    playbackSession: null,
    userErrors: [{ __typename: 'TranscodeCapacityUnavailableError', message: CAPACITY_WORDS }],
  },
}
const SDR_REFUSED_EXPLANATION =
  "This video couldn't play in SDR at this quality, so it's playing in HDR."

// Plays the PQ source in 480p, paused one second in, and turns HDR off. The server refuses every
// session that asks for SDR, and the first `refusedInHdr` sessions after it that ask for HDR. Each
// creation joins the log with its choice, its HDR choice and where it starts.
async function turnHdrOffWhileTheServerRefusesSdr(
  page: Page,
  request: APIRequestContext,
  { refusedInHdr }: { refusedInHdr: number },
): Promise<string[]> {
  await onDisplay(page, true)
  await servePqStream(page, request, PQ_ONLY_MULTIVARIANT)
  const created: string[] = []
  let refusalsInHdr = refusedInHdr
  await page.route('**/graphql*', (route) => {
    if (operationName(route.request()) !== 'CreatePlaybackSession') return route.fallback()
    const { input } = (
      route.request().postDataJSON() as { variables: CreatePlaybackSessionMutationVariables }
    ).variables
    const range = input.options?.dynamicRange
    created.push(`${input.options?.quality} ${range ?? '-'} at ${input.startPositionSeconds ?? 0}`)
    const refused = range === 'SDR' || (range === 'HDR' && refusalsInHdr-- > 0)
    return route.fulfill({
      json: { data: refused ? CAPACITY_REFUSED : sessionOf(FIXED_QUALITY_IN_HDR) },
    })
  })
  await page.goto('/play/file-1?episode=e1')
  await expectFirstPqFrame(page)
  await page.locator('video').evaluate(async (video: HTMLVideoElement) => {
    video.pause()
    const seeked = new Promise((resolve) =>
      video.addEventListener('seeked', resolve, { once: true }),
    )
    video.currentTime = 1
    await seeked
  })
  await page.getByRole('button', { name: 'Quality: 480p' }).click()
  await page
    .getByRole('menu', { name: 'Quality' })
    .getByRole('menuitemcheckbox', { name: /^HDR/ })
    .click()
  return created
}

// The stream shows its first PQ frame again, paused at one second.
async function expectHdrPausedAtOneSecond(page: Page): Promise<void> {
  await expect
    .poll(() =>
      page.locator('video').evaluate((video: HTMLVideoElement) => ({
        decoded: video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA,
        width: video.videoWidth,
        at: video.currentTime,
        paused: video.paused,
      })),
    )
    .toEqual({ decoded: true, width: 640, at: 1, paused: true })
}

test('HDR goes on where the viewer was when the server refuses SDR, with a caution on Quality', async ({
  page,
  request,
}) => {
  const created = await turnHdrOffWhileTheServerRefusesSdr(page, request, { refusedInHdr: 0 })

  await expect
    .poll(() => created)
    .toEqual(['AUTO - at 0', 'MEDIUM_480P SDR at 1', 'MEDIUM_480P HDR at 1'])
  await expectHdrPausedAtOneSecond(page)
  await expect(page.getByRole('alert')).toHaveCount(0)
  await expect(page.getByText(CAPACITY_WORDS)).toHaveCount(0)
  const chip = page.getByRole('button', { name: 'Quality: 480p' })
  await expect(chip.getByTestId('caution-badge')).toBeVisible()
  await expect(chip).toHaveAccessibleDescription(SDR_REFUSED_EXPLANATION)
  await chip.click()
  const menu = page.getByRole('menu', { name: 'Quality' })
  await expect(menu).toHaveAccessibleDescription(SDR_REFUSED_EXPLANATION)
  await expect(page.getByRole('button', { name: SDR_REFUSED_EXPLANATION })).toBeVisible()
  await expect(menu.getByRole('menuitemcheckbox', { name: /^HDR/ })).toHaveAttribute(
    'aria-checked',
    'true',
  )
})

test('Retry starts HDR where the viewer turned it off when the server refuses SDR and then HDR', async ({
  page,
  request,
}) => {
  const created = await turnHdrOffWhileTheServerRefusesSdr(page, request, { refusedInHdr: 1 })
  const alert = page.getByRole('alert')
  await expect(alert).toContainText(CAPACITY_WORDS)

  await alert.getByRole('button', { name: 'Retry playback' }).click()

  await expectHdrPausedAtOneSecond(page)
  expect(created).toEqual([
    'AUTO - at 0',
    'MEDIUM_480P SDR at 1',
    'MEDIUM_480P HDR at 1',
    'MEDIUM_480P HDR at 1',
  ])
  await expect(page.getByRole('button', { name: 'Quality: 480p' })).toHaveAccessibleDescription(
    SDR_REFUSED_EXPLANATION,
  )
})
