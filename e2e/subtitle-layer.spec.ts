import { expect, test, type APIRequestContext, type Page, type Route } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { STUB_URL } from './ports'

// The subtitle layer draws a picked ASS track from its original document and the stream session's
// font, over the HLS stream and over a directly played file alike, and the track's WebVTT rendition
// stays off. Both videos are black, so a pixel of the line's colour comes from the layer.
test.use({ viewport: { width: 1512, height: 850 }, serviceWorkers: 'block' })

const TOKEN = 'playback-token'
const ORIGINAL_DOCUMENT = `/api/stream/e2e/subtitles/1/original?t=${TOKEN}`
const FONT = `/api/stream/e2e/fonts/0?t=${TOKEN}`
const SOURCE_FILE = `/api/stream/e2e/source.mp4?t=${TOKEN}`
const DELIVERY_FAILED =
  "The subtitle track you chose couldn't load, so its subtitles aren't showing."

// A made-up sign: one magenta line in the session's font, centred on a quarter of the script's
// width and height, with no outline or shadow. libass knows the variable font by its default
// instance's family name, Space Grotesk Light.
const MAGENTA = { red: 255, green: 0, blue: 255 }
const LINE_AT = { x: 0.25, y: 0.25 }
const SIGN_DOCUMENT = [
  '[Script Info]',
  'ScriptType: v4.00+',
  'PlayResX: 1280',
  'PlayResY: 720',
  '',
  '[V4+ Styles]',
  'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
  'Style: Sign,Space Grotesk Light,140,&H00FF00FF,&H00FF00FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,5,0,0,0,1',
  '',
  '[Events]',
  'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  String.raw`Dialogue: 0,0:00:00.00,9:00:00.00,Sign,,0,0,0,,{\pos(320,180)}HHHH`,
  '',
].join('\n')

// The track's WebVTT rendition, which must stay off while the layer draws the track.
const MULTIVARIANT = [
  '#EXTM3U',
  `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Signs",LANGUAGE="en",AUTOSELECT=NO,URI="subtitles/1/stream.m3u8?t=${TOKEN}"`,
  '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2",SUBTITLES="subs"',
  `stream.m3u8?t=${TOKEN}`,
  '',
].join('\n')

const SEGMENT_SECONDS = 6
const SEGMENTS = 470

const SIGNS_TRACK = {
  __typename: 'SubtitleTrack',
  name: 'Signs',
  language: 'en',
  forced: false,
  originalDocument: { __typename: 'OriginalDocument', format: 'ASS', url: ORIGINAL_DOCUMENT },
}

const HLS_SESSION = {
  __typename: 'HlsStreamSession',
  id: 'sess-1',
  streamUrl: `/api/stream/e2e/multivariant.m3u8?t=${TOKEN}`,
  transcodeMode: 'REMUX',
  videoRange: 'SDR',
  mediaEndSeconds: null,
  startingSubtitleRendition: null,
  replacementAudioTracks: [],
  subtitleTracks: [SIGNS_TRACK],
  fonts: [{ __typename: 'Font', url: FONT }],
}

const DIRECT_PLAY_SESSION = {
  __typename: 'DirectPlayStreamSession',
  id: 'sess-1',
  streamUrl: SOURCE_FILE,
  sourceContainer: 'MP4',
  videoRange: 'SDR',
  startPositionSeconds: null,
  audioTrackPosition: 0,
  audioTracks: [{ __typename: 'AudioTrack', position: 0, language: 'en', title: null }],
  subtitleTracks: [SIGNS_TRACK],
  fonts: [{ __typename: 'Font', url: FONT }],
}

function fixturePath(file: string): string {
  return fileURLToPath(new URL(`fixtures/${file}`, import.meta.url))
}

function mediaPlaylist(segment: (index: number) => string, header: string[] = []): string {
  const segments = Array.from({ length: SEGMENTS }, (_, index) => [
    `#EXTINF:${SEGMENT_SECONDS}.0,`,
    segment(index),
  ])
  return [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    `#EXT-X-TARGETDURATION:${SEGMENT_SECONDS}`,
    '#EXT-X-PLAYLIST-TYPE:VOD',
    ...header,
    ...segments.flat(),
    '#EXT-X-ENDLIST',
    '',
  ].join('\n')
}

