import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import { routeGraphqlSocket } from './graphqlSocket'
import { STUB_URL } from './ports'
import {
  firstFrameDecoded,
  MULTIVARIANT,
  operationName,
  playbackSession,
  playhead,
  routeMedia,
} from './subtitleStream'

// Where a stream session starts when that is not its beginning: a replacement plays on from where the
// viewer was, and a start past a short copy's real end ends there. These specs record what hls.js asks
// each stream session for.

test.use({ serviceWorkers: 'block' })

const SEGMENT_SECONDS = 6
// Inside a segment, away from its edges.
const RESUME_SECONDS = 1234
const SEGMENT_HOLDING_THE_RESUME_POINT = Math.floor(RESUME_SECONDS / SEGMENT_SECONDS)
// Where a copy that ran short of its playlist's advertised end really ends.
const REAL_END_SECONDS = 1200
// Far short of the 30 s within which playback has to start.
const ENDED_WITHIN_MS = 10_000

type StreamName = 'first' | 'replacement'

interface TimelineReport {
  sessionId: string
  positionSeconds: number
  state: string
}

interface Creation {
  input: { startPositionSeconds?: number }
}

function streaming(stream: StreamName, { mediaEndSeconds = null as number | null } = {}) {
  return playbackSession({
    id: stream,
    streamUrl: `/api/stream/e2e/multivariant.m3u8?${stream}`,
    mediaEndSeconds,
  })
}

// Signs the viewer in and serves playback sessions that play the first stream session. Only the first
// segment of a stream session arrives, and none of a replacement that the stub holds. Every other
// request stays open, as one past a short copy's real end does.
async function serveThePlaybackSession(
  page: Page,
  request: APIRequestContext,
  { holdsTheReplacement = false }: { holdsTheReplacement?: boolean } = {},
) {
  await request.post(`${STUB_URL}/__test/mode`, { data: { mode: 'renewable' } })
  await request.post(`${STUB_URL}/api/auth/refresh`)
  const socket = await routeGraphqlSocket(page)
  const segments: Record<StreamName, number[]> = { first: [], replacement: [] }
  const reports: TimelineReport[] = []
  const starts: (number | undefined)[] = []
  let current = streaming('first')
  await page.route('**/graphql*', (route) => {
    const answers: Record<string, () => unknown> = {
      CreatePlaybackSession: () => {
        const { variables } = route.request().postDataJSON() as { variables: Creation }
        starts.push(variables.input.startPositionSeconds)
        return { createPlaybackSession: { playbackSession: current, userErrors: [] } }
      },
      PlaybackSession: () => ({ playbackSession: current }),
      ReportStreamSessionTimeline: () => {
        const { variables } = route.request().postDataJSON() as { variables: TimelineReport }
        reports.push(variables)
        return { reportStreamSessionTimeline: true }
      },
    }
    const answer = answers[operationName(route.request())]
    return answer ? route.fulfill({ json: { data: answer() } }) : route.continue()
  })
  // The player lets go of one stream session before it attaches the next, so a segment request
  // belongs to the stream session whose multivariant playlist came last.
  let attached: StreamName = 'first'
  await routeMedia(page, (url) => {
    attached = url.searchParams.has('replacement') ? 'replacement' : 'first'
    // The server marks the start position that the playback session asked for, if any.
    const asked = starts.at(-1)
    if (attached === 'replacement' || asked === undefined) return MULTIVARIANT
    const start = `#EXT-X-START:TIME-OFFSET=${asked},PRECISE=YES`
    return MULTIVARIANT.replace('#EXTM3U', `#EXTM3U\n${start}`)
  })
  await page.route('**/api/stream/e2e/segment0.m4s*', (route) =>
    holdsTheReplacement && attached === 'replacement'
      ? new Promise<void>(() => undefined)
      : route.fallback(),
  )
  page.on('request', (call) => {
    const segment = /\/segment(\d+)\.m4s/.exec(call.url())
    if (segment) segments[attached].push(Number(segment[1]))
  })
  return {
    segments,
    /** Where each playback session was asked to start; undefined asks for the beginning. */
    starts,
    stopped: () => reports.filter(({ state }) => state === 'STOPPED'),
    /** Names `playback` in every later status read, and publishes it. */
    publish: (playback: typeof current) => {
      current = playback
      socket.publish('PlaybackSessionChanged', { data: { playbackSessionChanged: playback } })
    },
  }
}

