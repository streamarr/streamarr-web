import { expect, test, type APIRequestContext, type Page, type Request } from '@playwright/test'
import { fileURLToPath } from 'node:url'
import type { SubtitleMode } from '../src/graphql/generated/graphql'
import { STUB_URL } from './ports'

// The player turns subtitle renditions on by the title's subtitle mode and the playing audio, and
// each engine shows the cues of the rendition it turned on (ADR 0097).
test.use({ viewport: { width: 1512, height: 850 }, serviceWorkers: 'block' })

const TOKEN = 'playback-token'

// As the server writes a session with subtitle renditions, except that both audio renditions are
// muxed into the one variant: a full English rendition, and a forced one in each audio language.
const MULTIVARIANT = [
  '#EXTM3U',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="English",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Français",LANGUAGE="fr",DEFAULT=NO,AUTOSELECT=YES',
  `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",AUTOSELECT=NO,URI="subtitles/0/stream.m3u8?t=${TOKEN}"`,
  `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English Forced",LANGUAGE="en",FORCED=YES,AUTOSELECT=YES,URI="subtitles/1/stream.m3u8?t=${TOKEN}"`,
  `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="French Forced",LANGUAGE="fr",FORCED=YES,AUTOSELECT=YES,URI="subtitles/2/stream.m3u8?t=${TOKEN}"`,
  '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2",AUDIO="audio",SUBTITLES="subs"',
  `stream.m3u8?t=${TOKEN}`,
  '',
].join('\n')

const CUES = ['Full English line', 'Forced English line', 'Forced French line']

const SEGMENT_SECONDS = 6
const SEGMENTS = 470

// The video's and every rendition's segment list: six-second segments, as the server cuts them.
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

// Each WebVTT segment maps media time zero to cue time zero; the first holds the rendition's cue.
function webVttSegment(cue: string, index: number): string {
  const lines = ['WEBVTT', 'X-TIMESTAMP-MAP=MPEGTS:0,LOCAL:00:00:00.000', '']
  if (index === 0) {
    lines.push('00:00:00.000 --> 00:00:06.000', cue, '')
  }
  return lines.join('\n')
}

function operationName(call: Request): string {
  const body = call.postDataJSON() as { operationName?: string } | null
  return body?.operationName ?? ''
}

function subtitleModes(mode: SubtitleMode) {
  const languagePreference = {
    __typename: 'LanguagePreference',
    audioLanguages: ['EN'],
    subtitleLanguage: 'EN',
    subtitleMode: mode,
    audioSource: 'PROFILE',
    subtitleSource: 'PROFILE',
  }
  const state = { __typename: 'SelectedProfileState', languagePreference }
  return {
    episode: {
      __typename: 'Episode',
      id: 'e1',
      selectedProfileState: state,
      season: { __typename: 'Season', id: 'season-2', selectedProfileState: state },
    },
    me: {
      __typename: 'Me',
      languagePreferences: {
        __typename: 'ProfileLanguagePreferences',
        audioLanguages: ['EN'],
        subtitleLanguage: 'EN',
        subtitleMode: mode,
      },
    },
  }
}

// The title's subtitle mode, and the full rendition the server starts by it; none by default.
interface PlayerStart {
  mode: SubtitleMode
  startingSubtitleRendition?: { name: string; language: string }
}

