import {
  expect,
  test,
  type APIRequestContext,
  type ConsoleMessage,
  type Locator,
  type Page,
  type Request,
} from '@playwright/test'
import { fileURLToPath } from 'node:url'
import { basename } from 'node:path'
import type { SwitchPlaybackAudioTrackInput } from '../src/graphql/generated/graphql'
import { selectedProfileState } from '../src/test/selectedProfileStateFixture'
import { contrast, paintedMark, paintedPixels } from './contrast'
import { RING, ringOnActiveElement } from './focusRing'
import { STUB_URL } from './ports'

// The session's stream is 47:04 long, and its media never arrives: the playlists answer and every
// segment request hangs. Each spec ends well inside the player's 30-second startup deadline.
test.use({ viewport: { width: 1512, height: 850 }, serviceWorkers: 'block' })

// As the server writes it: one audio rendition, muxed into the variant, and no subtitles.
const MULTIVARIANT = [
  '#EXTM3U',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Audio",DEFAULT=YES,AUTOSELECT=YES,CHANNELS="2"',
  '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2",AUDIO="audio"',
  'stream.m3u8?t=playback-token',
  '',
].join('\n')

// Beyond what the server writes today: a choice of audio and a subtitle group, so the pickers meet
// hls.js itself.
const MULTIVARIANT_WITH_TRACKS = [
  '#EXTM3U',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="English",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,URI="audio-en.m3u8?t=playback-token"',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Français",LANGUAGE="fr",DEFAULT=NO,AUTOSELECT=YES,URI="audio-fr.m3u8?t=playback-token"',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",LANGUAGE="de",DEFAULT=NO,AUTOSELECT=YES,URI="audio-de.m3u8?t=playback-token"',
  '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English (SDH)",LANGUAGE="en",DEFAULT=NO,AUTOSELECT=YES,URI="subtitles-en.m3u8?t=playback-token"',
  '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Español",LANGUAGE="es",DEFAULT=NO,AUTOSELECT=YES,URI="subtitles-es.m3u8?t=playback-token"',
  '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2",AUDIO="audio",SUBTITLES="subs"',
  'stream.m3u8?t=playback-token',
  '',
].join('\n')

function singleSegmentLevelPlaylist(durationSeconds: number): string {
  return [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    `#EXT-X-TARGETDURATION:${durationSeconds}`,
    '#EXT-X-PLAYLIST-TYPE:VOD',
    '#EXT-X-MAP:URI="init.mp4"',
    `#EXTINF:${durationSeconds}.0,`,
    'segment0.m4s',
    '#EXT-X-ENDLIST',
    '',
  ].join('\n')
}

// As the server writes it for a stream session with a start position: EXT-X-START marks the
// position before the renditions and variants.
function multivariantStartingAt(startPositionSeconds: number | undefined): string {
  if (startPositionSeconds === undefined) return MULTIVARIANT
  return MULTIVARIANT.replace(
    '#EXTM3U\n',
    `#EXTM3U\n#EXT-X-START:TIME-OFFSET=${startPositionSeconds},PRECISE=YES\n`,
  )
}

// Six-second segments, as the server's default target duration cuts them.
function segmentedLevelPlaylist(durationSeconds: number): string {
  const segments = Array.from({ length: Math.ceil(durationSeconds / 6) }, (_, index) => [
    `#EXTINF:${Math.min(6, durationSeconds - index * 6)}.0,`,
    `segment${index}.m4s`,
  ])
  return [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-TARGETDURATION:6',
    '#EXT-X-PLAYLIST-TYPE:VOD',
    '#EXT-X-MAP:URI="init.mp4"',
    ...segments.flat(),
    '#EXT-X-ENDLIST',
    '',
  ].join('\n')
}

function createdStartPosition(call: Request): number | undefined {
  const body = call.postDataJSON() as {
    variables?: { input?: { startPositionSeconds?: number } }
  } | null
  return body?.variables?.input?.startPositionSeconds
}

interface PlayerRoutes {
  operations?: Record<string, unknown>
  multivariant?: string
  levelPlaylist?: string
  levelPlaylistAnswered?: Promise<void>
}

async function routePlayer(
  page: Page,
  request: APIRequestContext,
  {
    operations = {},
    multivariant = MULTIVARIANT,
    levelPlaylist = singleSegmentLevelPlaylist(2824),
    levelPlaylistAnswered = Promise.resolve(),
  }: PlayerRoutes = {},
): Promise<void> {
  await request.post(`${STUB_URL}/__test/mode`, { data: { mode: 'renewable' } })
  await request.post(`${STUB_URL}/api/auth/refresh`)
  await page.route('**/graphql*', async (route) => {
    const data = { ...PLAYER_OPERATIONS, ...operations }[operationName(route.request())]
    return data ? route.fulfill({ json: { data } }) : route.continue()
  })
  await page.route('**/api/stream/**/multivariant.m3u8*', (route) =>
    route.fulfill({ contentType: 'application/vnd.apple.mpegurl', body: multivariant }),
  )
  await page.route('**/api/stream/**/stream.m3u8*', async (route) => {
    await levelPlaylistAnswered
    return route.fulfill({
      contentType: 'application/vnd.apple.mpegurl',
      body: levelPlaylist,
    })
  })
  await page.route(
    /\/api\/stream\/.*\/(audio|subtitles)-\w+\.m3u8/,
    () => new Promise(() => undefined),
  )
  await page.route(/\/api\/stream\/.*\.(mp4|m4s)/, () => new Promise(() => undefined))
}

const PLAYER_PATH = '/play/file-1?episode=e1'

async function openPlayer(
  page: Page,
  request: APIRequestContext,
  routes?: PlayerRoutes,
): Promise<void> {
  await routePlayer(page, request, routes)
  await page.goto(PLAYER_PATH)
  await expect(page.getByRole('slider', { name: 'Seek' })).toHaveAttribute('aria-disabled', 'false')
}

function operationName(call: Request): string {
  const body = call.postDataJSON() as { operationName?: string } | null
  return body?.operationName ?? ''
}