function webVttSegment(index: number): string {
  const lines = ['WEBVTT', 'X-TIMESTAMP-MAP=MPEGTS:0,LOCAL:00:00:00.000', '']
  if (index === 0) {
    lines.push('00:00:00.000 --> 00:00:06.000', 'Signs as WebVTT', '')
  }
  return lines.join('\n')
}

function playerOperations(streamSession: object): Record<string, unknown> {
  const languagePreference = {
    __typename: 'LanguagePreference',
    audioLanguages: ['EN'],
    subtitleLanguage: null,
    subtitleMode: 'OFF',
    audioSource: 'PROFILE',
    subtitleSource: 'PROFILE',
  }
  const state = { __typename: 'SelectedProfileState', languagePreference }
  return {
    CreatePlaybackSession: {
      createPlaybackSession: {
        playbackSession: {
          __typename: 'PlaybackSession',
          id: 'playback-1',
          formatAttemptCount: 1,
          maximumFormatAttempts: 4,
          requestedChoice: 'AUTO',
          playbackChoice: 'AUTO',
          formatChange: null,
          trackSwitchFailure: null,
          audioSelection: { position: 0, renditionName: null, chosenByViewer: false },
          offeredChoices: ['ORIGINAL', 'AUTO'],
          imageSubtitleTracks: [],
          decisions: [],
          currentFormatAttempt: { __typename: 'ReadyPlaybackFormatAttempt', streamSession },
        },
        userErrors: [],
      },
    },
    PlayerMediaTitle: {
      episode: {
        __typename: 'Episode',
        id: 'e1',
        title: 'Signs',
        episodeNumber: 1,
        season: {
          __typename: 'Season',
          id: 'season-1',
          seasonNumber: 1,
          series: { __typename: 'Series', id: 'series-1', title: 'Layer' },
        },
      },
    },
    PlayerSubtitleModes: {
      episode: {
        __typename: 'Episode',
        id: 'e1',
        selectedProfileState: state,
        season: { __typename: 'Season', id: 'season-1', selectedProfileState: state },
      },
      me: {
        __typename: 'Me',
        languagePreferences: {
          __typename: 'ProfileLanguagePreferences',
          audioLanguages: ['EN'],
          subtitleLanguage: null,
          subtitleMode: 'OFF',
        },
      },
    },
    SetLanguageOverride: { setLanguageOverride: { item: null, userErrors: [] } },
    ReportStreamSessionTimeline: { reportStreamSessionTimeline: true },
    DestroyPlaybackSession: {
      destroyPlaybackSession: { playbackSessionId: 'playback-1', userErrors: [] },
    },
  }
}

// Answers byte-range requests as the server's source file endpoint does.
async function serveBytes(route: Route, body: Buffer, contentType: string): Promise<void> {
  const range = /^bytes=(\d+)-(\d*)$/.exec(route.request().headers()['range'] ?? '')
  if (!range) {
    return route.fulfill({
      body,
      headers: { 'content-type': contentType, 'accept-ranges': 'bytes' },
    })
  }
  const start = Number(range[1])
  const end = Math.min(range[2] ? Number(range[2]) : body.length - 1, body.length - 1)
  return route.fulfill({
    status: 206,
    body: body.subarray(start, end + 1),
    headers: {
      'content-type': contentType,
      'accept-ranges': 'bytes',
      'content-range': `bytes ${start}-${end}/${body.length}`,
    },
  })
}

