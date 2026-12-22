import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import { STUB_URL } from './ports'
import {
  firstFrameDecoded,
  operationName,
  pick,
  PLAYBACK_ID,
  playbackSession,
  playhead,
  routeMedia,
  shownCues,
  showingTracks,
  subtitleModes,
  TOKEN,
  watchFrom,
} from './subtitleStream'

// The web client declares no subtitle layer, so the server draws a picked image track into the
// video of a stream session that replaces the one playing (streamarr-server#506).
test.use({ viewport: { width: 1512, height: 850 }, serviceWorkers: 'block' })

const STARTED_ID = 'sess-1'
const DRAWN_ID = 'sess-2'

const IMAGE_TRACKS = [
  {
    __typename: 'ImageSubtitleTrack',
    position: 3,
    name: 'English · PGS',
    format: 'PGS',
    language: 'eng',
    forced: false,
    hearingImpaired: false,
  },
]

// The text tracks behind the stream's subtitle renditions, which come before the image track.
const TEXT_TRACKS = [
  { position: 0, name: 'English' },
  { position: 1, name: 'English Forced' },
  { position: 2, name: 'French Forced' },
]

// Every stream session of the file plays the same text renditions beside the file's image tracks,
// and names the image track it burns in.
function streamSession(id: string, query: string, burnedInSubtitleTrackPosition: number | null) {
  return {
    ...playbackSession({
      id,
      streamUrl: `/api/stream/e2e/multivariant.m3u8?t=${TOKEN}${query}`,
      subtitleTracks: TEXT_TRACKS,
      burnedInSubtitleTrackPosition,
    }),
    imageSubtitleTracks: IMAGE_TRACKS,
  }
}

const STARTED = streamSession(STARTED_ID, '', null)
const DRAWING_ENGLISH = streamSession(DRAWN_ID, '&drawn=3', 3)
const DRAWING_NONE = streamSession('sess-3', '&drawn=none', null)

// Opens the player on the started stream session, which answers each subtitle switch with the
// next of `switchAnswers`, and returns the input of each switch the player asks for.
async function openPlayer(
  page: Page,
  request: APIRequestContext,
  switchAnswers: unknown[],
): Promise<unknown[]> {
  await request.post(`${STUB_URL}/__test/mode`, { data: { mode: 'renewable' } })
  await request.post(`${STUB_URL}/api/auth/refresh`)
  const operations: Record<string, unknown> = {
    CreatePlaybackSession: { createPlaybackSession: { playbackSession: STARTED, userErrors: [] } },
    PlayerSubtitleModes: subtitleModes('FORCED'),
    SetLanguageOverride: { setLanguageOverride: { item: null, userErrors: [] } },
    ReportStreamSessionTimeline: { reportStreamSessionTimeline: true },
    DestroyPlaybackSession: {
      destroyPlaybackSession: { playbackSessionId: PLAYBACK_ID, userErrors: [] },
    },
  }
  const switches: unknown[] = []
  await page.route('**/graphql*', async (route) => {
    const name = operationName(route.request())
    if (name === 'SwitchPlaybackSubtitleTrack') {
      const body = route.request().postDataJSON() as { variables: { input: unknown } }
      const answer = switchAnswers[switches.length]
      switches.push(body.variables.input)
      return route.fulfill({
        json: {
          data: { switchPlaybackSubtitleTrack: { playbackSession: answer, userErrors: [] } },
        },
      })
    }
    const data = operations[name]
    return data ? route.fulfill({ json: { data } }) : route.continue()
  })
  await routeMedia(page)
  await page.goto('/play/file-1?episode=e1')
  await expect.poll(() => shownCues(page)).toEqual(['Forced English line'])
  return switches
}

// hls.js plays each stream session through a media source of its own, from its multivariant
// playlist.
function streamsFetched(page: Page): string[] {
  const fetched: string[] = []
  page.on('request', (call) => {
    if (call.url().includes('/multivariant.m3u8')) fetched.push(new URL(call.url()).search)
  })
  return fetched
}

function source(page: Page): Promise<string> {
  return page.locator('video').evaluate((video: HTMLVideoElement) => video.src)
}

test('a picked image track replaces the stream session with one that draws it, from where the viewer watches', async ({
  page,
  request,
}) => {
  const fetched = streamsFetched(page)
  const switches = await openPlayer(page, request, [DRAWING_ENGLISH])
  await watchFrom(page, 4)
  const started = await source(page)

  await pick(page, /^Subtitles/, 'English · PGS')

  await expect.poll(() => fetched.at(-1)).toContain('drawn=3')
  await expect.poll(() => source(page)).not.toBe(started)
  await expect.poll(() => firstFrameDecoded(page)).toBe(true)
  expect(await showingTracks(page)).toEqual([])
  await expect(page.getByRole('button', { name: 'Subtitles: English · PGS' })).toBeVisible()
  expect(switches).toEqual([
    {
      playbackSessionId: PLAYBACK_ID,
      streamSessionId: STARTED_ID,
      subtitleTrackPosition: 3,
      positionSeconds: expect.any(Number),
    },
  ])
  expect((switches[0] as { positionSeconds: number }).positionSeconds).toBeGreaterThanOrEqual(4)
  expect(await playhead(page)).toBeGreaterThanOrEqual(4)
})

test('a rendition picked after an image track replaces the stream session with one that draws no track', async ({
  page,
  request,
}) => {
  const fetched = streamsFetched(page)
  const switches = await openPlayer(page, request, [DRAWING_ENGLISH, DRAWING_NONE])
  await watchFrom(page, 4)
  await pick(page, /^Subtitles/, 'English · PGS')
  await expect.poll(() => fetched.at(-1)).toContain('drawn=3')

  await pick(page, /^Subtitles/, 'English')

  await expect.poll(() => fetched.at(-1)).toContain('drawn=none')
  await expect.poll(() => shownCues(page)).toEqual(['Full English line'])
  await expect(page.getByRole('button', { name: 'Subtitles: English' })).toBeVisible()
  expect(switches.at(-1)).toEqual({
    playbackSessionId: PLAYBACK_ID,
    streamSessionId: DRAWN_ID,
    subtitleTrackPosition: 0,
    positionSeconds: expect.any(Number),
  })
})