const PLAYER_OPERATIONS: Record<string, unknown> = {
  CreatePlaybackSession: {
    createPlaybackSession: {
      playbackSession: {
        id: 'playback-1',
        formatAttemptCount: 1,
        maximumFormatAttempts: 4,
        requestedChoice: 'AUTO',
        playbackChoice: 'AUTO',
        formatChange: null,
        trackSwitchFailure: null,
        audioSelection: null,
        offeredChoices: ['ORIGINAL', 'AUTO', 'HIGH_720P', 'MEDIUM_480P', 'LOW_360P'],
        imageSubtitleTracks: [],
        decisions: [],
        currentFormatAttempt: {
          __typename: 'ReadyPlaybackFormatAttempt',
          streamSession: {
            __typename: 'HlsStreamSession',
            id: 'sess-1',
            streamUrl: '/api/stream/e2e/multivariant.m3u8?t=playback-token',
            transcodeMode: 'REMUX',
            videoRange: 'SDR',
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
  },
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
    destroyPlaybackSession: { playbackSessionId: 'playback-1', userErrors: [] },
  },
}

const CAPACITY_REFUSAL = {
  createPlaybackSession: {
    playbackSession: null,
    userErrors: [
      {
        __typename: 'TranscodeCapacityUnavailableError',
        message: 'Every transcode slot is busy. Try again in a moment.',
      },
    ],
  },
}

// A movie whose detail page has a Play link to the player's media file.
const MOVIE_DETAIL = {
  movie: {
    __typename: 'Movie',
    id: 'm1',
    title: 'Everlight',
    tagline: null,
    summary: null,
    runtime: 142,
    releaseDate: '2024-05-10',
    contentRating: null,
    genres: [],
    directors: [],
    cast: [],
    ratings: [],
    files: [{ id: 'file-1' }],
    selectedProfileState: selectedProfileState(),
    backdropImages: [],
    posterImages: [],
  },
}

// Ten seconds of black 720p H.264 and silent stereo AAC, as the variant's CODECS declare. hls.js
// appends the initialization segment only with the first media segment, and only then does the
// element load its metadata, where the player asks it to play.
async function serveTheFirstMediaSegment(
  page: Page,
  segmentsAnswered = Promise.resolve(),
): Promise<void> {
  for (const [segment, fixture] of [
    ['init.mp4', 'initialization-segment.mp4'],
    ['segment0.m4s', 'media-segment.m4s'],
  ]) {
    const path = fileURLToPath(new URL(`fixtures/${fixture}`, import.meta.url))
    await page.route(`**/api/stream/**/${segment}*`, async (route) => {
      await segmentsAnswered
      return route.fulfill({ contentType: 'video/mp4', path })
    })
  }
}

// hls.js ends a stream once its last segment arrives, and then the element's duration is that
// segment's ten seconds of media. Only the first of these segments arrives, so a skip forward
// waits for media instead of ending playback.
const A_STREAM_THAT_GOES_ON = segmentedLevelPlaylist(2824)

// The click on the movie's Play link lets the player start playback without a press on Play.
async function openPlayerFromThePlayLink(
  page: Page,
  request: APIRequestContext,
  routes: PlayerRoutes = {},
): Promise<void> {
  await routePlayer(page, request, { operations: { MovieDetail: MOVIE_DETAIL }, ...routes })
  await serveTheFirstMediaSegment(page)
  await page.goto('/movie/m1')
  await page.getByRole('link', { name: 'Play' }).click()
}

// Every query Playwright makes of the page counts as user activation, so a spec learns from the
// console, not from the page, that the element has loaded its metadata. The page logs the message
// while it dispatches the event, so the player has handled the event before the spec's next query.
async function watchForLoadedMetadata(page: Page): Promise<{ loaded: Promise<ConsoleMessage> }> {
  await page.addInitScript(() => {
    const announce = () => console.info('loadedmetadata')
    document.addEventListener('loadedmetadata', announce, { capture: true })
  })
  return {
    loaded: page.waitForEvent('console', (message) => message.text() === 'loadedmetadata'),
  }
}

// Presses Tab once for each control, and checks that focus lands on each control in turn.
async function tabThrough(page: Page, controls: Locator[]): Promise<void> {
  for (const control of controls) {
    await page.keyboard.press('Tab')
    await expect(control).toBeFocused()
  }
}

async function videoPaused(page: Page): Promise<boolean> {
  return page.locator('video').evaluate((video: HTMLVideoElement) => video.paused)
}

// Opacity does not inherit, so a control's own style never shows that its container faded.
async function renderedOpacity(control: Locator): Promise<number> {
  return control.evaluate((element) => {
    let opacity = 1
    for (let node: Element | null = element; node; node = node.parentElement) {
      opacity *= Number(getComputedStyle(node).opacity)
    }
    return opacity
  })
}

interface Box {
  x: number
  y: number
  width: number
  height: number
}

async function tapAcross(page: Page, control: Locator, fraction: number) {
  const box = await control.boundingBox()
  expect(box, String(control)).not.toBeNull()
  const { x, y, width, height } = box as Box
  await page.touchscreen.tap(x + width * fraction, y + height / 2)
}

// A mouse still clicks and focuses an aria-disabled button, which Playwright's click refuses as
// disabled. Hovering waits for the button to be visible, stable and unobscured instead.
async function clickAriaDisabled(page: Page, control: Locator) {
  await control.hover()
  await page.mouse.down()
  await page.mouse.up()
}

function sliderTrack(page: Page, name: string): Locator {
  return page
    .locator('.mantine-Slider-trackContainer')
    .filter({ has: page.getByRole('slider', { name }) })
}

async function centreY(control: Locator): Promise<number> {
  const box = await control.boundingBox()
  expect(box, String(control)).not.toBeNull()
  const { y, height } = box as Box
  return y + height / 2
}

async function popoverPlacement(menu: Locator) {
  return menu.evaluate((node) => {
    const surface = node.parentElement
    if (!surface) {
      throw new Error('the menu has no popover around it')
    }
    const box = surface.getBoundingClientRect()
    const caretLeft = Number.parseFloat(getComputedStyle(surface, '::after').left)
    return {
      left: box.left,
      right: box.right,
      top: box.top,
      bottom: box.bottom,
      caretX: box.left + surface.clientLeft + caretLeft,
    }
  })
}

function overlap(a: Box, b: Box): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
}

async function truncated(control: Locator): Promise<boolean> {
  return control.evaluate((node) => {
    const rect = node.getBoundingClientRect()
    const clippedBy = (ancestor: Element) => {
      const bounds = ancestor.getBoundingClientRect()
      const clips = getComputedStyle(ancestor).overflowX !== 'visible'
      return clips && (rect.left < bounds.left || rect.right > bounds.right)
    }
    const ancestors: Element[] = []
    for (let parent = node.parentElement; parent; parent = parent.parentElement) {
      ancestors.push(parent)
    }
    const overflows = (element: Element) => element.scrollWidth > element.clientWidth
    return [node, ...node.querySelectorAll('*')].some(overflows) || ancestors.some(clippedBy)
  })
}

// The part of a control left on screen once every ancestor that clips its overflow has cut it.
async function paintedBox(control: Locator): Promise<Box> {
  return control.evaluate((node) => {
    const { left, right, top, height } = node.getBoundingClientRect()
    const painted = { left, right }
    for (let parent = node.parentElement; parent; parent = parent.parentElement) {
      if (getComputedStyle(parent).overflowX === 'visible') {
        continue
      }
      const bounds = parent.getBoundingClientRect()
      painted.left = Math.max(painted.left, bounds.left)
      painted.right = Math.min(painted.right, bounds.right)
    }
    return { x: painted.left, y: top, width: Math.max(painted.right - painted.left, 0), height }
  })
}

async function expectControlsApart(page: Page, controls: Locator[]) {
  const viewport = page.viewportSize()
  const boxes: Box[] = []
  for (const control of controls) {
    const box = await control.boundingBox()
    expect(box, String(control)).not.toBeNull()
    boxes.push(box as Box)
    expect(await truncated(control), `${String(control)} is cut short`).toBe(false)
  }
  for (const [index, box] of boxes.entries()) {
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.y).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(viewport?.width ?? 0)
    expect(box.y + box.height).toBeLessThanOrEqual(viewport?.height ?? 0)
    for (const other of boxes.slice(index + 1)) {
      expect(overlap(box, other), `${String(controls[index])} overlaps another control`).toBe(false)
    }
  }
}

function barControls(page: Page): Locator[] {
  return [
    page.getByRole('heading', { level: 1, name: 'Northern Line' }),
    page.getByText('0:00 / 47:04'),
    page.getByRole('button', { name: 'Mute' }),
    page.getByRole('button', { name: 'Back 10 seconds' }),
    page.getByRole('button', { name: 'Play' }),
    page.getByRole('button', { name: 'Forward 10 seconds' }),
    page.getByRole('button', { name: 'Quality: Auto' }),
    page.getByRole('button', { name: 'Audio: Audio' }),
    page.getByRole('button', { name: 'Subtitles: Off' }),
    page.getByRole('button', { name: 'Settings' }),
    page.getByRole('button', { name: 'Full screen' }),
  ]
}

test.afterEach(async ({ page }) => {
  if (!page.isClosed()) await page.unrouteAll({ behavior: 'ignoreErrors' })
})

test('keyboard focus keeps the dark ring on each player control under a light OS', async ({
  page,
  request,
}) => {
  await page.emulateMedia({ colorScheme: 'light' })
  await openPlayer(page, request)
  await expect(page.getByRole('region', { name: 'Player', exact: true })).toHaveCSS(
    'color-scheme',
    'dark',
  )

  const controls = [
    page.getByRole('button', { name: 'Back', exact: true }),
    page.getByRole('slider', { name: 'Seek' }),
    page.getByRole('button', { name: 'Mute' }),
    page.getByRole('slider', { name: 'Volume' }),
    page.getByRole('button', { name: 'Back 10 seconds' }),
    page.getByRole('button', { name: 'Play' }),
    page.getByRole('button', { name: 'Forward 10 seconds' }),
    page.getByRole('button', { name: 'Quality: Auto' }),
    page.getByRole('button', { name: 'Audio: Audio' }),
    page.getByRole('button', { name: 'Subtitles: Off' }),
    page.getByRole('button', { name: 'Settings' }),
    page.getByRole('button', { name: 'Full screen' }),
  ]
  for (const control of controls) {
    await page.keyboard.press('Tab')
    await expect(control).toBeFocused()
    expect(await ringOnActiveElement(page)).toMatchObject(RING)
  }
})

test('the controls fade while playing untouched and return on pointer or keyboard', async ({
  page,
  request,
}) => {
  await openPlayer(page, request)
  const back = page.getByRole('button', { name: 'Back', exact: true })
  const pause = page.getByRole('button', { name: 'Pause' })

  await page.getByRole('button', { name: 'Play' }).click()
  await page.mouse.move(756, 200)
  await expect.poll(() => renderedOpacity(pause)).toBe(0)
  expect(await renderedOpacity(back)).toBe(0)

  await page.mouse.move(700, 240)
  await expect.poll(() => renderedOpacity(pause)).toBe(1)
  expect(await renderedOpacity(back)).toBe(1)

  await expect.poll(() => renderedOpacity(pause)).toBe(0)
  await page.keyboard.press('Shift')
  await expect.poll(() => renderedOpacity(pause)).toBe(1)
})

test('focus that lands on a faded control brings the controls back without a key press', async ({
  page,
  request,
}) => {
  await openPlayer(page, request)
  const back = page.getByRole('button', { name: 'Back', exact: true })
  const pause = page.getByRole('button', { name: 'Pause' })
  await page.getByRole('button', { name: 'Play' }).click()
  await page.mouse.move(756, 200)
  await expect.poll(() => renderedOpacity(pause)).toBe(0)

  await page.getByRole('button', { name: 'Mute' }).focus()

  await expect.poll(() => renderedOpacity(pause)).toBe(1)
  expect(await renderedOpacity(back)).toBe(1)
})

test.describe('on a touch screen', () => {
  test.use({ hasTouch: true })

  test.beforeEach(async ({ page, request }) => {
    await openPlayer(page, request)
    await page.getByRole('button', { name: 'Play' }).tap()
    const back = page.getByRole('button', { name: 'Back', exact: true })
    await expect.poll(() => renderedOpacity(back)).toBe(0)
  })

  test('a tap on the faded controls brings them back and presses nothing', async ({ page }) => {
    const back = page.getByRole('button', { name: 'Back', exact: true })
    const pause = page.getByRole('button', { name: 'Pause' })

    await tapAcross(page, pause, 0.5)

    await expect.poll(() => renderedOpacity(back)).toBe(1)
    await expect(pause).toBeVisible()
    expect(await page.locator('video').evaluate((video: HTMLVideoElement) => video.paused)).toBe(
      false,
    )
  })

  test('a tap on the faded seek bar brings the controls back and seeks nowhere', async ({
    page,
  }) => {
    const back = page.getByRole('button', { name: 'Back', exact: true })

    await tapAcross(page, sliderTrack(page, 'Seek'), 0.75)

    await expect.poll(() => renderedOpacity(back)).toBe(1)
    expect(
      await page.locator('video').evaluate((video: HTMLVideoElement) => video.currentTime),
    ).toBe(0)
  })

  test('a tap on the faded volume slider brings the controls back and changes nothing', async ({
    page,
  }) => {
    const back = page.getByRole('button', { name: 'Back', exact: true })

    await tapAcross(page, sliderTrack(page, 'Volume'), 0.25)

    await expect.poll(() => renderedOpacity(back)).toBe(1)
    expect(await page.locator('video').evaluate((video: HTMLVideoElement) => video.volume)).toBe(1)
  })
})

test('the buffering ring shows while the playing video waits for data', async ({
  page,
  request,
}) => {
  await openPlayer(page, request)

  await page.getByRole('button', { name: 'Play' }).click()

  const ring = page.getByRole('progressbar', { name: 'Buffering' })
  await expect(ring).toBeAttached()
  const box = await ring.boundingBox()
  expect(box && { x: box.x + box.width / 2, width: box.width }).toEqual({ x: 1512 / 2, width: 54 })
})

test('the player opened from a Play link starts playing without a press on Play', async ({
  page,
  request,
}) => {
  await openPlayerFromThePlayLink(page, request)

  await expect(page.getByRole('button', { name: 'Pause' })).toBeVisible()
})

test('a resumed title asks first for the segment that holds the resume position, and never for the first segment', async ({
  page,
  request,
}) => {
  await routePlayer(page, request)
  let startPositionSeconds: number | undefined
  await page.route('**/graphql*', (route) => {
    if (operationName(route.request()) === 'CreatePlaybackSession') {
      startPositionSeconds = createdStartPosition(route.request())
    }
    return route.fallback()
  })
  await page.route('**/api/stream/**/multivariant.m3u8*', (route) =>
    route.fulfill({
      contentType: 'application/vnd.apple.mpegurl',
      body: multivariantStartingAt(startPositionSeconds),
    }),
  )
  await page.route('**/api/stream/**/stream.m3u8*', (route) =>
    route.fulfill({
      contentType: 'application/vnd.apple.mpegurl',
      body: segmentedLevelPlaylist(2820),
    }),
  )
  // hls.js asks for a media segment only once it holds the initialization segment.
  const initialization = fileURLToPath(
    new URL('fixtures/initialization-segment.mp4', import.meta.url),
  )
  await page.route('**/api/stream/**/init.mp4*', (route) =>
    route.fulfill({ contentType: 'video/mp4', path: initialization }),
  )
  const segments: string[] = []
  page.on('request', (call) => {
    const name = new URL(call.url()).pathname.split('/').at(-1) ?? ''
    if (name.endsWith('.m4s')) segments.push(name)
  })

  await page.goto('/play/file-1?episode=e1&position=603')

  await expect.poll(() => segments).not.toHaveLength(0)
  // hls.js would ask for any other segment at once.
  await page.waitForTimeout(1000) // NOSONAR: proving an absence needs a bounded settle, not a condition
  expect(segments[0]).toBe('segment100.m4s')
  expect(segments).not.toContain('segment0.m4s')
  expect(startPositionSeconds).toBe(603)
})

test('the player keeps a Pause the viewer pressed before the stream loaded', async ({
  page,
  request,
}) => {
  let answerSegments: () => void = () => undefined
  const segmentsAnswered = new Promise<void>((resolve) => (answerSegments = resolve))
  await routePlayer(page, request, { operations: { MovieDetail: MOVIE_DETAIL } })
  await serveTheFirstMediaSegment(page, segmentsAnswered)
  const metadata = await watchForLoadedMetadata(page)
  await page.goto('/movie/m1')
  await page.getByRole('link', { name: 'Play' }).click()
  await page.getByRole('button', { name: 'Play' }).click()
  await page.getByRole('button', { name: 'Pause' }).click()

  answerSegments()
  await metadata.loaded

  const video = page.locator('video')
  expect(await video.evaluate((element: HTMLVideoElement) => element.paused)).toBe(true)
  await expect(page.getByRole('button', { name: 'Play' })).toBeVisible()
})

test('the player opened from its address waits on Play when the browser refuses to start it', async ({
  page,
  request,
}) => {
  await routePlayer(page, request)
  await serveTheFirstMediaSegment(page)
  const metadata = await watchForLoadedMetadata(page)

  await page.goto('/play/file-1')
  await metadata.loaded

  await expect(page.getByRole('button', { name: 'Play' })).toBeVisible()
  await expect(page.getByRole('alert')).toHaveCount(0)
  const video = page.locator('video')
  expect(await video.evaluate((element: HTMLVideoElement) => element.paused)).toBe(true)
  expect(await video.evaluate((element: HTMLVideoElement) => element.muted)).toBe(false)
})

const DESTROYED_PLAYBACK_SESSIONS = `${STUB_URL}/__test/destroyed-playback-sessions`

// Playwright does not report the keepalive request a page sends while it unloads, so the stub API
// answers DestroyPlaybackSession itself and lists the sessions it destroyed.
async function openPlayerThatDestroysThroughTheStub(page: Page, request: APIRequestContext) {
  await request.delete(DESTROYED_PLAYBACK_SESSIONS)
  await openPlayer(page, request, { operations: { DestroyPlaybackSession: undefined } })
}

async function destroyedPlaybackSessions(request: APIRequestContext): Promise<string[]> {
  const response = await request.get(DESTROYED_PLAYBACK_SESSIONS)
  const body = (await response.json()) as { destroyedPlaybackSessions: string[] }
  return body.destroyedPlaybackSessions
}

// The browser unloads the page without unmounting its React tree, so only the page lifecycle can
// end the session, and the request that ends it has to outlive the page.
test('leaving the player for another page closes its playback session', async ({
  page,
  request,
}) => {
  await openPlayerThatDestroysThroughTheStub(page, request)

  await page.goto('about:blank')

  await expect.poll(() => destroyedPlaybackSessions(request)).toEqual(['playback-1'])
})

test('closing the tab closes its playback session', async ({ page, request }) => {
  await openPlayerThatDestroysThroughTheStub(page, request)

  await page.close()

  await expect.poll(() => destroyedPlaybackSessions(request)).toEqual(['playback-1'])
})

test('Space pauses and resumes a playing video', async ({ page, request }) => {
  await openPlayerFromThePlayLink(page, request)
  await expect(page.getByRole('button', { name: 'Pause' })).toBeVisible()

  await page.keyboard.press('Space')
  expect(await videoPaused(page)).toBe(true)
  await expect(page.getByRole('button', { name: 'Play' })).toBeVisible()

  await page.keyboard.press('Space')
  expect(await videoPaused(page)).toBe(false)
  await expect(page.getByRole('button', { name: 'Pause' })).toBeVisible()
})

test('after Tab to Mute, Space mutes and playback continues', async ({ page, request }) => {
  await openPlayerFromThePlayLink(page, request)
  await expect(page.getByRole('button', { name: 'Pause' })).toBeVisible()
  await tabThrough(page, [
    page.getByRole('button', { name: 'Back', exact: true }),
    page.getByRole('slider', { name: 'Seek' }),
    page.getByRole('button', { name: 'Mute' }),
  ])

  await page.keyboard.press('Space')

  await expect(page.getByRole('button', { name: 'Unmute' })).toBeFocused()
  expect(await videoPaused(page)).toBe(false)
})

test('Space pauses the video after Tab to the Audio chip, which opens nothing', async ({
  page,
  request,
}) => {
  await openPlayerFromThePlayLink(page, request)
  await expect(page.getByRole('button', { name: 'Pause' })).toBeVisible()
  await tabThrough(page, [
    page.getByRole('button', { name: 'Back', exact: true }),
    page.getByRole('slider', { name: 'Seek' }),
    page.getByRole('button', { name: 'Mute' }),
    page.getByRole('slider', { name: 'Volume' }),
    page.getByRole('button', { name: 'Back 10 seconds' }),
    page.getByRole('button', { name: 'Pause' }),
    page.getByRole('button', { name: 'Forward 10 seconds' }),
    page.getByRole('button', { name: /^Quality/ }),
    page.getByRole('button', { name: 'Audio: Audio' }),
  ])

  await page.keyboard.press('Space')

  expect(await videoPaused(page)).toBe(true)
  await expect(page.getByRole('button', { name: 'Play' })).toBeVisible()
})

test('after a click on Forward 10 seconds, a held Space pauses and skips no further', async ({
  page,
  request,
}) => {
  await openPlayerFromThePlayLink(page, request, { levelPlaylist: A_STREAM_THAT_GOES_ON })
  await expect(page.getByRole('button', { name: 'Pause' })).toBeVisible()
  const video = page.locator('video')
  await page.getByRole('button', { name: 'Forward 10 seconds' }).click()
  const skippedTo = await video.evaluate((element: HTMLVideoElement) => element.currentTime)
  expect(skippedTo).toBeGreaterThanOrEqual(10)

  // Playwright marks the second keydown as a repeat, because the key is already down.
  await page.keyboard.down('Space')
  await page.keyboard.down('Space')
  await page.keyboard.up('Space')

  const playhead = await video.evaluate((element: HTMLVideoElement) => element.currentTime)
  expect(playhead).toBeCloseTo(skippedTo, 0)
  expect(await videoPaused(page)).toBe(true)
})

test('a clicked Forward 10 seconds shows no focus ring while Space plays and pauses, and shows one after Tab and Shift+Tab', async ({
  page,
  request,
}) => {
  await openPlayerFromThePlayLink(page, request, { levelPlaylist: A_STREAM_THAT_GOES_ON })
  await expect(page.getByRole('button', { name: 'Pause' })).toBeVisible()
  const forward = page.getByRole('button', { name: 'Forward 10 seconds' })
  await forward.click()
  await page.keyboard.press('Space')
  expect(await videoPaused(page)).toBe(true)

  await page.keyboard.press('Space')

  expect(await videoPaused(page)).toBe(false)
  await expect(forward).toBeFocused()
  expect(await ringOnActiveElement(page)).not.toMatchObject(RING)
  await page.keyboard.press('Tab')
  await expect(page.getByRole('button', { name: /^Quality/ })).toBeFocused()
  expect(await ringOnActiveElement(page)).toMatchObject(RING)
  await page.keyboard.press('Shift+Tab')
  await expect(forward).toBeFocused()
  expect(await ringOnActiveElement(page)).toMatchObject(RING)
})

test('a clicked Audio chip, which opens nothing, shows no focus ring while Space plays and pauses', async ({
  page,
  request,
}) => {
  await openPlayerFromThePlayLink(page, request)
  await expect(page.getByRole('button', { name: 'Pause' })).toBeVisible()
  const audio = page.getByRole('button', { name: 'Audio: Audio' })
  await clickAriaDisabled(page, audio)

  await page.keyboard.press('Space')

  expect(await videoPaused(page)).toBe(true)
  await expect(audio).toBeFocused()
  expect(await ringOnActiveElement(page)).not.toMatchObject(RING)
})

test('the Quality menu lists the choices the server offers and starts the picked one afresh', async ({
  page,
  request,
}) => {
  await openPlayer(page, request)
  const calls: string[] = []
  page.on('request', (call) => {
    if (new URL(call.url()).pathname === '/graphql') calls.push(operationName(call))
  })

  await page.getByRole('button', { name: 'Quality: Auto' }).click()
  const quality = page.getByRole('menu', { name: 'Quality' })
  await expect(quality.getByRole('menuitemradio')).toHaveText([
    'Original',
    'Auto',
    '720p',
    '480p',
    '360p',
  ])
  await expect(quality.getByRole('menuitemradio', { checked: true })).toHaveText('Auto')
  const created = page.waitForRequest((call) => operationName(call) === 'CreatePlaybackSession')
  await page.keyboard.press('Home')
  await page.keyboard.press('Enter')

  const input = ((await created).postDataJSON() as { variables: { input: unknown } }).variables
    .input
  expect(input).toMatchObject({ mediaFileId: 'file-1', options: { quality: 'ORIGINAL' } })
  expect(calls.filter((name) => name.endsWith('PlaybackSession'))).toEqual([
    'DestroyPlaybackSession',
    'CreatePlaybackSession',
  ])
})

// Routes added later take precedence, so the first media segment's route follows the player's.
async function openPlayerShowingMedia(page: Page, request: APIRequestContext): Promise<void> {
  await routePlayer(page, request)
  await serveTheFirstMediaSegment(page)
  await page.goto(PLAYER_PATH)
  await expect(page.getByRole('slider', { name: 'Seek' })).toHaveAttribute('aria-disabled', 'false')
}

const ORIGINAL_EXPLANATION =
  "This video couldn't play in its original form, so Quality changed to Auto."
const FIXED_QUALITY_EXPLANATION =
  "This video couldn't play in its original form at this quality, so a converted version is playing."

// What the server answers a pick of `quality` with: a playback session that plays `playbackChoice`
// after `formatChange`, if any.
interface AnsweredPick {
  quality: string
  playbackChoice: string
  formatChange: string | null
}

// Every destruction is acknowledged by its own ID, so a later pick can start.
async function answerPick(
  page: Page,
  { quality, playbackChoice, formatChange }: AnsweredPick,
): Promise<void> {
  await page.route('**/graphql*', async (route) => {
    const body = route.request().postDataJSON() as {
      operationName?: string
      variables?: { input?: { options?: { quality?: string }; playbackSessionId?: string } }
    } | null
    if (body?.operationName === 'DestroyPlaybackSession') {
      const playbackSessionId = body.variables?.input?.playbackSessionId
      return route.fulfill({
        json: { data: { destroyPlaybackSession: { playbackSessionId, userErrors: [] } } },
      })
    }
    if (
      body?.operationName !== 'CreatePlaybackSession' ||
      body.variables?.input?.options?.quality !== quality
    ) {
      return route.fallback()
    }
    const created = PLAYER_OPERATIONS.CreatePlaybackSession as {
      createPlaybackSession: { playbackSession: object }
    }
    return route.fulfill({
      json: {
        data: {
          createPlaybackSession: {
            ...created.createPlaybackSession,
            playbackSession: {
              ...created.createPlaybackSession.playbackSession,
              id: `playback-${quality}`,
              requestedChoice: quality,
              playbackChoice,
              formatChange,
              trackSwitchFailure: null,
              audioSelection: null,
            },
          },
        },
      },
    })
  })
}

// Picking Original answers a playback session whose first attempt is an encode, so Original
// changes to Auto: once the new stream shows its first frame, the Quality chip carries the caution
// and the Quality menu marks Original. Returns the Quality chip.
async function startOriginalWithAnEncode(page: Page): Promise<Locator> {
  await answerPick(page, {
    quality: 'ORIGINAL',
    playbackChoice: 'AUTO',
    formatChange: 'STARTED_WITH_ENCODE',
  })
  const chip = page.getByRole('button', { name: 'Quality: Auto' })
  await chip.click()
  await page.keyboard.press('Home')
  await page.keyboard.press('Enter')
  await expect(chip).toHaveAccessibleDescription(ORIGINAL_EXPLANATION)
  return chip
}

// After Original changed to Auto, the viewer picks 720p, which plays as asked: the caution goes,
// and Original keeps a mark that explains itself. Returns once the 720p stream, which the element
// plays from a new source, shows its first frame.
async function markOriginal(page: Page): Promise<void> {
  const chip = await startOriginalWithAnEncode(page)
  await answerPick(page, { quality: 'HIGH_720P', playbackChoice: 'HIGH_720P', formatChange: null })
  const video = page.locator('video')
  const autosSource = await video.evaluate((element: HTMLVideoElement) => element.currentSrc)
  await chip.click()
  await page.getByRole('menuitemradio', { name: '720p' }).click()
  await expect
    .poll(() =>
      video.evaluate(
        (element: HTMLVideoElement, earlier) =>
          element.currentSrc !== earlier &&
          element.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA,
        autosSource,
      ),
    )
    .toBe(true)
  await expect(page.getByRole('button', { name: 'Quality: 720p' })).toHaveAccessibleDescription('')
}

// Paused playback holds the controls on screen.
async function pause(page: Page): Promise<void> {
  await page.locator('video').evaluate((video: HTMLVideoElement) => video.pause())
  await expect(page.getByRole('button', { name: 'Play', exact: true })).toBeVisible()
}

async function expectCautionOnTheCorner(chip: Locator): Promise<void> {
  const chipBox = (await chip.boundingBox()) as Box
  const badgeBox = (await chip.getByTestId('caution-badge').boundingBox()) as Box
  expect(badgeBox.width).toBe(14)
  expect(badgeBox.y).toBeCloseTo(chipBox.y - 6, 1)
  expect(badgeBox.x + badgeBox.width).toBeCloseTo(chipBox.x + chipBox.width + 4, 1)
  const glyph = (await chip.locator(':scope > svg').boundingBox()) as Box
  expect(overlap(badgeBox, glyph), 'the symbol covers the chip glyph').toBe(false)
}

test('the caution sits on the top-right corner of the Quality chip, clear of its glyph and value', async ({
  page,
  request,
}) => {
  await openPlayerShowingMedia(page, request)
  const chip = await startOriginalWithAnEncode(page)

  await expectCautionOnTheCorner(chip)
  const value = (await chip.getByText('Auto').boundingBox()) as Box
  const badge = (await chip.getByTestId('caution-badge').boundingBox()) as Box
  expect(overlap(badge, value), 'the symbol covers the chip value').toBe(false)
})

test('on a narrow player the caution stays on the Quality chip that shows only its glyph', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 800, height: 600 })
  await openPlayerShowingMedia(page, request)
  const chip = await startOriginalWithAnEncode(page)

  await expect(chip.getByText('Auto')).toBeHidden()
  await expect(chip.getByTestId('caution-badge')).toBeVisible()
  await expectCautionOnTheCorner(chip)
})