// Ten seconds of black 720p H.264 and silent stereo AAC; every later video segment never arrives.
// Direct play reads the same two segments as one fragmented MP4 file.
async function routeMedia(page: Page): Promise<void> {
  const initialization = await readFile(fixturePath('initialization-segment.mp4'))
  const media = await readFile(fixturePath('media-segment.m4s'))
  await page.route('**/api/stream/e2e/multivariant.m3u8*', (route) =>
    route.fulfill({ contentType: 'application/vnd.apple.mpegurl', body: MULTIVARIANT }),
  )
  await page.route(/\/api\/stream\/e2e\/stream\.m3u8/, (route) =>
    route.fulfill({
      contentType: 'application/vnd.apple.mpegurl',
      body: mediaPlaylist((index) => `segment${index}.m4s`, ['#EXT-X-MAP:URI="init.mp4"']),
    }),
  )
  await page.route(/\/api\/stream\/e2e\/segment\d+\.m4s/, () => new Promise(() => undefined))
  await page.route('**/api/stream/e2e/init.mp4*', (route) =>
    route.fulfill({ contentType: 'video/mp4', body: initialization }),
  )
  await page.route('**/api/stream/e2e/segment0.m4s*', (route) =>
    route.fulfill({ contentType: 'video/mp4', body: media }),
  )
  await page.route('**/api/stream/e2e/source.mp4*', (route) =>
    serveBytes(route, Buffer.concat([initialization, media]), 'video/mp4'),
  )
  await page.route(/\/api\/stream\/e2e\/subtitles\/1\/stream\.m3u8/, (route) =>
    route.fulfill({
      contentType: 'application/vnd.apple.mpegurl',
      body: mediaPlaylist((index) => `segment${index}.vtt?t=${TOKEN}`),
    }),
  )
  await page.route(/\/api\/stream\/e2e\/subtitles\/1\/segment(\d+)\.vtt/, (route) => {
    const [, index] = /segment(\d+)\.vtt/.exec(route.request().url()) ?? []
    return route.fulfill({
      contentType: 'text/vtt;charset=UTF-8',
      body: webVttSegment(Number(index)),
    })
  })
  await page.route('**/api/stream/e2e/subtitles/1/original*', (route) =>
    route.fulfill({ contentType: 'text/x-ssa; charset=utf-8', body: SIGN_DOCUMENT }),
  )
  await page.route('**/api/stream/e2e/fonts/0*', async (route) =>
    route.fulfill({
      contentType: 'font/woff2',
      body: await readFile(
        fileURLToPath(new URL('../public/fonts/SpaceGrotesk.woff2', import.meta.url)),
      ),
    }),
  )
}

async function openPlayer(page: Page, request: APIRequestContext, streamSession: object) {
  await request.post(`${STUB_URL}/__test/mode`, { data: { mode: 'renewable' } })
  await request.post(`${STUB_URL}/api/auth/refresh`)
  const operations = playerOperations(streamSession)
  await page.route('**/graphql', async (route) => {
    const body = route.request().postDataJSON() as { operationName?: string } | null
    const data = operations[body?.operationName ?? '']
    return data ? route.fulfill({ json: { data } }) : route.continue()
  })
  await routeMedia(page)
  await page.goto('/play/file-1?episode=e1')
  await expect(page.getByRole('button', { name: 'Subtitles: Off' })).not.toHaveAttribute(
    'aria-disabled',
  )
  await expect
    .poll(() =>
      page
        .locator('video')
        .evaluate((video: HTMLVideoElement) => video.readyState >= video.HAVE_CURRENT_DATA),
    )
    .toBe(true)
}

function subtitlesChip(page: Page) {
  return page.getByRole('button', { name: /^Subtitles/ })
}

async function pickSigns(page: Page) {
  await page.getByRole('button', { name: /^Subtitles/ }).click()
  await page.getByRole('menuitemradio', { name: 'Signs', exact: true }).click()
}

// Where the line's centre shows: its place in the script, over the picture that the element
// letterboxes inside its own box.
async function linePosition(page: Page): Promise<{ x: number; y: number }> {
  return page.locator('video').evaluate((video: HTMLVideoElement, at) => {
    const box = video.getBoundingClientRect()
    const scale = Math.min(box.width / video.videoWidth, box.height / video.videoHeight)
    const width = video.videoWidth * scale
    const height = video.videoHeight * scale
    return {
      x: box.left + (box.width - width) / 2 + width * at.x,
      y: box.top + (box.height - height) / 2 + height * at.y,
    }
  }, LINE_AT)
}

