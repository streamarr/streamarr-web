import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import type { SubtitleMode } from '../src/graphql/generated/graphql'
import { STUB_URL } from './ports'
import {
  firstFrameDecoded,
  operationName,
  pick,
  playhead,
  pressControl,
  routeMedia,
  shownCues,
  showingTracks,
  subtitleModes,
  TOKEN,
  watchFrom,
  WITH_FULL_FRENCH,
} from './subtitleStream'

// The player turns subtitle renditions on by the title's subtitle mode and the playing audio, and
// each engine shows the cues of the rendition it turned on (ADR 0097).
test.use({ viewport: { width: 1512, height: 850 }, serviceWorkers: 'block' })

const DELIVERY_FAILED =
  "The subtitle track you chose couldn't load, so its subtitles aren't showing."

// The title's subtitle mode, and the full rendition the server starts by it; none by default.
interface PlayerStart {
  mode: SubtitleMode
  startingSubtitleRendition?: { name: string; language: string }
  multivariant?: () => string
}

function playerOperations({
  mode,
  startingSubtitleRendition,
}: PlayerStart): Record<string, unknown> {
  const operations = {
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
          audioSelection: { position: 0, renditionName: 'English', chosenByViewer: false },
          offeredChoices: ['ORIGINAL', 'AUTO', 'HIGH_720P'],
          imageSubtitleTracks: [],
          decisions: [],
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
    PlayerSubtitleModes: subtitleModes(mode),
    SetLanguageOverride: { setLanguageOverride: { item: null, userErrors: [] } },
    ReportStreamSessionTimeline: { reportStreamSessionTimeline: true },
    DestroyPlaybackSession: {
      destroyPlaybackSession: { playbackSessionId: 'playback-1', userErrors: [] },
    },
  }
  return {
    ...operations,
    SwitchPlaybackAudioTrack: {
      switchPlaybackAudioTrack: {
        playbackSession: {
          ...operations.CreatePlaybackSession.createPlaybackSession.playbackSession,
          audioSelection: { position: 1, renditionName: 'Français', chosenByViewer: true },
        },
        userErrors: [],
      },
    },
  }
}

async function openPlayer(page: Page, request: APIRequestContext, start: PlayerStart) {
  await request.post(`${STUB_URL}/__test/mode`, { data: { mode: 'renewable' } })
  await request.post(`${STUB_URL}/api/auth/refresh`)
  const operations = playerOperations(start)
  await page.route('**/graphql*', async (route) => {
    const data = operations[operationName(route.request())]
    return data ? route.fulfill({ json: { data } }) : route.continue()
  })
  await routeMedia(page, start.multivariant)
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

// hls.js seeks over a gap at the start, and so early a seek can freeze the page in WebKit on Linux
// (#304). Chromium reports no gap this short, so only Firefox and WebKit can fail this.
test('the media that every spec here plays starts at zero', async ({ page, request }) => {
  await openPlayer(page, request, { mode: 'OFF' })

  await expect
    .poll(() =>
      page
        .locator('video')
        .evaluate(({ buffered }: HTMLVideoElement) =>
          buffered.length > 0 ? buffered.start(0) : undefined,
        ),
    )
    .toBe(0)
})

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
  await pressControl(page.getByRole('button', { name: 'Subtitles: Off' }))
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
  await pressControl(page.getByRole('button', { name: 'Subtitles: English' }))
  await expect(page.getByRole('menuitemradio', { checked: true })).toHaveText('English')
})

// Each switch of a text track's mode away from `disabled` and back, as `label: mode`, in order.
async function recordTextTrackModes(page: Page) {
  await page.addInitScript(() => {
    const switches: string[] = []
    const modes = new WeakMap<TextTrack, TextTrackMode>()
    Reflect.set(window, 'textTrackModes', switches)
    const record = (tracks: TextTrackList) => {
      for (const track of Array.from(tracks)) {
        if ((modes.get(track) ?? 'disabled') === track.mode) continue
        modes.set(track, track.mode)
        switches.push(`${track.label}: ${track.mode}`)
      }
    }
    const observe = (video: HTMLVideoElement) => {
      for (const type of ['addtrack', 'change']) {
        video.textTracks.addEventListener(type, () => record(video.textTracks))
      }
    }
    const videosIn = (node: Node) => {
      if (node instanceof HTMLVideoElement) return [node]
      return node instanceof Element ? Array.from(node.querySelectorAll('video')) : []
    }
    new MutationObserver((changes) => {
      const added = changes.flatMap(({ addedNodes }) => Array.from(addedNodes))
      added.flatMap(videosIn).forEach(observe)
    }).observe(document, { childList: true, subtree: true })
  })
}