test('the caution hides with the controls and its chip keeps its description', async ({
  page,
  request,
}) => {
  await openPlayerShowingMedia(page, request)
  const chip = await startOriginalWithAnEncode(page)
  await page.mouse.move(756, 200)

  await expect.poll(() => renderedOpacity(chip.getByTestId('caution-badge'))).toBe(0)
  await expect(chip).toHaveAccessibleDescription(ORIGINAL_EXPLANATION)
})

// The symbol after the menu's name in its heading, which the message names.
function headingCaution(page: Page, message: string): Locator {
  return page.getByRole('button', { name: message })
}

// The message wherever the open menu shows it in sight. The status region and the chip hold it out
// of sight.
function shownMessage(menu: Locator, message: string): Locator {
  return menu.locator('xpath=..').getByText(message).filter({ visible: true })
}

// The heading's text, which names the menu.
async function menuHeadingBox(menu: Locator): Promise<Box> {
  return menu.evaluate((node) => {
    const heading = document.getElementById(node.getAttribute('aria-labelledby') ?? '')
    if (!heading) {
      throw new Error('the menu has no heading')
    }
    const { x, y, width, height } = heading.getBoundingClientRect()
    return { x, y, width, height }
  })
}

test('the keyboard reaches the message of the caution: Tab to the Quality chip, Enter, then Shift+Tab to the symbol in the heading', async ({
  page,
  request,
}) => {
  await openPlayerShowingMedia(page, request)
  const chip = await startOriginalWithAnEncode(page)
  await page.getByRole('button', { name: 'Back', exact: true }).focus()
  await tabThrough(page, [
    page.getByRole('slider', { name: 'Seek' }),
    page.getByRole('button', { name: /^(Mute|Unmute)$/ }),
    page.getByRole('slider', { name: 'Volume' }),
    page.getByRole('button', { name: 'Back 10 seconds' }),
    page.getByRole('button', { name: /^(Play|Pause)$/ }),
    page.getByRole('button', { name: 'Forward 10 seconds' }),
    chip,
  ])
  await page.keyboard.press('Enter')
  const menu = page.getByRole('menu', { name: 'Quality' })
  await expect(menu).toHaveAccessibleDescription(ORIGINAL_EXPLANATION)
  await expect(menu.getByRole('menuitemradio', { name: 'Auto' })).toBeFocused()
  await expect(shownMessage(menu, ORIGINAL_EXPLANATION)).toBeHidden()

  await page.keyboard.press('Shift+Tab')

  await expect(headingCaution(page, ORIGINAL_EXPLANATION)).toBeFocused()
  expect(await ringOnActiveElement(page)).toMatchObject(RING)
  await expect(shownMessage(menu, ORIGINAL_EXPLANATION)).toBeVisible()
  await page.keyboard.press('Tab')
  await expect(menu.getByRole('menuitemradio', { name: 'Auto' })).toBeFocused()
  await expect(shownMessage(menu, ORIGINAL_EXPLANATION)).toBeHidden()
})

