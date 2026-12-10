import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import type { SubtitleMode } from '../src/graphql/generated/graphql'
import { STUB_URL } from './ports'
import { operationName, pick, routeMedia, shownCues, subtitleModes, TOKEN } from './subtitleStream'

// The player turns subtitle renditions on by the title's subtitle mode and the playing audio, and
// each engine shows the cues of the rendition it turned on (ADR 0097).
test.use({ viewport: { width: 1512, height: 850 }, serviceWorkers: 'block' })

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
          imageSubtitleTracks: [],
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
