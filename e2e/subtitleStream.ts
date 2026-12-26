import { expect, type Locator, type Page, type Request } from '@playwright/test'
import { fileURLToPath } from 'node:url'
import type { SubtitleMode } from '../src/graphql/generated/graphql'

export const TOKEN = 'playback-token'

// Both audio renditions are muxed into the one variant.
const RENDITIONS = [
  '#EXTM3U',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="English",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Français",LANGUAGE="fr",DEFAULT=NO,AUTOSELECT=YES',
  `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",AUTOSELECT=NO,URI="subtitles/0/stream.m3u8?t=${TOKEN}"`,
  `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English Forced",LANGUAGE="en",FORCED=YES,AUTOSELECT=YES,URI="subtitles/1/stream.m3u8?t=${TOKEN}"`,
  `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="French Forced",LANGUAGE="fr",FORCED=YES,AUTOSELECT=YES,URI="subtitles/2/stream.m3u8?t=${TOKEN}"`,
]
const VARIANT = [
  '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2",AUDIO="audio",SUBTITLES="subs"',
  `stream.m3u8?t=${TOKEN}`,
  '',
]

export const MULTIVARIANT = [...RENDITIONS, ...VARIANT].join('\n')
export const WITH_FULL_FRENCH = [
  ...RENDITIONS,
  `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="French",LANGUAGE="fr",AUTOSELECT=NO,URI="subtitles/3/stream.m3u8?t=${TOKEN}"`,
  ...VARIANT,
].join('\n')

const CUES = ['Full English line', 'Forced English line', 'Forced French line', 'Full French line']

export const PLAYBACK_ID = 'playback-1'

export function playbackSession(
  streamSession: Record<string, unknown>,
  imageSubtitleTracks: Record<string, unknown>[] = [],
) {
  return {
    __typename: 'PlaybackSession',
    id: PLAYBACK_ID,
    formatAttemptCount: 1,
    maximumFormatAttempts: 4,
    requestedChoice: 'AUTO',
    playbackChoice: 'AUTO',
    formatChange: null,
    formatChangeCause: null,
    trackSwitchFailure: null,
    audioSelection: { position: 0, renditionName: 'English', chosenByViewer: false },
    offeredChoices: ['ORIGINAL', 'AUTO', 'HIGH_720P'],
    imageSubtitleTracks,
    decisions: [],
    currentFormatAttempt: {
      __typename: 'ReadyPlaybackFormatAttempt',
      streamSession: {
        __typename: 'HlsStreamSession',
        transcodeMode: 'REMUX',
        videoRange: 'SDR',
        mediaEndSeconds: null,
        startingSubtitleRendition: null,
        replacementAudioTracks: [],
        burnedInSubtitleTrackPosition: null,
        subtitleTracks: [],
        fonts: [],
        ...streamSession,
      },
    },
  }
}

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

export function operationName(call: Request): string {
  const body = call.postDataJSON() as { operationName?: string } | null
  return body?.operationName ?? ''
}

export function subtitleModes(mode: SubtitleMode) {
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

// Ten seconds of black 720p H.264 and silent stereo AAC: the first video segment, from which
// hls.js takes the timestamps that place every cue. Every later video segment never arrives.
// `multivariant` writes the multivariant playlist of each stream URL.
export async function routeMedia(
  page: Page,
  multivariant: (url: URL) => string = () => MULTIVARIANT,
): Promise<void> {
  await page.route('**/api/stream/**/multivariant.m3u8*', (route) =>
    route.fulfill({
      contentType: 'application/vnd.apple.mpegurl',
      body: multivariant(new URL(route.request().url())),
    }),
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

// The text of every cue of each text track that the element shows.
export async function shownCues(page: Page): Promise<string[]> {
  return page.locator('video').evaluate((video: HTMLVideoElement) =>
    Array.from(video.textTracks)
      .filter((track) => track.mode === 'showing')
      .flatMap((track) => Array.from(track.cues ?? [], (cue) => (cue as VTTCue).text)),
  )
}

// During playback the player fades its controls after three seconds without pointer or key input.
// A faded control takes no pointer events, and Playwright tests the click point before it moves
// the mouse, so a forced hover moves the pointer first and shows the controls, as a viewer's does.
export async function pressControl(control: Locator) {
  await control.hover({ force: true })
  await control.click()
}

export async function pick(page: Page, chip: RegExp, row: string) {
  await pressControl(page.getByRole('button', { name: chip }))
  await page.getByRole('menuitemradio', { name: row, exact: true }).click()
}

// The label of each text track that the element shows.
export async function showingTracks(page: Page): Promise<string[]> {
  return page.locator('video').evaluate((video: HTMLVideoElement) =>
    Array.from(video.textTracks)
      .filter((track) => track.mode === 'showing')
      .map((track) => track.label),
  )
}

// The player applies the mode as hls.js lists the renditions, before the first frame decodes.
export async function firstFrameDecoded(page: Page): Promise<boolean> {
  return page
    .locator('video')
    .evaluate((video: HTMLVideoElement) => video.readyState >= video.HAVE_CURRENT_DATA)
}

export function playhead(page: Page): Promise<number> {
  return page.locator('video').evaluate((video: HTMLVideoElement) => video.currentTime)
}

// Paused, so that the viewer watches at `seconds` once the seek lands within the media that came:
// every later segment never arrives.
export async function watchFrom(page: Page, seconds: number) {
  const video = page.locator('video')
  // The player asks to play once the metadata loads, which would undo an earlier pause.
  await expect.poll(() => firstFrameDecoded(page)).toBe(true)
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
  await expect
    .poll(() =>
      video.evaluate(({ currentTime, paused }: HTMLVideoElement) => ({ currentTime, paused })),
    )
    .toEqual({ currentTime: seconds, paused: true })
}