test("the caution sits after the Quality menu's name, and its message shows beside the menu, level with the heading", async ({
  page,
  request,
}) => {
  await openPlayerShowingMedia(page, request)
  const chip = await startOriginalWithAnEncode(page)
  await chip.click()
  const menu = page.getByRole('menu', { name: 'Quality' })
  const symbol = headingCaution(page, ORIGINAL_EXPLANATION)

  await symbol.hover()

  const heading = await menuHeadingBox(menu)
  const symbolBox = (await symbol.boundingBox()) as Box
  const menuBox = (await menu.boundingBox()) as Box
  const tooltip = (await shownMessage(menu, ORIGINAL_EXPLANATION).boundingBox()) as Box
  expect(symbolBox.x).toBeGreaterThan(heading.x + heading.width)
  expect(symbolBox.y + symbolBox.height).toBeLessThanOrEqual(menuBox.y)
  expect(tooltip.x + tooltip.width).toBeLessThan(menuBox.x)
  expect(tooltip.y).toBeLessThanOrEqual(heading.y)
  expect(tooltip.y + tooltip.height).toBeGreaterThanOrEqual(heading.y + heading.height)
})

// Keyboard focus moves from the selected row to the caution in the Quality menu's heading. Returns the
// space between the end of the menu's name and the start of the focus ring, in CSS pixels.
async function roomBetweenTheNameAndTheRingOnTheCautionInTheHeading(
  page: Page,
  request: APIRequestContext,
): Promise<number> {
  await openPlayerShowingMedia(page, request)
  const chip = await startOriginalWithAnEncode(page)
  await chip.click()
  const menu = page.getByRole('menu', { name: 'Quality' })

  await page.keyboard.press('Shift+Tab')

  const symbol = headingCaution(page, ORIGINAL_EXPLANATION)
  await expect(symbol).toBeFocused()
  expect(await ringOnActiveElement(page)).toMatchObject(RING)
  // The ring is drawn its offset away from the symbol's box, and is its outline's width thick.
  const ringReach = Number.parseFloat(RING.offset) + Number.parseFloat(RING.outline)
  const heading = await menuHeadingBox(menu)
  const symbolBox = (await symbol.boundingBox()) as Box
  return symbolBox.x - ringReach - (heading.x + heading.width)
}

test("the focus ring on the caution in the Quality menu's heading leaves the menu's name clear", async ({
  page,
  request,
}) => {
  const room = await roomBetweenTheNameAndTheRingOnTheCautionInTheHeading(page, request)

  expect(room).toBeGreaterThan(0)
})

// WCAG 2.2 asks that a pointer can move onto the content that its hover shows (1.4.13). The pointer
// rests on the caution, then moves in a straight line to the middle of the message. Returns the
// message as the open menu shows it.
async function movePointerFromTheCautionInTheHeadingOntoItsMessage(page: Page): Promise<Locator> {
  const menu = page.getByRole('menu', { name: 'Quality' })
  const symbol = headingCaution(page, ORIGINAL_EXPLANATION)
  await symbol.hover()
  const message = shownMessage(menu, ORIGINAL_EXPLANATION)
  const start = (await symbol.boundingBox()) as Box
  const end = (await message.boundingBox()) as Box
  const sideways = end.x + end.width < start.x
  await page.mouse.move(
    sideways ? end.x + end.width / 2 : start.x + start.width / 2,
    sideways ? start.y + start.height / 2 : end.y + end.height / 2,
    { steps: 40 },
  )
  return message
}

test('the message beside the menu stays while the pointer moves onto it from the caution in the heading, and goes when the pointer leaves it', async ({
  page,
  request,
}) => {
  await openPlayerShowingMedia(page, request)
  const chip = await startOriginalWithAnEncode(page)
  await chip.click()

  const message = await movePointerFromTheCautionInTheHeadingOntoItsMessage(page)

  await expect(message).toBeVisible()
  await page.mouse.move(100, 100)
  await expect(message).toBeHidden()
})

test('on a phone the message above the menu stays while the pointer moves onto it from the caution in the heading', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 375, height: 667 })
  await openPlayerShowingMedia(page, request)
  const chip = await startOriginalWithAnEncode(page)
  await chip.click()

  const message = await movePointerFromTheCautionInTheHeadingOntoItsMessage(page)

  await expect(message).toBeVisible()
})

test('on a phone the message above the menu stays while the pointer moves along the top of the menu before it moves up onto it', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 375, height: 667 })
  await openPlayerShowingMedia(page, request)
  const chip = await startOriginalWithAnEncode(page)
  await chip.click()
  const menu = page.getByRole('menu', { name: 'Quality' })
  const symbol = headingCaution(page, ORIGINAL_EXPLANATION)
  await symbol.hover()
  const message = shownMessage(menu, ORIGINAL_EXPLANATION)
  const start = (await symbol.boundingBox()) as Box
  const end = (await message.boundingBox()) as Box
  const alongTheTop = (await popoverPlacement(menu)).top + 8
  const farther = end.x + end.width * 0.75

  await page.mouse.move(start.x + start.width / 2, alongTheTop, { steps: 5 })
  await page.mouse.move(farther, alongTheTop, { steps: 10 })
  await page.mouse.move(farther, end.y + end.height / 2, { steps: 10 })

  await expect(message).toBeVisible()
})

// WCAG 2.2 asks a pointer target for 24px. A touch screen gives the caution the 44px of the mark.
// Returns the points a quarter pixel inside each edge of a square that size, centred on the glyph,
// so a target half a pixel short misses: the top, right, bottom and left edge, in order.
async function edgesOfTheTargetAround(caution: Locator, size: number): Promise<Point[]> {
  const glyph = (await caution.locator('svg').boundingBox()) as Box
  const centre = { x: glyph.x + glyph.width / 2, y: glyph.y + glyph.height / 2 }
  const reach = size / 2 - 0.25
  return [
    { x: centre.x, y: centre.y - reach },
    { x: centre.x + reach, y: centre.y },
    { x: centre.x, y: centre.y + reach },
    { x: centre.x - reach, y: centre.y },
  ]
}

interface Point {
  x: number
  y: number
}

// What a press on each of the points lands on.
async function pressesAt(page: Page, points: Point[]): Promise<(string | null)[]> {
  return page.evaluate(
    (points) =>
      points.map(({ x, y }) => {
        const pressed = document.elementFromPoint(x, y)?.closest('button')
        return pressed?.getAttribute('aria-label') ?? pressed?.textContent ?? null
      }),
    points,
  )
}

async function pressesAtTheEdgesOfTheCautionInTheHeading(
  page: Page,
  { request, size }: { request: APIRequestContext; size: number },
): Promise<(string | null)[]> {
  await openPlayerShowingMedia(page, request)
  const chip = await startOriginalWithAnEncode(page)
  await chip.click()
  const caution = headingCaution(page, ORIGINAL_EXPLANATION)
  return pressesAt(page, await edgesOfTheTargetAround(caution, size))
}

test("a press anywhere in a 24px square on the caution in the Quality menu's heading lands on the caution", async ({
  page,
  request,
}) => {
  const pressed = await pressesAtTheEdgesOfTheCautionInTheHeading(page, { request, size: 24 })

  expect(pressed).toEqual(Array(4).fill(ORIGINAL_EXPLANATION))
})

test.describe('with a touch screen', () => {
  test.use({ hasTouch: true })

  test("a tap anywhere in a 44px square on the caution in the Quality menu's heading lands on the caution", async ({
    page,
    request,
  }) => {
    const pressed = await pressesAtTheEdgesOfTheCautionInTheHeading(page, { request, size: 44 })

    expect(pressed).toEqual(Array(4).fill(ORIGINAL_EXPLANATION))
  })

  test('on a phone a tap anywhere in that square still lands on the caution while its message shows above the menu', async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width: 375, height: 667 })
    await openPlayerShowingMedia(page, request)
    const chip = await startOriginalWithAnEncode(page)
    await chip.tap()
    const menu = page.getByRole('menu', { name: 'Quality' })
    const caution = headingCaution(page, ORIGINAL_EXPLANATION)
    await caution.tap()
    await expect(shownMessage(menu, ORIGINAL_EXPLANATION)).toBeVisible()

    const pressed = await pressesAt(page, await edgesOfTheTargetAround(caution, 44))

    expect(pressed).toEqual(Array(4).fill(ORIGINAL_EXPLANATION))
  })

  test("the focus ring on the caution in the Quality menu's heading leaves the menu's name clear", async ({
    page,
    request,
  }) => {
    const room = await roomBetweenTheNameAndTheRingOnTheCautionInTheHeading(page, request)

    expect(room).toBeGreaterThan(0)
  })
})

test('on a phone the message of the caution shows above the menu, on screen', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 375, height: 667 })
  await openPlayerShowingMedia(page, request)
  const chip = await startOriginalWithAnEncode(page)
  await chip.click()
  const menu = page.getByRole('menu', { name: 'Quality' })

  await headingCaution(page, ORIGINAL_EXPLANATION).hover()

  const surface = await popoverPlacement(menu)
  const tooltip = (await shownMessage(menu, ORIGINAL_EXPLANATION).boundingBox()) as Box
  expect(tooltip.y + tooltip.height).toBeLessThan(surface.top)
  expect(tooltip.y).toBeGreaterThanOrEqual(0)
  expect(tooltip.x).toBeGreaterThanOrEqual(0)
  expect(tooltip.x + tooltip.width).toBeLessThanOrEqual(375)
})

