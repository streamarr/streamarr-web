import { expect, type Page, type Route, test } from '@playwright/test'
import { basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { routeGraphqlSocket } from './graphqlSocket'
import { STUB_URL } from './ports'
import {
  firstFrameDecoded,
  operationName,
  playbackSession,
  playhead,
  watchFrom,
} from './subtitleStream'

test.use({ serviceWorkers: 'block' })
// A test waits out the retry period on the page's clock, one second at a time.
test.describe.configure({ timeout: 120_000 })

const FIRST = { playbackSessionId: 'playback-1', streamSessionId: 'sess-1' }
const REPLACEMENT = { playbackSessionId: 'playback-2', streamSessionId: 'sess-2' }
const RETRY_PERIOD_MS = 60_000
const STARTUP_DEADLINE_MS = 30_000
const FIRST_SEGMENT_SECONDS = 6

// Separate video and audio renditions, as the server cuts a stream whose audio it transcodes.
const MULTIVARIANT = [
  '#EXTM3U',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="English",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,URI="audio.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=200000,RESOLUTION=320x180,CODECS="avc1.64001f,mp4a.40.2",AUDIO="audio"',
  'video.m3u8',
  '',
].join('\n')

type Outage = 'refused connections' | 'empty HTTP 503 answers' | 'HTTP 404'

// Once its server instance restarts, the first playback session's stream fails and no status read
// finds it. The first stream request after `answersAgainAt` starts both sessions again.
interface RestartingServer {
  /** When the player asked for each playback session by the page's clock, and where it starts. */
  created: { at: number; startPositionSeconds: number | null }[]
  statusReads: { at: number; found: boolean }[]
  restart: () => void
  restarted: Promise<void>
  failedAt?: number
  answersAgainAt: number
  answeredAt?: number
}

function restartingServer(): RestartingServer {
  let restart = () => {}
  const restarted = new Promise<void>((resolve) => (restart = resolve))
  return { created: [], statusReads: [], restart, restarted, answersAgainAt: Infinity }
}

function pageTime(page: Page): Promise<number> {
  return page.evaluate(() => Date.now())
}

function playbackOf({ playbackSessionId, streamSessionId }: typeof FIRST) {
  const streamUrl = `/api/stream/${streamSessionId}/multivariant.m3u8`
  return { ...playbackSession({ id: streamSessionId, streamUrl }), id: playbackSessionId }
}

// The first create starts the playback session that restarts; a later one starts the replacement.
async function serveTheServer(page: Page, server: RestartingServer) {
  await page.route('**/graphql', async (route) => {
    const name = operationName(route.request())
    if (name === 'CreatePlaybackSession') {
      const { variables } = route.request().postDataJSON() as {
        variables: { input: { startPositionSeconds?: number | null } }
      }
      const startPositionSeconds = variables.input.startPositionSeconds ?? null
      server.created.push({ at: await pageTime(page), startPositionSeconds })
      const created = server.created.length === 1 ? FIRST : REPLACEMENT
      const payload = { playbackSession: playbackOf(created), userErrors: [] }
      return route.fulfill({ json: { data: { createPlaybackSession: payload } } })
    }
    if (name === 'PlaybackSession') {
      const { variables } = route.request().postDataJSON() as { variables: { id: string } }
      const found = await playbackSessionFound(page, server, variables.id)
      server.statusReads.push({ at: await pageTime(page), found: found !== null })
      return route.fulfill({ json: { data: { playbackSession: found } } })
    }
    if (name === 'ReportStreamSessionTimeline') {
      return route.fulfill({ json: { data: { reportStreamSessionTimeline: true } } })
    }
    return route.continue()
  })
}

async function playbackSessionFound(page: Page, server: RestartingServer, id: string) {
  if (id === REPLACEMENT.playbackSessionId) return playbackOf(REPLACEMENT)
  const restarting = server.failedAt !== undefined && server.answeredAt === undefined
  if (restarting && (await pageTime(page)) < server.answersAgainAt) return null
  return playbackOf(FIRST)
}

async function serveStreams(page: Page) {
  await page.route(/\/api\/stream\/sess-\d\/multivariant\.m3u8/, (route) =>
    route.fulfill({ contentType: 'application/vnd.apple.mpegurl', body: MULTIVARIANT }),
  )
  await page.route(
    /\/api\/stream\/sess-\d\/(video|audio)(\.m3u8|-init\.mp4|-segment\d\.m4s)/,
    serve,
  )
}

function serve(route: Route) {
  const name = basename(new URL(route.request().url()).pathname)
  const path = fileURLToPath(new URL(`fixtures/two-segments/${name}`, import.meta.url))
  const contentType = name.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp4'
  return route.fulfill({ contentType, path })
}

// The first failed request also drops the GraphQL socket, as a restarting server instance does.
async function failWhileTheServerRestarts(
  page: Page,
  server: RestartingServer,
  { failing, outage, closeSockets }: Failing,
) {
  await page.route(failing, async (route) => {
    await server.restarted
    const now = await pageTime(page)
    if (now >= server.answersAgainAt) {
      server.answeredAt ??= now
      return route.fallback()
    }
    if (server.failedAt === undefined) {
      server.failedAt = now
      await closeSockets()
    }
    if (outage === 'refused connections') return route.abort('connectionrefused')
    return route.fulfill({ status: outage === 'HTTP 404' ? 404 : 503, body: '' })
  })
}

interface Failing {
  failing: RegExp
  outage: Outage
  closeSockets: () => Promise<void>
}

async function firstFailure(server: RestartingServer): Promise<number> {
  await expect.poll(() => server.failedAt).toBeDefined()
  return server.failedAt ?? Number.NaN
}

// Runs the page's clock on a second at a time, so that each request settles before the next.
async function runTheClockUntil(page: Page, done: () => boolean) {
  await expect
    .poll(
      async () => {
        if (!done()) await page.clock.runFor(1_000)
        return done()
      },
      { intervals: [100], timeout: 100_000 },
    )
    .toBe(true)
}

async function openThePlayer(
  page: Page,
  server: RestartingServer,
  failing: Omit<Failing, 'closeSockets'>,
) {
  await page.clock.install({ time: 0 })
  const socket = await routeGraphqlSocket(page)
  await serveTheServer(page, server)
  await serveStreams(page)
  const closeSockets = () => socket.closeAll(1001, 'Going away')
  await failWhileTheServerRestarts(page, server, { ...failing, closeSockets })
  await page.goto('/play/file-1')
}

async function playAcrossTheFirstSegment(page: Page) {
  await page.locator('video').evaluate((video: HTMLVideoElement) => video.play())
  await expect.poll(() => playhead(page)).toBeGreaterThan(FIRST_SEGMENT_SECONDS + 1)
}

const SECOND_SEGMENTS = /\/api\/stream\/sess-1\/(video|audio)-segment1\.m4s/

test.beforeEach(async ({ request }) => {
  await request.post(`${STUB_URL}/__test/mode`, { data: { mode: 'renewable' } })
  await request.post(`${STUB_URL}/api/auth/refresh`)
})

for (const outage of ['refused connections', 'empty HTTP 503 answers'] as const) {
  test(`the player keeps its playback session when video and audio answer again after 45 s of ${outage}`, async ({
    page,
  }) => {
    const server = restartingServer()
    await openThePlayer(page, server, { failing: SECOND_SEGMENTS, outage })
    await expect.poll(() => firstFrameDecoded(page)).toBe(true)
    await watchFrom(page, 2)
    server.restart()
    server.answersAgainAt = (await firstFailure(server)) + 45_000

    await runTheClockUntil(page, () => server.answeredAt !== undefined)

    await playAcrossTheFirstSegment(page)
    expect(server.created).toHaveLength(1)
    const answeredAt = server.answeredAt ?? Number.NaN
    expect(server.statusReads.filter(({ at }) => at >= answeredAt)).toContainEqual({
      at: expect.any(Number),
      found: true,
    })
    await expect(page.getByRole('alert')).toBeHidden()
  })

  test(`the player starts a new playback session where the viewer was once video and audio get ${outage} for longer than the retry period`, async ({
    page,
  }) => {
    const server = restartingServer()
    await openThePlayer(page, server, { failing: SECOND_SEGMENTS, outage })
    await expect.poll(() => firstFrameDecoded(page)).toBe(true)
    await watchFrom(page, 2)
    server.restart()
    const failedAt = await firstFailure(server)

    await runTheClockUntil(page, () => server.created.length === 2)

    const [, replacement] = server.created
    expect(replacement.startPositionSeconds).toBe(2)
    expect(replacement.at - failedAt).toBeGreaterThanOrEqual(RETRY_PERIOD_MS)
    expect(replacement.at - failedAt).toBeLessThan(RETRY_PERIOD_MS + 10_000)
    await expectTheReplacementToPlayOnFromTheViewersPosition(page, server)
  })
}

test('the player starts a new playback session where the viewer was when the stream answers HTTP 404', async ({
  page,
}) => {
  const server = restartingServer()
  await openThePlayer(page, server, { failing: SECOND_SEGMENTS, outage: 'HTTP 404' })
  await expect.poll(() => firstFrameDecoded(page)).toBe(true)
  await watchFrom(page, 2)
  server.restart()

  await expect
    .poll(() => server.created.map(({ startPositionSeconds }) => startPositionSeconds))
    .toEqual([null, 2])
  await expectTheReplacementToPlayOnFromTheViewersPosition(page, server)
})

async function expectTheReplacementToPlayOnFromTheViewersPosition(
  page: Page,
  server: RestartingServer,
) {
  await expect.poll(() => firstFrameDecoded(page)).toBe(true)
  expect(await playhead(page)).toBe(2)
  await playAcrossTheFirstSegment(page)
  expect(server.created).toHaveLength(2)
  await expect(page.getByRole('alert')).toBeHidden()
}

for (const { failed, failing, outage } of [
  {
    failed: 'multivariant playlist',
    failing: /\/api\/stream\/sess-1\/multivariant\.m3u8/,
    outage: 'empty HTTP 503 answers',
  },
  {
    failed: 'first video segment',
    failing: /\/api\/stream\/sess-1\/video-segment0\.m4s/,
    outage: 'refused connections',
  },
] as const) {
  test(`the player shows the first frame when the ${failed} answers again after the startup deadline`, async ({
    page,
  }) => {
    const server = restartingServer()
    server.restart()
    await openThePlayer(page, server, { failing, outage })
    server.answersAgainAt = (await firstFailure(server)) + STARTUP_DEADLINE_MS + 15_000

    await runTheClockUntil(page, () => server.answeredAt !== undefined)

    await expect.poll(() => firstFrameDecoded(page)).toBe(true)
    expect(server.created).toHaveLength(1)
    await expect(page.getByRole('alert')).toBeHidden()
  })
}

test('the player shows the first frame when the multivariant playlist answers again 49 s after the viewer pressed Play', async ({
  page,
}) => {
  const server = restartingServer()
  server.restart()
  await openThePlayer(page, server, {
    failing: /\/api\/stream\/sess-1\/multivariant\.m3u8/,
    outage: 'empty HTTP 503 answers',
  })
  server.answersAgainAt = (await firstFailure(server)) + 49_000
  await page.getByRole('button', { name: 'Play' }).click()

  await runTheClockUntil(page, () => server.answeredAt !== undefined)

  await expect.poll(() => firstFrameDecoded(page)).toBe(true)
  await expect.poll(() => playhead(page)).toBeGreaterThan(1)
  expect(server.created).toHaveLength(1)
  await expect(page.getByRole('alert')).toBeHidden()
})
