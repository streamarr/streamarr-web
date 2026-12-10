import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import type { SubtitleMode } from '../src/graphql/generated/graphql'
import { STUB_URL } from './ports'
import {
  MULTIVARIANT,
  operationName,
  pick,
  routeMedia,
  shownCues,
  subtitleModes,
  TOKEN,
} from './subtitleStream'

// A stream session that started before its file's subtitles were extracted plays no subtitle
// rendition. Once the server announces the extraction, a switch replaces it with a stream session
// that plays them, from where the viewer watches (ADR 0097).
test.use({ viewport: { width: 1512, height: 850 }, serviceWorkers: 'block' })

const PLAYBACK_ID = 'playback-1'
const STARTED_ID = 'sess-1'
const REFUSAL = 'Every transcode slot is busy. Try again in a moment.'

const WITHOUT_RENDITIONS = MULTIVARIANT.split('\n')
  .filter((line) => !line.includes('TYPE=SUBTITLES'))
  .join('\n')
  .replace(',SUBTITLES="subs"', '')

const EXTRACTED = [
  { position: 0, name: 'English', language: 'en', forced: false },
  { position: 1, name: 'English Forced', language: 'en', forced: true },
  { position: 2, name: 'French Forced', language: 'fr', forced: true },
]

function playbackSession(streamSession: Record<string, unknown>) {
  return {
    __typename: 'PlaybackSession',
    id: PLAYBACK_ID,
    formatAttemptCount: 1,
    maximumFormatAttempts: 4,
    requestedChoice: 'AUTO',
    playbackChoice: 'AUTO',
    formatChange: null,
    offeredChoices: ['ORIGINAL', 'AUTO', 'HIGH_720P'],
    imageSubtitleTracks: [],
    currentFormatAttempt: {
      __typename: 'ReadyPlaybackFormatAttempt',
      streamSession: {
        __typename: 'HlsStreamSession',
        transcodeMode: 'REMUX',
        videoRange: 'SDR',
        mediaEndSeconds: null,
        startingSubtitleRendition: null,
        replacementAudioTracks: [],
        ...streamSession,
      },
    },
  }
}

const STARTED = playbackSession({
  id: STARTED_ID,
  streamUrl: `/api/stream/e2e/multivariant.m3u8?t=${TOKEN}`,
})

// The stream session that replaces the started one plays the extracted tracks as renditions.
const PLAYING_ENGLISH = {
  playbackSession: playbackSession({
    id: 'sess-2',
    streamUrl: `/api/stream/e2e/multivariant.m3u8?t=${TOKEN}&subtitles=extracted`,
    startingSubtitleRendition: { __typename: 'SubtitleRendition', name: 'English', language: 'en' },
  }),
  userErrors: [],
}

interface PlayerStart {
  mode: SubtitleMode
  switchAnswer: unknown
}

function playerOperations({ mode, switchAnswer }: PlayerStart): Record<string, unknown> {
  return {
    CreatePlaybackSession: { createPlaybackSession: { playbackSession: STARTED, userErrors: [] } },
    PlayerSubtitleModes: subtitleModes(mode),
    SwitchPlaybackSubtitleTrack: { switchPlaybackSubtitleTrack: switchAnswer },
    SetLanguageOverride: { setLanguageOverride: { item: null, userErrors: [] } },
    ReportStreamSessionTimeline: { reportStreamSessionTimeline: true },
    DestroyPlaybackSession: {
      destroyPlaybackSession: { playbackSessionId: PLAYBACK_ID, userErrors: [] },
    },
  }
}

// Opens the player on the started stream session once the server's socket follows its playback
// session, and returns the input of each subtitle switch the player asks for.
async function openPlayer(
  page: Page,
  request: APIRequestContext,
  start: PlayerStart,
): Promise<unknown[]> {
  await request.post(`${STUB_URL}/__test/mode`, { data: { mode: 'renewable' } })
  await request.post(`${STUB_URL}/api/auth/refresh`)
  const operations = playerOperations(start)
  const switches: unknown[] = []
  await page.route('**/graphql', async (route) => {
    const name = operationName(route.request())
    if (name === 'SwitchPlaybackSubtitleTrack') {
      const body = route.request().postDataJSON() as { variables: { input: unknown } }
      switches.push(body.variables.input)
    }
    const data = operations[name]
    return data ? route.fulfill({ json: { data } }) : route.continue()
  })
  await routeMedia(page, (url) =>
    url.searchParams.has('subtitles') ? MULTIVARIANT : WITHOUT_RENDITIONS,
  )
  await page.goto('/play/file-1?episode=e1')
  await expect.poll(() => followedPlaybackSessions(request)).toEqual([PLAYBACK_ID])
  return switches
}