// The share of a row's height left in sight once its menu's scroll box and the screen cut it.
async function shownShareOf(row: Locator): Promise<number> {
  return row.evaluate((node) => {
    const box = node.getBoundingClientRect()
    const menu = node.closest('[role="menu"]')?.getBoundingClientRect()
    if (!menu) {
      throw new Error('the row is in no menu')
    }
    const top = Math.max(box.top, menu.top, 0)
    const bottom = Math.min(box.bottom, menu.bottom, window.innerHeight)
    return Math.max(bottom - top, 0) / box.height
  })
}

// After the viewer picks 720p, a converted version plays at 720p, so the Quality chip carries the
// caution whose message is the longest. Returns the chip.
async function play720pConverted(page: Page): Promise<Locator> {
  await answerPick(page, {
    quality: 'HIGH_720P',
    playbackChoice: 'HIGH_720P',
    formatChange: 'COPY_FAILED',
  })
  await page.getByRole('button', { name: /^Quality/ }).click()
  await page.getByRole('menuitemradio', { name: '720p' }).click()
  const chip = page.getByRole('button', { name: /^Quality: 720p/ })
  await expect(chip).toHaveAccessibleDescription(FIXED_QUALITY_EXPLANATION)
  return chip
}

test('in a short window the Quality menu that carries a caution shows its whole selected row', async ({
  page,
  request,
}) => {
  await openPlayerShowingMedia(page, request)
  const chip = await play720pConverted(page)
  await pause(page)
  await page.setViewportSize({ width: 800, height: 300 })

  await chip.click()

  const selected = page.getByRole('menu', { name: 'Quality' }).getByRole('menuitemradio', {
    checked: true,
  })
  await expect(selected).toHaveText('720p')
  expect(await shownShareOf(selected)).toBe(1)
})

test('on a small phone held sideways the Quality menu shows its whole selected row beside an older mark', async ({
  page,
  request,
}) => {
  await openPlayerShowingMedia(page, request)
  await startOriginalWithAnEncode(page)
  const chip = await play720pConverted(page)
  await pause(page)
  await page.setViewportSize({ width: 568, height: 320 })

  await chip.click()

  const menu = page.getByRole('menu', { name: 'Quality' })
  await expect(menu.getByRole('menuitemradio', { name: /^Original\. / })).toHaveCount(1)
  const selected = menu.getByRole('menuitemradio', { checked: true })
  await expect(selected).toHaveText('720p')
  expect(await shownShareOf(selected)).toBe(1)
})

// The viewer picks a replacement audio track and the server refuses with `refusal`, so the Audio chip
// carries the caution and the track named `playing` plays on. Returns the chip.
async function playOnAfterARefusedAudioTrack(
  page: Page,
  { request, multivariant, playing, refusal }: RefusedAudioTrack,
): Promise<Locator> {
  const commentary = { position: 3, name: 'Commentary', language: 'en', mediaEndSeconds: 7200 }
  const playbackSession = playbackSessionStreaming({ replacementAudioTracks: [commentary] })
  await routePlayer(page, request, {
    multivariant,
    operations: {
      CreatePlaybackSession: { createPlaybackSession: { playbackSession, userErrors: [] } },
      SwitchPlaybackAudioTrack: {
        switchPlaybackAudioTrack: {
          playbackSession,
          userErrors: [{ __typename: 'PlaybackInvalidSpecificationError', message: refusal }],
        },
      },
    },
  })
  await page.goto(PLAYER_PATH)
  await expect(page.getByRole('slider', { name: 'Seek' })).toHaveAttribute('aria-disabled', 'false')
  const chip = page.getByRole('button', { name: `Audio: ${playing}` })
  await chip.click()
  await page.getByRole('menuitemradio', { name: 'Commentary', exact: true }).click()
  await expect(chip).toHaveAccessibleDescription(refusal)
  return chip
}

interface RefusedAudioTrack {
  request: APIRequestContext
  multivariant: string
  playing: string
  refusal: string
}

interface OpenedByTouch {
  name: string
  chip: Locator
  message: string
  selected: string
}

// The viewer opens the menu `name` from its chip, then taps the caution in its heading.
async function expectTheMessageAboveAWholeSelectedRow(
  page: Page,
  { name, chip, message, selected }: OpenedByTouch,
): Promise<void> {
  await chip.tap()
  const menu = page.getByRole('menu', { name })
  await headingCaution(page, message).tap()

  const shown = shownMessage(menu, message)
  await expect(shown).toBeInViewport({ ratio: 1 })
  const messageBox = (await shown.boundingBox()) as Box
  expect(messageBox.y + messageBox.height).toBeLessThanOrEqual((await popoverPlacement(menu)).top)
  const row = menu.getByRole('menuitemradio', { checked: true })
  await expect(row).toHaveText(selected)
  // The browser rounds the menu's scroll position, which can hide up to half a pixel of the row.
  expect(await shownShareOf(row)).toBeGreaterThan(0.98)
}

// A track name that takes two lines in the menu, on a track that is not the first.
const A_LONG_AUDIO_NAME = 'Français, avec le commentaire de la réalisatrice'
const MULTIVARIANT_PLAYING_A_LONG_AUDIO_NAME = MULTIVARIANT_WITH_TRACKS.replace(
  'LANGUAGE="en",DEFAULT=YES',
  'LANGUAGE="en",DEFAULT=NO',
).replace(
  'NAME="Français",LANGUAGE="fr",DEFAULT=NO',
  `NAME="${A_LONG_AUDIO_NAME}",LANGUAGE="fr",DEFAULT=YES`,
)

test.describe('on a small touch screen held sideways', () => {
  test.use({ hasTouch: true })

  test('a tap on the caution in the Quality menu shows a message of three lines, and the whole selected row stays in sight', async ({
    page,
    request,
  }) => {
    await openPlayerShowingMedia(page, request)
    const chip = await play720pConverted(page)
    await pause(page)
    await page.setViewportSize({ width: 568, height: 320 })

    await expectTheMessageAboveAWholeSelectedRow(page, {
      name: 'Quality',
      chip,
      message: FIXED_QUALITY_EXPLANATION,
      selected: '720p',
    })
  })

  test("a screen too low for the message and a row keeps the Quality menu's heading and its message on screen", async ({
    page,
    request,
  }) => {
    await openPlayerShowingMedia(page, request)
    const chip = await play720pConverted(page)
    await pause(page)
    await page.setViewportSize({ width: 568, height: 228 })

    await chip.tap()

    const caution = headingCaution(page, FIXED_QUALITY_EXPLANATION)
    await expect(caution).toBeInViewport({ ratio: 1 })
    await caution.tap()
    const menu = page.getByRole('menu', { name: 'Quality' })
    // The edge of the screen cuts the message's padding here, which is 11% of its height.
    await expect(shownMessage(menu, FIXED_QUALITY_EXPLANATION)).toBeInViewport({ ratio: 0.85 })
  })

  for (const { shows, multivariant, playing, refusal } of [
    {
      shows: 'a message of three lines',
      multivariant: MULTIVARIANT_WITH_TRACKS,
      playing: 'English',
      refusal:
        "This video can't be played right now. Ask your server admin to check the server logs.",
    },
    {
      shows: 'a message above a track name of two lines',
      multivariant: MULTIVARIANT_PLAYING_A_LONG_AUDIO_NAME,
      playing: A_LONG_AUDIO_NAME,
      refusal: 'Every transcode slot is busy. Try again in a moment.',
    },
  ]) {
    test(`a tap on the caution in the Audio menu shows ${shows}, and the whole selected row stays in sight`, async ({
      page,
      request,
    }) => {
      const chip = await playOnAfterARefusedAudioTrack(page, {
        request,
        multivariant,
        playing,
        refusal,
      })
      await page.setViewportSize({ width: 568, height: 320 })

      await expectTheMessageAboveAWholeSelectedRow(page, {
        name: 'Audio',
        chip,
        message: refusal,
        selected: playing,
      })
    })
  }
})

// The symbol is judged by the pixels the browser paints. At two device pixels to a CSS pixel its
// stroke covers whole pixels, so a screenshot holds its solid color.
test.describe(() => {
  test.use({ deviceScaleFactor: 2 })

  // What the symbol is painted on: the chip under the part of it on the chip, which is lighter
  // than the bar, and whatever else lies most under the symbol's box. `solid` counts the pixels
  // painted in the symbol's own color, which a thinner or fainter stroke lowers.
  async function cautionContrast(chip: Locator) {
    const pixels = await paintedPixels(chip.getByTestId('caution-badge'))
    const { mark, backdrop } = paintedMark(pixels)
    const chipFill = paintedMark(await paintedPixels(chip)).backdrop
    return {
      mark,
      solid: pixels.filter((pixel) => String(pixel) === String(mark)).length,
      onChip: contrast(mark, chipFill),
      behind: contrast(mark, backdrop),
    }
  }

  // The token's 1.75px stroke paints 192 pixels of solid yellow here in Chromium, and a 1.25px
  // stroke 98. Three quarters of 192 leaves room for another rasterizer and fails a thinner stroke.
  const SOLID_PIXELS_AT_REST = 144

  async function cautionYellow(page: Page): Promise<number[]> {
    return page.evaluate(() => {
      const probe = document.body.appendChild(document.createElement('span'))
      probe.style.color = 'var(--semantic-caution)'
      const channels = getComputedStyle(probe).color.match(/\d+/g)?.map(Number) ?? []
      probe.remove()
      return channels.slice(0, 3)
    })
  }

  test('the caution is the caution yellow at 3:1 or more at rest, under the pointer and with the menu open', async ({
    page,
    request,
  }) => {
    await openPlayerShowingMedia(page, request)
    const chip = await startOriginalWithAnEncode(page)
    await pause(page)
    await page.mouse.move(756, 200)
    const yellow = await cautionYellow(page)

    const atRest = await cautionContrast(chip)
    await chip.hover()
    const hovered = await cautionContrast(chip)
    await chip.click()
    await expect(chip).toHaveAttribute('aria-expanded', 'true')
    const open = await cautionContrast(chip)

    // The open menu's shadow falls over the chip, the symbol included.
    expect.soft(atRest.mark, 'the yellow at rest').toEqual(yellow)
    expect
      .soft(atRest.solid, 'the solid yellow at rest')
      .toBeGreaterThanOrEqual(SOLID_PIXELS_AT_REST)
    expect.soft(hovered.mark, 'the yellow under the pointer').toEqual(yellow)
    for (const [state, measured] of Object.entries({ atRest, hovered, open })) {
      expect.soft(measured.onChip, `${state}: on the chip`).toBeGreaterThanOrEqual(3)
      expect.soft(measured.behind, `${state}: behind the symbol`).toBeGreaterThanOrEqual(3)
    }
  })

  test('the caution reads at 3:1 or more over a white frame', async ({ page, request }) => {
    await openPlayerShowingMedia(page, request)
    const chip = await startOriginalWithAnEncode(page)
    await pause(page)
    // A white frame behind the controls: the brightest picture the video can show.
    await page.evaluate(() => {
      const video = document.querySelector('video')!
      video.style.visibility = 'hidden'
      video.parentElement!.style.background = '#fff'
    })

    const { onChip, behind } = await cautionContrast(chip)

    expect.soft(onChip, 'on the chip').toBeGreaterThanOrEqual(3)
    expect(behind, 'behind the symbol').toBeGreaterThanOrEqual(3)
  })

  // The mark in the menu shares the symbol's yellow on every row, the selected one included.
  test('the quality mark is the caution yellow at 3:1 or more on a resting, a hovered and a selected row', async ({
    page,
    request,
  }) => {
    await openPlayerShowingMedia(page, request)
    await answerPick(page, {
      quality: 'HIGH_720P',
      playbackChoice: 'HIGH_720P',
      formatChange: 'COPY_FAILED',
    })
    const chip = await startOriginalWithAnEncode(page)
    const yellow = await cautionYellow(page)
    const markOn = async (row: Locator) => {
      const { mark, backdrop } = paintedMark(await paintedPixels(row.getByTestId('mark')))
      return { mark, contrast: contrast(mark, backdrop) }
    }
    await chip.click()
    const menu = page.getByRole('menu', { name: 'Quality' })
    const original = menu.getByRole('menuitemradio', { name: /^Original/ })

    const resting = await markOn(original)
    await original.hover()
    const hovered = await markOn(original)
    await menu.getByRole('menuitemradio', { name: '720p' }).click()
    const fixed = page.getByRole('button', { name: /^Quality: 720p/ })
    await expect(fixed).toHaveAccessibleDescription(FIXED_QUALITY_EXPLANATION)
    await fixed.click()
    const selectedRow = menu.getByRole('menuitemradio', { checked: true })
    await expect(selectedRow).toHaveText('720p')
    const selected = await markOn(selectedRow)

    for (const [row, measured] of Object.entries({ resting, hovered, selected })) {
      expect.soft(measured.mark, `${row}: the yellow`).toEqual(yellow)
      expect.soft(measured.contrast, `${row}: against the row`).toBeGreaterThanOrEqual(3)
    }
  })

  test("the caution in the Quality menu's heading is the caution yellow at 3:1 or more", async ({
    page,
    request,
  }) => {
    await openPlayerShowingMedia(page, request)
    const chip = await startOriginalWithAnEncode(page)
    const yellow = await cautionYellow(page)
    await chip.click()

    const { mark, backdrop } = paintedMark(
      await paintedPixels(headingCaution(page, ORIGINAL_EXPLANATION)),
    )

    expect.soft(mark, 'the yellow').toEqual(yellow)
    expect(contrast(mark, backdrop), 'against the menu').toBeGreaterThanOrEqual(3)
  })

  test("the caution in the Quality menu's heading keeps 3:1 or more when the system forces its colors", async ({
    page,
    request,
  }) => {
    await openPlayerShowingMedia(page, request)
    const chip = await startOriginalWithAnEncode(page)
    await chip.click()
    const symbol = headingCaution(page, ORIGINAL_EXPLANATION)

    for (const palette of ['light', 'dark'] as const) {
      await page.emulateMedia({ forcedColors: 'active', colorScheme: palette })
      expect(await page.evaluate(() => matchMedia('(forced-colors: active)').matches)).toBe(true)
      const { mark, backdrop } = paintedMark(await paintedPixels(symbol))

      expect
        .soft(contrast(mark, backdrop), `in a ${palette} forced palette`)
        .toBeGreaterThanOrEqual(3)
    }
  })

  test('the quality mark keeps 3:1 or more when the system forces its colors', async ({
    page,
    request,
  }) => {
    await openPlayerShowingMedia(page, request)
    const chip = await startOriginalWithAnEncode(page)
    await chip.click()
    const mark = page.getByRole('menuitemradio', { name: /^Original/ }).getByTestId('mark')

    for (const palette of ['light', 'dark'] as const) {
      await page.emulateMedia({ forcedColors: 'active', colorScheme: palette })
      expect(await page.evaluate(() => matchMedia('(forced-colors: active)').matches)).toBe(true)
      const { mark: painted, backdrop } = paintedMark(await paintedPixels(mark))

      expect
        .soft(contrast(painted, backdrop), `in a ${palette} forced palette`)
        .toBeGreaterThanOrEqual(3)
    }
  })

  // Forced colors remove the yellow; the triangle's shape, in the chip's text color, is left.
  test('the caution keeps 3:1 or more when the system forces its colors', async ({
    page,
    request,
  }) => {
    await openPlayerShowingMedia(page, request)
    const chip = await startOriginalWithAnEncode(page)
    await pause(page)
    const badge = chip.getByTestId('caution-badge')

    for (const palette of ['light', 'dark'] as const) {
      await page.emulateMedia({ forcedColors: 'active', colorScheme: palette })
      expect(await page.evaluate(() => matchMedia('(forced-colors: active)').matches)).toBe(true)
      const { mark, backdrop } = paintedMark(await paintedPixels(badge))

      expect
        .soft(contrast(mark, backdrop), `in a ${palette} forced palette`)
        .toBeGreaterThanOrEqual(3)
    }
  })
})