function textTrackModes(page: Page): Promise<unknown> {
  return page.evaluate((): unknown => Reflect.get(window, 'textTrackModes'))
}

test('the rendition that the stream session starts with stays on and shows the first segment', async ({
  page,
  request,
}) => {
  await recordTextTrackModes(page)
  await openPlayer(page, request, {
    mode: 'ALWAYS',
    startingSubtitleRendition: { name: 'English', language: 'en' },
  })

  await expect.poll(() => shownCues(page)).toEqual(['Full English line'])
  expect(await textTrackModes(page)).toEqual(['English: showing'])
})

function watchForRestarts(page: Page) {
  const restarts: string[] = []
  const sessionChanges = new Set([
    'CreatePlaybackSession',
    'DestroyPlaybackSession',
    'SwitchPlaybackSubtitleTrack',
    'SwitchPlaybackAudioTrack',
    'ReportPlaybackFormatFailure',
  ])
  page.on('request', (call) => {
    const path = new URL(call.url()).pathname
    if (path.endsWith('/multivariant.m3u8')) restarts.push('multivariant playlist')
    if (path !== '/graphql') return
    const name = operationName(call)
    if (sessionChanges.has(name)) restarts.push(name)
  })
  return restarts
}

async function watchPlayingVideo(page: Page) {
  const player = page.getByRole('region', { name: 'Player' })
  const playback = await player.evaluateHandle((region) => {
    const events: string[] = []
    let playing: HTMLVideoElement | undefined
    function observe({ target }: Event) {
      if (!(target instanceof HTMLVideoElement) || target.paused) return
      region.removeEventListener('timeupdate', observe, true)
      playing = target
      for (const type of ['pause', 'emptied', 'loadstart']) {
        target.addEventListener(type, () => events.push(type))
      }
      const removals = new MutationObserver((changes) => {
        if (changes.some(({ removedNodes }) => Array.from(removedNodes).includes(target))) {
          events.push('video removed')
        }
      })
      removals.observe(region, { childList: true, subtree: true })
    }
    region.addEventListener('timeupdate', observe, true)
    return () => ({
      position: playing?.currentTime ?? 0,
      sameVideo: playing?.isConnected && region.contains(playing),
      events,
    })
  })
  await expect.poll(() => playback.evaluate((read) => read().position)).toBeGreaterThan(1)
  return playback
}

test('changing the full WebVTT subtitle language keeps the same stream session without restarting the video', async ({
  page,
  request,
}) => {
  await openPlayer(page, request, {
    mode: 'ALWAYS',
    startingSubtitleRendition: { name: 'English', language: 'en' },
    multivariant: () => WITH_FULL_FRENCH,
  })
  await expect.poll(() => shownCues(page)).toEqual(['Full English line'])
  const mute = page.getByRole('button', { name: 'Mute', exact: true })
  if (await mute.isVisible()) await pressControl(mute)
  const play = page.getByRole('button', { name: 'Play', exact: true })
  if (await play.isVisible()) await play.click()
  const playback = await watchPlayingVideo(page)
  const before = await playhead(page)
  const restarts = watchForRestarts(page)

  await pick(page, /^Subtitles/, 'French')

  await expect.poll(() => shownCues(page)).toEqual(['Full French line'])
  const after = await playhead(page)
  expect(after).toBeGreaterThanOrEqual(before)
  await expect.poll(() => playhead(page)).toBeGreaterThan(after)
  expect(await playback.evaluate((read) => read())).toMatchObject({ sameVideo: true, events: [] })
  expect(restarts).toEqual([])
})

// With a forced rendition in the audio language, Off turns that one on, so hls.js never stops loading.
const WITHOUT_FORCED = WITH_FULL_FRENCH.split('\n')
  .filter((line) => !line.includes('FORCED=YES'))
  .join('\n')