async function followedPlaybackSessions(request: APIRequestContext): Promise<unknown[]> {
  const response = await request.get(`${STUB_URL}/__test/socket`)
  const { subscriptions } = (await response.json()) as {
    subscriptions: { operationName: string; variables?: { playbackSessionId?: unknown } }[]
  }
  return subscriptions
    .filter(({ operationName }) => operationName === 'PlaybackSubtitleExtractionFinished')
    .map(({ variables }) => variables?.playbackSessionId)
}

// The server marks `preferred` as the track the Profile's preferences start on, else none.
async function announceTheExtraction(request: APIRequestContext, preferred?: string) {
  await request.post(`${STUB_URL}/__test/socket/publish`, {
    data: {
      operationName: 'PlaybackSubtitleExtractionFinished',
      payload: {
        data: {
          playbackSubtitleExtractionFinished: {
            __typename: 'PlaybackSession',
            id: PLAYBACK_ID,
            currentFormatAttempt: {
              __typename: 'ReadyPlaybackFormatAttempt',
              streamSession: {
                __typename: 'HlsStreamSession',
                id: STARTED_ID,
                subtitleTracks: [],
                replacementSubtitleTracks: EXTRACTED.map((track) => ({
                  __typename: 'ReplacementSubtitleTrack',
                  ...track,
                  preferred: track.name === preferred,
                })),
              },
            },
          },
        },
      },
    },
  })
}

function playhead(page: Page): Promise<number> {
  return page.locator('video').evaluate((video: HTMLVideoElement) => video.currentTime)
}

// Paused, so that the viewer watches at `seconds` once the seek lands within the media that came:
// every later segment never arrives.
async function watchFrom(page: Page, seconds: number) {
  const video = page.locator('video')
  await video.evaluate((element: HTMLVideoElement) => element.pause())
  await expect
    .poll(() =>
      video.evaluate((element: HTMLVideoElement) =>
        element.buffered.length > 0 ? element.buffered.end(0) : 0,
      ),
    )
    .toBeGreaterThan(seconds)
  await video.evaluate((element: HTMLVideoElement, at) => {
    element.currentTime = at
  }, seconds)
  await expect.poll(() => playhead(page)).toBe(seconds)
}

async function pickExtracted(page: Page, row: string) {
  await expect(page.getByRole('button', { name: 'Subtitles: Off' })).not.toHaveAttribute(
    'aria-disabled',
  )
  await pick(page, /^Subtitles/, row)
}

test('a pick among the extracted tracks plays them from where the viewer watches', async ({
  page,
  request,
}) => {
  const switches = await openPlayer(page, request, { mode: 'OFF', switchAnswer: PLAYING_ENGLISH })
  await expect(page.getByRole('button', { name: 'Subtitles: Off' })).toHaveAttribute(
    'aria-disabled',
    'true',
  )
  await watchFrom(page, 4)
  await announceTheExtraction(request)

  await pickExtracted(page, 'English')

  await expect.poll(() => shownCues(page)).toEqual(['Full English line'])
  expect(switches).toEqual([
    {
      playbackSessionId: PLAYBACK_ID,
      streamSessionId: STARTED_ID,
      subtitleTrackPosition: 0,
      positionSeconds: expect.any(Number),
    },
  ])
  expect((switches[0] as { positionSeconds: number }).positionSeconds).toBeGreaterThanOrEqual(4)
  expect(await playhead(page)).toBeGreaterThanOrEqual(4)
  await expect(page.getByRole('button', { name: 'Subtitles: English' })).toBeVisible()
})

test('the track the server prefers plays by itself once extracted', async ({ page, request }) => {
  const switches = await openPlayer(page, request, {
    mode: 'ALWAYS',
    switchAnswer: PLAYING_ENGLISH,
  })
  await watchFrom(page, 4)

  await announceTheExtraction(request, 'English')

  await expect.poll(() => shownCues(page)).toEqual(['Full English line'])
  expect(switches).toEqual([
    {
      playbackSessionId: PLAYBACK_ID,
      streamSessionId: STARTED_ID,
      subtitleTrackPosition: 0,
      positionSeconds: expect.any(Number),
    },
  ])
  expect(await playhead(page)).toBeGreaterThanOrEqual(4)
})

test("a refused switch keeps the started stream playing and shows the server's words", async ({
  page,
  request,
}) => {
  await openPlayer(page, request, {
    mode: 'OFF',
    switchAnswer: {
      playbackSession: STARTED,
      userErrors: [{ __typename: 'TranscodeCapacityUnavailableError', message: REFUSAL }],
    },
  })
  await watchFrom(page, 4)
  await announceTheExtraction(request)

  await pickExtracted(page, 'English')

  await expect(page.getByRole('status')).toHaveText(REFUSAL)
  await expect(page.getByRole('button', { name: 'Subtitles: Off' })).toBeVisible()
  expect(await shownCues(page)).toEqual([])
  await expect(page.getByRole('alert')).toHaveCount(0)
})