test('the mark that outlives its caution explains itself beside the menu, level with its row', async ({
  page,
  request,
}) => {
  await openPlayerShowingMedia(page, request)
  await markOriginal(page)

  await page.getByRole('button', { name: 'Quality: 720p' }).click()
  await page.keyboard.press('Home')

  const menu = (await page.getByRole('menu', { name: 'Quality' }).boundingBox()) as Box
  const row = (await page
    .getByRole('menuitemradio', { name: `Original. ${ORIGINAL_EXPLANATION}` })
    .boundingBox()) as Box
  const explanation = (await page.getByText(ORIGINAL_EXPLANATION).boundingBox()) as Box
  expect(explanation.x + explanation.width).toBeLessThan(menu.x)
  expect(explanation.y).toBeCloseTo(row.y, 0)
})

// After 720p played a converted version, the viewer picks Auto, which plays as asked: the caution
// goes, and 720p keeps a mark that explains itself. Original and Auto sit above 720p. Returns the
// open Quality menu's 720p row.
async function open720pMarkedBelowOtherRows(page: Page): Promise<Locator> {
  await play720pConverted(page)
  await page.getByRole('button', { name: /^Quality/ }).click()
  await page.getByRole('menuitemradio', { name: 'Auto', exact: true }).click()
  const chip = page.getByRole('button', { name: /^Quality: Auto/ })
  await expect(chip).toHaveAccessibleDescription('')
  await chip.click()
  return page.getByRole('menuitemradio', { name: `720p. ${FIXED_QUALITY_EXPLANATION}` })
}

// WCAG 2.2 asks that a pointer can move onto the content that its hover shows (1.4.13). The pointer
// rests on the row, then moves in a straight line to the middle of the row's explanation: sideways
// to an explanation beside the menu, or up across the rows above to an explanation above the menu.
async function movePointerFromTheRowOntoItsExplanation(page: Page, row: Locator): Promise<Locator> {
  await row.hover()
  const explanation = page.getByText(FIXED_QUALITY_EXPLANATION)
  await expect(explanation).toBeVisible()
  const start = (await row.boundingBox()) as Box
  const end = (await explanation.boundingBox()) as Box
  const sideways = end.x + end.width < start.x
  await page.mouse.move(
    sideways ? end.x + end.width / 2 : start.x + start.width / 2,
    sideways ? start.y + start.height / 2 : end.y + end.height / 2,
    { steps: 40 },
  )
  return explanation
}

test("a mark's explanation beside the menu stays while the pointer moves onto it from its row", async ({
  page,
  request,
}) => {
  await openPlayerShowingMedia(page, request)
  const row = await open720pMarkedBelowOtherRows(page)

  const explanation = await movePointerFromTheRowOntoItsExplanation(page, row)

  await expect(explanation).toBeVisible()
})

test("on a phone a mark's explanation above the menu stays while the pointer moves onto it from its row, across the rows above", async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 375, height: 667 })
  await openPlayerShowingMedia(page, request)
  const row = await open720pMarkedBelowOtherRows(page)

  const explanation = await movePointerFromTheRowOntoItsExplanation(page, row)

  await expect(explanation).toBeVisible()
})

test("a mark's explanation beside the menu goes when the pointer moves from its row onto the row above", async ({
  page,
  request,
}) => {
  await openPlayerShowingMedia(page, request)
  const row = await open720pMarkedBelowOtherRows(page)
  await row.hover()
  await expect(page.getByText(FIXED_QUALITY_EXPLANATION)).toBeVisible()

  const above = (await page
    .getByRole('menuitemradio', { name: 'Auto', exact: true })
    .boundingBox()) as Box
  await page.mouse.move(above.x + above.width / 2, above.y + above.height / 2, { steps: 10 })

  await expect(page.getByText(FIXED_QUALITY_EXPLANATION)).toBeHidden()
})

// Original falls back to Auto, 720p then plays a converted version, and the viewer picks Auto,
// which plays as asked. Original and 720p keep marks that explain themselves. Returns the open
// Quality menu.
async function openTheMenuWithTwoMarkedRows(page: Page): Promise<Locator> {
  await startOriginalWithAnEncode(page)
  await open720pMarkedBelowOtherRows(page)
  return page.getByRole('menu', { name: 'Quality' })
}

test('on a phone a marked row that the pointer crossed on its way up explains itself once the pointer leaves the way', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 375, height: 667 })
  await openPlayerShowingMedia(page, request)
  const menu = await openTheMenuWithTwoMarkedRows(page)
  const original = menu.getByRole('menuitemradio', { name: `Original. ${ORIGINAL_EXPLANATION}` })
  await menu.getByRole('menuitemradio', { name: `720p. ${FIXED_QUALITY_EXPLANATION}` }).hover()
  const crossed = (await original.boundingBox()) as Box
  await page.mouse.move(crossed.x + crossed.width / 2, crossed.y + crossed.height / 2, {
    steps: 20,
  })
  await expect(page.getByText(FIXED_QUALITY_EXPLANATION)).toBeVisible()

  await page.mouse.move(crossed.x + 16, crossed.y + crossed.height / 2, { steps: 10 })

  await expect(page.getByText(ORIGINAL_EXPLANATION)).toBeVisible()
})

test('on a phone the explanation sits above the menu', async ({ page, request }) => {
  await page.setViewportSize({ width: 375, height: 667 })
  await openPlayerShowingMedia(page, request)
  await markOriginal(page)

  await page.getByRole('button', { name: 'Quality: 720p' }).click()
  await page.keyboard.press('Home')

  const menu = (await page.getByRole('menu', { name: 'Quality' }).boundingBox()) as Box
  const explanation = (await page.getByText(ORIGINAL_EXPLANATION).boundingBox()) as Box
  expect(explanation.y + explanation.height).toBeLessThan(menu.y)
  expect(explanation.x).toBeGreaterThanOrEqual(0)
  expect(explanation.x + explanation.width).toBeLessThanOrEqual(375)
})

test('the explanation moves above the menu when the player narrows while it shows', async ({
  page,
  request,
}) => {
  await openPlayerShowingMedia(page, request)
  await markOriginal(page)
  await page.getByRole('button', { name: 'Quality: 720p' }).click()
  await page.keyboard.press('Home')
  await expect(page.getByText(ORIGINAL_EXPLANATION)).toBeVisible()

  await page.setViewportSize({ width: 375, height: 667 })

  // The menu moves the explanation on the window's resize event, which follows the new viewport.
  await expect
    .poll(async () => {
      const menu = (await page.getByRole('menu', { name: 'Quality' }).boundingBox()) as Box
      const explanation = (await page.getByText(ORIGINAL_EXPLANATION).boundingBox()) as Box
      return menu.y - (explanation.y + explanation.height)
    })
    .toBeGreaterThan(0)
  const explanation = (await page.getByText(ORIGINAL_EXPLANATION).boundingBox()) as Box
  expect(explanation.x).toBeGreaterThanOrEqual(0)
})

test('on a small phone held sideways the explanation above the menu stays on screen', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 568, height: 320 })
  await openPlayerShowingMedia(page, request)
  await markOriginal(page)
  await page.getByRole('button', { name: 'Quality: 720p' }).click()

  await page.keyboard.press('Home')

  const menu = (await page.getByRole('menu', { name: 'Quality' }).boundingBox()) as Box
  const explanation = (await page.getByText(ORIGINAL_EXPLANATION).boundingBox()) as Box
  expect(explanation.y).toBeGreaterThanOrEqual(0)
  expect(explanation.y + explanation.height).toBeLessThan(menu.y)
  await expect(page.getByRole('menuitemradio', { name: /^Original/ })).toBeInViewport()
})

test('on a small phone held sideways hovering the marked row keeps the menu still', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 568, height: 320 })
  await openPlayerShowingMedia(page, request)
  await markOriginal(page)
  await page.getByRole('button', { name: 'Quality: 720p' }).click()
  const original = page.getByRole('menuitemradio', { name: /^Original/ })

  await original.hover()
  await expect(page.getByText(ORIGINAL_EXPLANATION)).toBeVisible()

  // A row that moved from under the pointer would end its hover and move back, frame after frame.
  const rowTops = await original.evaluate(
    (row) =>
      new Promise<number[]>((resolve) => {
        const tops: number[] = []
        const sample = () => {
          tops.push(row.getBoundingClientRect().top)
          if (tops.length < 30) requestAnimationFrame(sample)
          else resolve(tops)
        }
        requestAnimationFrame(sample)
      }),
  )
  expect(new Set(rowTops).size).toBe(1)
  await expect(page.getByText(ORIGINAL_EXPLANATION)).toBeVisible()
})

test('a refusal keeps Retry above the control bar on a phone held sideways', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 667, height: 375 })
  await routePlayer(page, request, { operations: { CreatePlaybackSession: CAPACITY_REFUSAL } })
  await page.goto(PLAYER_PATH)
  const retry = page.getByRole('button', { name: 'Retry playback' })
  await expect(retry).toBeVisible()

  const retried = page.waitForRequest((call) => operationName(call) === 'CreatePlaybackSession')
  await retry.click()
  await retried
})