// The share of pixels of the line's colour in a box around the line's centre, as the page shows
// them: the video with the layer above it.
async function lineColourShare(page: Page): Promise<number> {
  const { x, y } = await linePosition(page)
  const clip = { x: Math.round(x - 60), y: Math.round(y - 30), width: 120, height: 60 }
  const png = await page.screenshot({ clip })
  return page.evaluate(
    async ({ base64, colour }) => {
      const response = await fetch(`data:image/png;base64,${base64}`)
      const bitmap = await createImageBitmap(await response.blob())
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
      const context = canvas.getContext('2d')
      if (!context) return 0
      context.drawImage(bitmap, 0, 0)
      const { data } = context.getImageData(0, 0, bitmap.width, bitmap.height)
      let matching = 0
      for (let index = 0; index < data.length; index += 4) {
        const near =
          Math.abs((data[index] ?? 0) - colour.red) < 60 &&
          Math.abs((data[index + 1] ?? 0) - colour.green) < 60 &&
          Math.abs((data[index + 2] ?? 0) - colour.blue) < 60
        if (near) matching += 1
      }
      return matching / (data.length / 4)
    },
    { base64: png.toString('base64'), colour: MAGENTA },
  )
}

async function showingTracks(page: Page): Promise<string[]> {
  return page.locator('video').evaluate((video: HTMLVideoElement) =>
    Array.from(video.textTracks)
      .filter((track) => track.mode === 'showing')
      .map((track) => track.label),
  )
}

for (const { delivery, streamSession } of [
  { delivery: 'an HLS stream session', streamSession: HLS_SESSION },
  { delivery: 'a direct-play stream session', streamSession: DIRECT_PLAY_SESSION },
]) {
  test(`the layer draws a picked ASS track in its colour and place over ${delivery}, and its WebVTT rendition stays off`, async ({
    page,
    request,
  }) => {
    await openPlayer(page, request, streamSession)
    expect(await lineColourShare(page)).toBe(0)
    const documentRead = page.waitForRequest((call) => call.url().includes(ORIGINAL_DOCUMENT))
    const fontRead = page.waitForRequest((call) => call.url().includes(FONT))

    await pickSigns(page)

    await documentRead
    await fontRead
    await expect.poll(() => lineColourShare(page)).toBeGreaterThan(0.05)
    expect(await showingTracks(page)).toEqual([])
    await expect(page.getByRole('button', { name: 'Subtitles: Signs' })).toBeVisible()
  })
}

test('the layer draws the line in its fallback font when the font of the stream session cannot be read', async ({
  page,
  request,
}) => {
  await openPlayer(page, request, HLS_SESSION)
  await page.route('**/api/stream/e2e/fonts/0*', (route) =>
    route.fulfill({ contentType: 'font/woff2', body: 'not a font' }),
  )
  const fontRead = page.waitForResponse((response) => response.url().includes(FONT))

  await pickSigns(page)

  await fontRead
  await expect.poll(() => lineColourShare(page)).toBeGreaterThan(0.05)
  await expect(subtitlesChip(page).getByTestId('caution-badge')).toHaveCount(0)
})

test('the Subtitles caution shows when the original document cannot be read, and picking the track again draws it', async ({
  page,
  request,
}) => {
  await openPlayer(page, request, HLS_SESSION)
  let refused = false
  await page.route('**/api/stream/e2e/subtitles/1/original*', (route) => {
    if (refused) return route.fallback()
    refused = true
    return route.fulfill({ status: 404 })
  })

  await pickSigns(page)

  await expect(subtitlesChip(page).getByTestId('caution-badge')).toBeVisible()
  await expect(subtitlesChip(page)).toHaveAccessibleDescription(DELIVERY_FAILED)
  expect(await lineColourShare(page)).toBe(0)

  await pickSigns(page)

  await expect.poll(() => lineColourShare(page)).toBeGreaterThan(0.05)
  await expect(subtitlesChip(page).getByTestId('caution-badge')).toHaveCount(0)
})

test('the layer keeps the line in its place over the picture after the window resizes', async ({
  page,
  request,
}) => {
  await openPlayer(page, request, HLS_SESSION)
  await pickSigns(page)
  await expect.poll(() => lineColourShare(page)).toBeGreaterThan(0.05)

  await page.setViewportSize({ width: 1000, height: 900 })

  await expect.poll(() => lineColourShare(page)).toBeGreaterThan(0.05)
})