// As the browser's own controls pause and seek, without the player. Paused, the playhead stays
// where the viewer put it.
async function seekWhilePaused(page: Page, seconds: number) {
  await expect.poll(() => firstFrameDecoded(page)).toBe(true)
  await page.locator('video').evaluate((video: HTMLVideoElement, to) => {
    video.pause()
    video.currentTime = to
  }, seconds)
}

// The server writes no EXT-X-START for a replacement once playback has moved from its start position,
// so only the player can name the position.
test('a replacement stream session is first asked for the segment that holds the resume point', async ({
  page,
  request,
}) => {
  const { segments, publish } = await serveThePlaybackSession(page, request)
  await page.goto('/play/file-1')
  await seekWhilePaused(page, RESUME_SECONDS)

  publish(streaming('replacement'))

  await expect.poll(() => segments.replacement.length).toBeGreaterThan(0)
  expect(segments.replacement[0]).toBe(SEGMENT_HOLDING_THE_RESUME_POINT)
})

test('a replacement attached past a real end ends playback there once the server publishes it', async ({
  page,
  request,
}) => {
  const { segments, stopped, publish } = await serveThePlaybackSession(page, request, {
    holdsTheReplacement: true,
  })
  await page.goto('/play/file-1')
  await seekWhilePaused(page, RESUME_SECONDS)
  publish(streaming('replacement'))
  await expect.poll(() => segments.replacement.length).toBeGreaterThan(0)

  // The server learns where the copy ends only once a job attempt has run past that end.
  publish(streaming('replacement', { mediaEndSeconds: REAL_END_SECONDS }))

  await expect
    .poll(stopped, { timeout: ENDED_WITHIN_MS })
    .toEqual([{ sessionId: 'replacement', positionSeconds: REAL_END_SECONDS, state: 'STOPPED' }])
  await expect(page.getByRole('alert')).toHaveCount(0)
})

test('a first load past a real end ends playback there once the server publishes it, and Play starts from the top', async ({
  page,
  request,
}) => {
  const { segments, starts, stopped, publish } = await serveThePlaybackSession(page, request)
  await page.goto(`/play/file-1?position=${RESUME_SECONDS}`)
  await expect.poll(() => segments.first.length).toBeGreaterThan(0)

  publish(streaming('first', { mediaEndSeconds: REAL_END_SECONDS }))

  await expect
    .poll(stopped, { timeout: ENDED_WITHIN_MS })
    .toEqual([{ sessionId: 'first', positionSeconds: REAL_END_SECONDS, state: 'STOPPED' }])
  await expect(page.getByRole('alert')).toHaveCount(0)

  await page.getByRole('button', { name: 'Play' }).click()

  await expect.poll(() => starts).toEqual([RESUME_SECONDS, undefined])
})

// The element plays from the viewer's Play on, before the new stream attaches, and Chromium reports
// that play only once.
test('playback that the viewer starts again after such an end plays on through a replacement', async ({
  page,
  request,
}) => {
  const { segments, starts, publish } = await serveThePlaybackSession(page, request)
  await page.goto(`/play/file-1?position=${RESUME_SECONDS}`)
  await expect.poll(() => segments.first.length).toBeGreaterThan(0)
  publish(streaming('first', { mediaEndSeconds: REAL_END_SECONDS }))
  await page.getByRole('button', { name: 'Play' }).click()
  await expect.poll(() => starts).toEqual([RESUME_SECONDS, undefined])
  await expect.poll(() => playhead(page)).toBeGreaterThan(0.3)
  const before = await playhead(page)

  publish(streaming('replacement'))

  await expect.poll(() => segments.replacement.length).toBeGreaterThan(0)
  await expect.poll(() => playhead(page)).toBeGreaterThan(before + 0.5)
})