test('Mute holds its place when the stream declares its length', async ({ page, request }) => {
  let answerLevelPlaylist: () => void = () => undefined
  const levelPlaylistAnswered = new Promise<void>((resolve) => (answerLevelPlaylist = resolve))
  await routePlayer(page, request, { levelPlaylistAnswered })
  await page.goto(PLAYER_PATH)
  const mute = page.getByRole('button', { name: 'Mute' })
  await expect(page.getByRole('button', { name: 'Play' })).toBeEnabled()
  await expect(page.getByRole('heading', { level: 1, name: 'Northern Line' })).toBeVisible()
  const unknownLength = await mute.boundingBox()

  answerLevelPlaylist()

  await expect(page.getByText('0:00 / 47:04')).toBeVisible()
  const knownLength = await mute.boundingBox()
  expect(knownLength?.x).toBeCloseTo(unknownLength?.x ?? Number.NaN, 0)
})

// Mantine paints the track on its ::before, which reaches past the track element on both sides.
async function seekTrackWithinCorners(page: Page) {
  return sliderTrack(page, 'Seek').evaluate((container) => {
    const track = container.firstElementChild
    const bar = container.parentElement?.parentElement
    if (!track || !bar) {
      throw new Error('the seek track sits outside the control bar')
    }
    const box = track.getBoundingClientRect()
    const painted = getComputedStyle(track, '::before')
    const outline = bar.getBoundingClientRect()
    const corner = Number.parseFloat(getComputedStyle(bar).borderTopLeftRadius)
    return {
      left: box.left + Number.parseFloat(painted.left) - (outline.left + corner),
      right: outline.right - corner - (box.right - Number.parseFloat(painted.right)),
    }
  })
}

for (const viewport of [
  { width: 1512, height: 850 },
  { width: 375, height: 667 },
]) {
  test(`the seek track ends inside the control bar's rounded corners ${viewport.width} wide`, async ({
    page,
    request,
  }) => {
    await page.setViewportSize(viewport)
    await openPlayer(page, request)

    const inset = await seekTrackWithinCorners(page)
    expect(inset.left).toBeGreaterThanOrEqual(0)
    expect(inset.right).toBeGreaterThanOrEqual(0)
  })
}

const LAYOUTS = [
  { device: 'a phone', viewport: { width: 375, height: 667 }, volumeShown: false, oneRow: false },
  {
    device: 'a phone held sideways',
    viewport: { width: 667, height: 375 },
    volumeShown: false,
    oneRow: true,
  },
  { device: 'a tablet', viewport: { width: 820, height: 1180 }, volumeShown: false, oneRow: true },
  {
    device: 'a small laptop',
    viewport: { width: 1024, height: 768 },
    volumeShown: true,
    oneRow: true,
  },
]

for (const { device, viewport, volumeShown, oneRow } of LAYOUTS) {
  test(`the control bar keeps its controls apart on ${device}`, async ({ page, request }) => {
    await page.setViewportSize(viewport)
    await openPlayer(page, request)
    const volume = page.getByRole('slider', { name: 'Volume' })

    await expect(volume).toBeVisible({ visible: volumeShown })
    await expectControlsApart(
      page,
      volumeShown ? [...barControls(page), volume] : barControls(page),
    )
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(viewport.width)
    const rowCentres = await Promise.all(
      [
        page.getByRole('button', { name: 'Mute' }),
        page.getByRole('button', { name: 'Play' }),
        page.getByRole('button', { name: 'Full screen' }),
      ].map(centreY),
    )
    expect(Math.max(...rowCentres) - Math.min(...rowCentres) < 8, 'one row').toBe(oneRow)
  })
}

for (const viewport of [
  { width: 568, height: 320 },
  { width: 640, height: 360 },
]) {
  test(`an hours-long timecode stays clear of Mute on a phone ${viewport.width} wide held sideways`, async ({
    page,
    request,
  }) => {
    await page.setViewportSize(viewport)
    await openPlayer(page, request, { levelPlaylist: singleSegmentLevelPlaylist(7471) })
    const timecode = page.getByText('0:00:00 / 2:04:31')
    await expect(timecode).toBeAttached()

    const mute = (await page.getByRole('button', { name: 'Mute' }).boundingBox()) as Box
    for (const text of [page.getByRole('heading', { level: 1 }), timecode]) {
      expect(overlap(await paintedBox(text), mute), `${String(text)} runs under Mute`).toBe(false)
    }
  })
}

// The title gives way to an ellipsis this narrow, so only the buttons must stay whole and apart.
test('the control bar keeps its buttons apart on a small phone held sideways', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 568, height: 320 })
  await openPlayer(page, request)

  await expectControlsApart(page, barControls(page).slice(2))
  await page.getByRole('button', { name: 'Forward 10 seconds' }).click({ trial: true })
})

test('the chips keep their values on a phone held upright', async ({ page, request }) => {
  await page.setViewportSize({ width: 375, height: 667 })

  await openPlayer(page, request)

  for (const [chip, value] of [
    ['Quality: Auto', 'Auto'],
    ['Audio: Audio', 'Audio'],
    ['Subtitles: Off', 'Off'],
  ]) {
    await expect(
      page.getByRole('button', { name: chip }).getByText(value, { exact: true }),
    ).toBeVisible()
  }
})

async function openPlayerWithFrenchRendition(page: Page, request: APIRequestContext) {
  await routePlayer(page, request, {
    multivariant: MULTIVARIANT_WITH_TRACKS,
    operations: {
      SetLanguageOverride: { setLanguageOverride: { item: null, userErrors: [] } },
      SwitchPlaybackAudioTrack: {
        switchPlaybackAudioTrack: {
          playbackSession: {
            ...playbackSessionStreaming({}),
            audioSelection: { position: 1, renditionName: 'Français', chosenByViewer: true },
          },
          userErrors: [],
        },
      },
    },
  })
  let answerFrench!: () => void
  const ready = new Promise<void>((resolve) => (answerFrench = resolve))
  const fixture = (name: string) =>
    fileURLToPath(new URL(`fixtures/renditions/${name}`, import.meta.url))
  await page.route(/\/(stream|audio-en|audio-fr)\.m3u8/, async (route) => {
    const url = route.request().url()
    if (url.includes('audio-fr')) await ready
    const path = fixture(url.includes('stream.m3u8') ? 'video.m3u8' : 'audio.m3u8')
    return route.fulfill({ contentType: 'application/vnd.apple.mpegurl', path })
  })
  await page.route(/\/(video|audio)-(init\.mp4|segment0\.m4s)/, async (route) => {
    const path = fixture(basename(new URL(route.request().url()).pathname))
    return route.fulfill({ contentType: 'video/mp4', path })
  })
  const switches: unknown[] = []
  const overrides: unknown[] = []
  page.on('request', (call) => {
    if (new URL(call.url()).pathname !== '/graphql') return
    const operation = operationName(call)
    if (operation === 'SwitchPlaybackAudioTrack') switches.push(call.postDataJSON())
    if (operation === 'SetLanguageOverride') overrides.push(call.postDataJSON())
  })
  await page.goto(PLAYER_PATH)
  const position = () =>
    page.getByTestId('player-video').evaluate((video: HTMLVideoElement) => video.currentTime)
  await expect.poll(position).toBeGreaterThan(0)
  await pause(page)
  const pausedAt = await position()
  const frenchRequested = page.waitForRequest(/\/audio-fr\.m3u8/)
  return async () => {
    await frenchRequested
    expect(switches).toEqual([])
    expect(overrides).toEqual([])
    answerFrench()
    await expect
      .poll(() => overrides)
      .toEqual([
        expect.objectContaining({ variables: { input: { itemId: 'e1', audioLanguage: 'FR' } } }),
      ])
    expect(switches).toEqual([
      expect.objectContaining({
        variables: {
          input: {
            playbackSessionId: 'playback-1',
            streamSessionId: 'sess-1',
            selection: { renditionName: 'Français' },
            positionSeconds: pausedAt,
          },
        },
      }),
    ])
  }
}

test('the pickers switch the audio and subtitles the stream declares', async ({
  page,
  request,
}) => {
  const confirmFrench = await openPlayerWithFrenchRendition(page, request)
  await page.getByRole('button', { name: 'Audio: English' }).click()
  const audio = page.getByRole('menu', { name: 'Audio' })
  await expect(audio.getByRole('menuitemradio')).toHaveText(['English', 'Français', 'German'])
  await audio.getByRole('menuitemradio', { name: 'Français' }).click()
  await confirmFrench()
  await expect(page.getByRole('button', { name: 'Audio: Français' })).toBeFocused()

  await page.keyboard.press('Tab')
  await page.keyboard.press('Enter')
  const subtitles = page.getByRole('menu', { name: 'Subtitles' })
  await expect(subtitles.getByRole('menuitemradio', { checked: true })).toHaveText('Off')
  await page.keyboard.press('Shift+Tab')
  await expect(subtitles).toBeHidden()
  await expect(page.getByRole('button', { name: 'Subtitles: Off' })).toBeFocused()
  await page.keyboard.press('Enter')
  await page.keyboard.press('ArrowDown')
  expect(await ringOnActiveElement(page)).toMatchObject({ name: 'English (SDH)', ...RING })
  const englishRequested = page.waitForRequest(/\/subtitles-en\.m3u8/)
  await page.keyboard.press('Enter')
  await englishRequested
  const subtitlesChip = page.getByRole('button', { name: 'Subtitles: English (SDH)' })
  await expect(subtitlesChip).toBeFocused()
  await expect(subtitlesChip.getByTestId('active-track')).toBeVisible()
})

// The created playback session, with `stream` over the fields of its stream session.
function playbackSessionStreaming(stream: object): object {
  const created = PLAYER_OPERATIONS.CreatePlaybackSession as {
    createPlaybackSession: {
      playbackSession: { currentFormatAttempt: { streamSession: object } }
    }
  }
  const { playbackSession } = created.createPlaybackSession
  const { currentFormatAttempt } = playbackSession
  return {
    ...playbackSession,
    currentFormatAttempt: {
      ...currentFormatAttempt,
      streamSession: { ...currentFormatAttempt.streamSession, ...stream },
    },
  }
}

test('the Audio menu offers a replacement audio track, and a pick of it starts the stream session that plays it at the viewer position', async ({
  page,
  request,
}) => {
  const commentary = { position: 3, name: 'Commentary', language: 'en', mediaEndSeconds: 7200 }
  await routePlayer(page, request, {
    multivariant: MULTIVARIANT_WITH_TRACKS,
    operations: {
      CreatePlaybackSession: {
        createPlaybackSession: {
          playbackSession: playbackSessionStreaming({ replacementAudioTracks: [commentary] }),
          userErrors: [],
        },
      },
      SwitchPlaybackAudioTrack: {
        switchPlaybackAudioTrack: {
          playbackSession: {
            ...playbackSessionStreaming({
              id: 'sess-2',
              streamUrl: '/api/stream/e2e-commentary/multivariant.m3u8?t=playback-token',
            }),
            audioSelection: { position: 3, renditionName: null, chosenByViewer: true },
          },
          userErrors: [],
        },
      },
    },
  })
  const switches: SwitchPlaybackAudioTrackInput[] = []
  await page.route('**/graphql*', (route) => {
    const body = route.request().postDataJSON() as {
      operationName?: string
      variables?: { input?: SwitchPlaybackAudioTrackInput }
    } | null
    if (body?.operationName === 'SwitchPlaybackAudioTrack' && body.variables?.input) {
      switches.push(body.variables.input)
    }
    return route.fallback()
  })
  await page.goto(`${PLAYER_PATH}&position=603`)
  await expect(page.getByRole('slider', { name: 'Seek' })).toHaveAttribute('aria-disabled', 'false')

  await page.getByRole('button', { name: 'Audio: English' }).click()
  const audio = page.getByRole('menu', { name: 'Audio' })
  await expect(audio.getByRole('menuitemradio')).toHaveText([
    'English',
    'Français',
    'German',
    'Commentary',
  ])
  const commentaryRequested = page.waitForRequest(/\/e2e-commentary\/multivariant\.m3u8/)
  await audio.getByRole('menuitemradio', { name: 'Commentary' }).click()
  await commentaryRequested

  expect(switches).toEqual([
    {
      playbackSessionId: 'playback-1',
      streamSessionId: 'sess-1',
      selection: { position: 3 },
      positionSeconds: 603,
    },
  ])
  await expect(page.getByRole('alert')).toHaveCount(0)
})