test('the subtitles that the viewer picks after Off keep loading while the video plays', async ({
  page,
  request,
}) => {
  await openPlayer(page, request, {
    mode: 'ALWAYS',
    startingSubtitleRendition: { name: 'English', language: 'en' },
    multivariant: () => WITHOUT_FORCED,
  })
  // One second before the playhead enters the second of the six-second segments.
  await watchFrom(page, 5)
  await expect.poll(() => shownCues(page)).toEqual(['Full English line'])
  const frenchSegment = (index: number) =>
    page.waitForResponse((answer) => answer.url().includes(`/subtitles/3/segment${index}.vtt`))
  // At 2 Mb/s, hls.js loads 246 seconds of subtitles ahead: from here, up to the end of segment 41.
  const lastOneAhead = frenchSegment(41)
  await pick(page, /^Subtitles/, 'Off')
  await expect.poll(() => showingTracks(page)).toEqual([])
  await pick(page, /^Subtitles/, 'French')
  await expect.poll(() => shownCues(page)).toEqual(['Full French line'])
  await lastOneAhead

  const nextOne = frenchSegment(42)
  await pressControl(page.getByRole('button', { name: 'Play', exact: true }))

  expect((await nextOne).ok()).toBe(true)
})

// Answers the full English rendition's requests at `path` with `refusal` until `served` is called,
// then as the stream does; `refusals` counts the refused requests.
async function refuseTheEnglishRendition(
  page: Page,
  { path, refusal }: { path: RegExp; refusal: { status: number; body?: string } },
) {
  let refused = true
  let refusals = 0
  await page.route(path, (route) => {
    if (!refused) return route.fallback()
    refusals += 1
    return route.fulfill(refusal)
  })
  return {
    refusals: () => refusals,
    served: () => {
      refused = false
    },
  }
}

const ENGLISH_PLAYLIST = /\/api\/stream\/e2e\/subtitles\/0\/stream\.m3u8/
const ENGLISH_FIRST_SEGMENT = /\/api\/stream\/e2e\/subtitles\/0\/segment0\.vtt/

// hls.js retries a missing playlist twice and a segment that answers HTTP 503 six times, gives up
// on a missing segment at once, and loads no segment after one it cannot read.
for (const { file, path, refusal, requests } of [
  { file: 'playlist is missing', path: ENGLISH_PLAYLIST, refusal: { status: 404 }, requests: 3 },
  {
    file: 'first segment is missing',
    path: ENGLISH_FIRST_SEGMENT,
    refusal: { status: 404 },
    requests: 1,
  },
  {
    file: 'first segment answers an empty HTTP 503',
    path: ENGLISH_FIRST_SEGMENT,
    refusal: { status: 503, body: '' },
    requests: 7,
  },
  {
    file: 'first segment is empty',
    path: ENGLISH_FIRST_SEGMENT,
    refusal: { status: 200, body: '' },
    requests: 1,
  },
]) {
  test(`the Subtitles caution shows while playback goes on when the rendition's ${file}, and picking it again shows its cues`, async ({
    page,
    request,
  }) => {
    await openPlayer(page, request, { mode: 'OFF' })
    const rendition = await refuseTheEnglishRendition(page, { path, refusal })

    await pick(page, /^Subtitles/, 'English')

    const chip = page.getByRole('button', { name: 'Subtitles: English' })
    await expect(chip.getByTestId('caution-badge')).toBeVisible()
    await expect(chip).toHaveAccessibleDescription(DELIVERY_FAILED)
    expect(await shownCues(page)).toEqual([])
    expect(rendition.refusals()).toBe(requests)
    await page.waitForTimeout(1_500) // NOSONAR: proving hls.js stops asking needs a bounded settle
    expect(rendition.refusals()).toBe(requests)
    await expect(page.getByRole('alert')).toHaveCount(0)

    rendition.served()
    await pick(page, /^Subtitles/, 'English')

    await expect.poll(() => shownCues(page)).toEqual(['Full English line'])
    await expect(chip.getByTestId('caution-badge')).toHaveCount(0)
    await expect(page.getByRole('alert')).toHaveCount(0)
  })
}