function playerOperations({
  mode,
  startingSubtitleRendition,
}: PlayerStart): Record<string, unknown> {
  return {
    CreatePlaybackSession: {
      createPlaybackSession: {
        playbackSession: {
          id: 'playback-1',
          formatAttemptCount: 1,
          maximumFormatAttempts: 4,
          requestedChoice: 'AUTO',
          playbackChoice: 'AUTO',
          formatChange: null,
          offeredChoices: ['ORIGINAL', 'AUTO', 'HIGH_720P'],
          currentFormatAttempt: {
            __typename: 'ReadyPlaybackFormatAttempt',
            streamSession: {
              __typename: 'HlsStreamSession',
              id: 'sess-1',
              streamUrl: `/api/stream/e2e/multivariant.m3u8?t=${TOKEN}`,
              transcodeMode: 'REMUX',
              videoRange: 'SDR',
              mediaEndSeconds: null,
              startingSubtitleRendition: startingSubtitleRendition
                ? { __typename: 'SubtitleRendition', ...startingSubtitleRendition }
                : null,
              replacementAudioTracks: [],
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
    PlayerSubtitleModes: subtitleModes(mode),
    SetLanguageOverride: { setLanguageOverride: { item: null, userErrors: [] } },
    ReportStreamSessionTimeline: { reportStreamSessionTimeline: true },
    DestroyPlaybackSession: {
      destroyPlaybackSession: { playbackSessionId: 'playback-1', userErrors: [] },
    },
  }
}

// Ten seconds of black 720p H.264 and silent stereo AAC: the first video segment, from which
// hls.js takes the timestamps that place every cue. Every later video segment never arrives.
async function routeMedia(page: Page): Promise<void> {
  await page.route('**/api/stream/**/multivariant.m3u8*', (route) =>
    route.fulfill({ contentType: 'application/vnd.apple.mpegurl', body: MULTIVARIANT }),
  )
  await page.route(/\/api\/stream\/e2e\/stream\.m3u8/, (route) =>
    route.fulfill({
      contentType: 'application/vnd.apple.mpegurl',
      body: mediaPlaylist((index) => `segment${index}.m4s`, ['#EXT-X-MAP:URI="init.mp4"']),
    }),
  )
  // Registered first, since the route registered last answers a request that several match.
  await page.route(/\/api\/stream\/e2e\/segment\d+\.m4s/, () => new Promise(() => undefined))
  for (const [segment, fixture] of [
    ['init.mp4', 'initialization-segment.mp4'],
    ['segment0.m4s', 'media-segment.m4s'],
  ]) {
    const path = fileURLToPath(new URL(`fixtures/${fixture}`, import.meta.url))
    await page.route(`**/api/stream/e2e/${segment}*`, (route) =>
      route.fulfill({ contentType: 'video/mp4', path }),
    )
  }
  await page.route(/\/api\/stream\/e2e\/subtitles\/\d\/stream\.m3u8/, (route) =>
    route.fulfill({
      contentType: 'application/vnd.apple.mpegurl',
      body: mediaPlaylist((index) => `segment${index}.vtt?t=${TOKEN}`),
    }),
  )
  await page.route(/\/api\/stream\/e2e\/subtitles\/(\d)\/segment(\d+)\.vtt/, (route) => {
    const [, track, index] = /subtitles\/(\d)\/segment(\d+)\.vtt/.exec(route.request().url()) ?? []
    return route.fulfill({
      contentType: 'text/vtt;charset=UTF-8',
      body: webVttSegment(CUES[Number(track)] ?? '', Number(index)),
    })
  })
}

async function openPlayer(page: Page, request: APIRequestContext, start: PlayerStart) {
  await request.post(`${STUB_URL}/__test/mode`, { data: { mode: 'renewable' } })
  await request.post(`${STUB_URL}/api/auth/refresh`)
  const operations = playerOperations(start)
  await page.route('**/graphql', async (route) => {
    const data = operations[operationName(route.request())]
    return data ? route.fulfill({ json: { data } }) : route.continue()
  })
  await routeMedia(page)
  const modesRead = page.waitForResponse(
    (response) =>
      response.url().endsWith('/graphql') &&
      operationName(response.request()) === 'PlayerSubtitleModes',
  )
  await page.goto('/play/file-1?episode=e1')
  await modesRead
  await expect(page.getByRole('button', { name: /^Subtitles/ })).not.toHaveAttribute(
    'aria-disabled',
  )
}

// The text of every cue of each text track that the element shows.
async function shownCues(page: Page): Promise<string[]> {
  return page.locator('video').evaluate((video: HTMLVideoElement) =>
    Array.from(video.textTracks)
      .filter((track) => track.mode === 'showing')
      .flatMap((track) => Array.from(track.cues ?? [], (cue) => (cue as VTTCue).text)),
  )
}

// The label of each text track that the element shows.
async function showingTracks(page: Page): Promise<string[]> {
  return page.locator('video').evaluate((video: HTMLVideoElement) =>
    Array.from(video.textTracks)
      .filter((track) => track.mode === 'showing')
      .map((track) => track.label),
  )
}

// The player applies the mode as hls.js lists the renditions, before the first frame decodes.
async function firstFrameDecoded(page: Page): Promise<boolean> {
  return page
    .locator('video')
    .evaluate((video: HTMLVideoElement) => video.readyState >= video.HAVE_CURRENT_DATA)
}

async function pick(page: Page, chip: RegExp, row: string) {
  await page.getByRole('button', { name: chip }).click()
  await page.getByRole('menuitemradio', { name: row, exact: true }).click()
}

test('the mode Forced only shows the forced cues in the audio language, and follows an audio switch', async ({
  page,
  request,
}) => {
  await openPlayer(page, request, { mode: 'FORCED' })

  await expect.poll(() => shownCues(page)).toEqual(['Forced English line'])

  await pick(page, /^Audio/, 'Français')

  await expect(page.getByRole('button', { name: 'Audio: Français' })).toBeVisible()
  await expect.poll(() => shownCues(page)).toEqual(['Forced French line'])
})

test('the mode Off shows no subtitle track, after an audio switch too', async ({
  page,
  request,
}) => {
  await openPlayer(page, request, { mode: 'OFF' })
  await expect.poll(() => firstFrameDecoded(page)).toBe(true)
  expect(await showingTracks(page)).toEqual([])

  await pick(page, /^Audio/, 'Français')

  await expect(page.getByRole('button', { name: 'Audio: Français' })).toBeVisible()
  expect(await showingTracks(page)).toEqual([])
})

test('Off in the Subtitles picker hides the full cues and shows the forced cues, and the picker marks Off', async ({
  page,
  request,
}) => {
  await openPlayer(page, request, { mode: 'FORCED' })
  await pick(page, /^Subtitles/, 'English')
  await expect.poll(() => shownCues(page)).toEqual(['Full English line'])

  await pick(page, /^Subtitles/, 'Off')

  await expect.poll(() => shownCues(page)).toEqual(['Forced English line'])
  await page.getByRole('button', { name: 'Subtitles: Off' }).click()
  await expect(page.getByRole('menuitemradio', { checked: true })).toHaveText('Off')
})

test('the rendition that the stream session starts with shows its cues, and the picker marks it', async ({
  page,
  request,
}) => {
  await openPlayer(page, request, {
    mode: 'ALWAYS',
    startingSubtitleRendition: { name: 'English', language: 'en' },
  })

  await expect.poll(() => shownCues(page)).toEqual(['Full English line'])
  await page.getByRole('button', { name: 'Subtitles: English' }).click()
  await expect(page.getByRole('menuitemradio', { checked: true })).toHaveText('English')
})