test('Space chooses the picker row that has focus and shows its ring, after a click on the chip or an arrow key', async ({
  page,
  request,
}) => {
  const confirmFrench = await openPlayerWithFrenchRendition(page, request)
  const chip = page.getByRole('button', { name: /^Audio/ })
  const audio = page.getByRole('menu', { name: 'Audio' })

  await chip.click()
  await expect(audio.getByRole('menuitemradio', { name: 'English' })).toBeFocused()
  await page.keyboard.down('Space')
  expect(await ringOnActiveElement(page)).toMatchObject({ name: 'English', ...RING })
  await page.keyboard.up('Space')
  await expect(audio).toBeHidden()
  await expect(page.getByRole('button', { name: 'Audio: English' })).toBeFocused()
  expect(await videoPaused(page)).toBe(true)

  await chip.click()
  await page.keyboard.press('ArrowDown')
  await expect(audio.getByRole('menuitemradio', { name: 'Français' })).toBeFocused()
  await page.keyboard.press('Space')
  await confirmFrench()
  await expect(page.getByRole('button', { name: 'Audio: Français' })).toBeFocused()
  expect(await videoPaused(page)).toBe(true)
})

test('Space plays the video, and opens no menu, on an Audio chip clicked before its choices arrived', async ({
  page,
  request,
}) => {
  await routePlayer(page, request)
  let answerMultivariant: () => void = () => undefined
  const multivariantAnswered = new Promise<void>((resolve) => (answerMultivariant = resolve))
  await page.route('**/api/stream/**/multivariant.m3u8*', async (route) => {
    await multivariantAnswered
    return route.fulfill({
      contentType: 'application/vnd.apple.mpegurl',
      body: MULTIVARIANT_WITH_TRACKS,
    })
  })
  await page.goto('/play/file-1')
  const chip = page.getByRole('button', { name: /^Audio/ })
  await expect(chip).toHaveAttribute('aria-disabled', 'true')
  await clickAriaDisabled(page, chip)
  answerMultivariant()
  await expect(page.getByRole('button', { name: 'Audio: English' })).toBeFocused()
  await expect(page.getByRole('button', { name: 'Play' })).toBeEnabled()

  await page.keyboard.press('Space')

  await expect(page.getByRole('menu', { name: 'Audio' })).toBeHidden()
  expect(await videoPaused(page)).toBe(false)
  expect(await ringOnActiveElement(page)).not.toMatchObject(RING)
})

for (const viewport of [
  { width: 1512, height: 850 },
  { width: 667, height: 375 },
]) {
  test(`an open picker points at its chip from above the bar at ${viewport.width} wide`, async ({
    page,
    request,
  }) => {
    await page.setViewportSize(viewport)
    await openPlayer(page, request, { multivariant: MULTIVARIANT_WITH_TRACKS })
    const chip = page.getByRole('button', { name: 'Subtitles: Off' })

    await chip.click()

    const popover = await popoverPlacement(page.getByRole('menu', { name: 'Subtitles' }))
    const chipBox = (await chip.boundingBox()) as Box
    const seekBox = (await page.getByRole('slider', { name: 'Seek' }).boundingBox()) as Box
    expect(popover.left).toBeGreaterThanOrEqual(0)
    expect(popover.right).toBeLessThanOrEqual(viewport.width)
    expect(popover.top).toBeGreaterThanOrEqual(0)
    expect(popover.bottom).toBeLessThan(seekBox.y)
    expect(popover.caretX).toBeCloseTo(chipBox.x + chipBox.width / 2, 0)
  })
}

const H264_HD = {
  __typename: 'VideoFormat',
  codec: 'h264',
  width: 1280,
  height: 720,
  frameRate: 25,
  bitrate: 1_800_000,
  videoRange: 'SDR',
  dolbyVision: false,
  details: null,
}

// The server encodes the HEVC source because the browser declares no HEVC, and copies its audio.
const ENCODE_DECISION = {
  PlaybackDecisions: {
    playbackSession: {
      __typename: 'PlaybackSession',
      id: 'playback-1',
      decisions: [
        {
          __typename: 'PlaybackDecision',
          formatAttempt: 1,
          streamSessionId: 'sess-1',
          video: {
            __typename: 'VideoDelivery',
            delivery: 'ENCODE',
            source: { ...H264_HD, codec: 'hevc', bitrate: 6_000_000 },
            output: H264_HD,
          },
          audio: {
            __typename: 'AudioDelivery',
            delivery: 'COPY',
            source: { __typename: 'AudioFormat', codec: 'aac', channels: 2, bitrate: 128_000 },
            output: { __typename: 'AudioFormat', codec: 'aac', channels: 2, bitrate: 128_000 },
          },
          reasons: ['VIDEO_CODEC_NOT_DECLARED'],
        },
      ],
    },
  },
}

async function openPlaybackData(page: Page): Promise<Locator> {
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('menuitemradio', { name: 'Playback data' }).click()
  return page.getByRole('region', { name: 'Playback data' })
}

function factIn(panel: Locator, group: string, name: string): Locator {
  return panel
    .getByRole('region', { name: group })
    .getByRole('term')
    .filter({ hasText: new RegExp(`^${name}$`) })
    .locator('xpath=following-sibling::dd')
}

function trackIn(panel: Locator, name: string): Locator {
  return panel.getByRole('region', { name: 'Server' }).getByRole('region', { name })
}

test('playback data shows what hls.js reports of the playing variant and why the server encodes', async ({
  page,
  request,
}) => {
  await routePlayer(page, request, {
    operations: { MovieDetail: MOVIE_DETAIL, ...ENCODE_DECISION },
  })
  await serveTheFirstMediaSegment(page)
  await page.goto('/movie/m1')
  await page.getByRole('link', { name: 'Play' }).click()
  await expect(page.getByRole('button', { name: 'Pause' })).toBeVisible()

  const panel = await openPlaybackData(page)

  await expect(factIn(panel, 'Player', 'Quality step')).toHaveText('720p · 2 Mb/s (1 of 1)')
  await expect(factIn(panel, 'Player', 'Resolution')).toHaveText('1280×720')
  await expect(factIn(panel, 'Player', 'Video codec')).toHaveText('avc1.64001f')
  await expect(factIn(panel, 'Player', 'Audio')).toHaveText('mp4a.40.2 stereo')
  await expect(factIn(panel, 'Player', 'HDR mode')).toHaveText('SDR')
  await expect(factIn(panel, 'This screen', 'Screen')).toHaveText(/^\d+×\d+ at [\d.]+×$/)
  await expect(factIn(panel, 'This screen', 'Browser')).toHaveText(/^Chrome \d+$/)
  const video = trackIn(panel, 'Video')
  await expect(video.getByRole('heading')).toHaveText('Video Encode')
  await expect(video.getByRole('row', { name: /^Codec \(changed\)/ })).toHaveText(/HEVC\s*H\.264/)
  await expect(video.getByRole('list', { name: 'Video reasons' })).toHaveText(
    "This device can't play the video's codec (HEVC).",
  )

  await panel.getByRole('button', { name: 'Close playback data' }).click()

  await expect(panel).toBeHidden()
  await expect(page.getByRole('button', { name: 'Pause' })).toBeVisible()
})

test('playback data keeps its secondary labels readable over a white frame', async ({
  page,
  request,
}) => {
  await openPlayer(page, request, { operations: ENCODE_DECISION })
  const panel = await openPlaybackData(page)
  await expect(trackIn(panel, 'Video').getByRole('heading')).toHaveText('Video Encode')
  // A white frame behind the panel: the brightest picture the video can show.
  await page.evaluate(() => {
    const video = document.querySelector('video')!
    video.style.visibility = 'hidden'
    video.parentElement!.style.background = '#fff'
  })
  const box = (await panel.boundingBox())!

  const fill = await averageColor(page, {
    x: box.x + 4,
    y: box.y + box.height / 2,
    width: 8,
    height: 8,
  })

  // text.secondary is white at 50% over the panel's fill.
  const label = fill.map((channel) => channel / 2 + 255 / 2)
  expect(contrast(label, fill)).toBeGreaterThanOrEqual(4.5)
})

// The mean color of a region of the page as it renders, read back from a screenshot.
async function averageColor(page: Page, clip: Box): Promise<number[]> {
  const png = (await page.screenshot({ clip })).toString('base64')
  return page.evaluate(async (data) => {
    const image = new Image()
    image.src = `data:image/png;base64,${data}`
    await image.decode()
    const canvas = document.createElement('canvas')
    canvas.width = image.width
    canvas.height = image.height
    const context = canvas.getContext('2d')!
    context.drawImage(image, 0, 0)
    const { data: pixels } = context.getImageData(0, 0, image.width, image.height)
    const sums = [0, 0, 0]
    for (let index = 0; index < pixels.length; index += 4) {
      for (let channel = 0; channel < 3; channel++) {
        sums[channel] += pixels[index + channel]
      }
    }
    return sums.map((sum) => sum / (pixels.length / 4))
  }, png)
}

// One audio rendition whose name wraps the control bar onto another row on a phone.
const MULTIVARIANT_WITH_A_LONG_AUDIO_NAME = MULTIVARIANT.replace(
  'NAME="Audio"',
  'NAME="English, with the director and cast commentary"',
)

for (const viewport of [
  { name: 'a narrow phone held upright', width: 320, height: 568 },
  { name: 'a phone held upright', width: 375, height: 667 },
  {
    name: 'a phone held upright with a long audio track name',
    width: 375,
    height: 667,
    multivariant: MULTIVARIANT_WITH_A_LONG_AUDIO_NAME,
  },
  { name: 'a phone held sideways', width: 667, height: 375 },
  { name: 'a tablet held upright', width: 768, height: 1024 },
  { name: 'a small laptop window', width: 800, height: 600 },
  { name: 'a laptop', width: 1280, height: 800 },
  { name: 'a short laptop window', width: 1280, height: 600 },
]) {
  test(`on ${viewport.name} playback data stays on screen and leaves Back and Seek usable`, async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width: viewport.width, height: viewport.height })
    await openPlayer(page, request, {
      operations: ENCODE_DECISION,
      multivariant: viewport.multivariant,
    })

    const panel = await openPlaybackData(page)

    await expect(trackIn(panel, 'Video').getByRole('heading')).toHaveText('Video Encode')
    const back = page.getByRole('button', { name: 'Back', exact: true })
    const panelBox = await panel.boundingBox()
    const backBox = await back.boundingBox()
    expect(panelBox && backBox).not.toBeNull()
    expect(panelBox!.x).toBeGreaterThanOrEqual(16)
    expect(panelBox!.x + panelBox!.width).toBeLessThanOrEqual(viewport.width - 16)
    const besideBack = panelBox!.x >= backBox!.x + backBox!.width
    const belowBack = panelBox!.y >= backBox!.y + backBox!.height
    expect(besideBack || belowBack).toBe(true)
    await back.click({ trial: true })
    const head = [
      panel.getByRole('heading', { name: 'Playback data' }),
      panel.getByRole('region', { name: 'Summary' }),
      panel.getByRole('button', { name: 'Close playback data' }),
    ]
    const headBoxes = await Promise.all(head.map((part) => part.boundingBox()))
    for (const [index, box] of headBoxes.entries()) {
      expect(box).not.toBeNull()
      expect(box!.x + box!.width).toBeLessThanOrEqual(panelBox!.x + panelBox!.width)
      for (const other of headBoxes.slice(index + 1)) {
        expect(overlap(box!, other!)).toBe(false)
      }
    }
    for (const chip of await panel
      .getByRole('region', { name: 'Summary' })
      .locator('dl > div')
      .all()) {
      const chipBox = await chip.boundingBox()
      expect(overlap(chipBox!, headBoxes[2]!)).toBe(false)
      expect(chipBox!.x + chipBox!.width).toBeLessThanOrEqual(panelBox!.x + panelBox!.width)
    }
    const seek = page.getByRole('slider', { name: 'Seek' })
    const seekBox = await seek.boundingBox()
    expect(panelBox!.y + panelBox!.height).toBeLessThanOrEqual(seekBox!.y)
    await seek.click({ trial: true })
  })
}
