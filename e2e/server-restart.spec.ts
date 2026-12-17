import { expect, type Page, type Route, test } from '@playwright/test'
import { routeGraphqlSocket } from './graphqlSocket'
import { STUB_URL } from './ports'
import {
  firstFrameDecoded,
  operationName,
  playbackSession,
  playhead,
  routeMedia,
  watchFrom,
} from './subtitleStream'

test.use({ serviceWorkers: 'block' })

const STREAM = { id: 'one', streamUrl: '/api/stream/e2e/multivariant.m3u8' }
const SECOND_SEGMENT = /\/api\/stream\/e2e\/segment1\.m4s/

interface StartedPlayback {
  /** Where each playback session the player asked for starts; null for the beginning. */
  startPositions: (number | null)[]
  /** How many stream requests had failed when each playback session started. */
  failuresBefore: number[]
}

// Once a stream request fails, the server has restarted and finds no playback session until a
// stream request starts it again. It starts every playback session the player asks for.
async function serveARestartingServer(
  page: Page,
  failedStreamRequests: () => number,
): Promise<StartedPlayback> {
  const started: StartedPlayback = { startPositions: [], failuresBefore: [] }
  await page.route('**/graphql', async (route) => {
    const name = operationName(route.request())
    if (name === 'CreatePlaybackSession') {
      const { variables } = route.request().postDataJSON() as {
        variables: { input: { startPositionSeconds?: number | null } }
      }
      started.startPositions.push(variables.input.startPositionSeconds ?? null)
      started.failuresBefore.push(failedStreamRequests())
      const created = { playbackSession: playbackSession(STREAM), userErrors: [] }
      return route.fulfill({ json: { data: { createPlaybackSession: created } } })
    }
    if (name === 'PlaybackSession') {
      const found = failedStreamRequests() === 0 ? playbackSession(STREAM) : null
      return route.fulfill({ json: { data: { playbackSession: found } } })
    }
    if (name === 'ReportStreamSessionTimeline') {
      return route.fulfill({ json: { data: { reportStreamSessionTimeline: true } } })
    }
    return route.continue()
  })
  return started
}

// Runs the page's clock on a second at a time, so that each request settles before the next.
async function runTheClockUntil(page: Page, done: () => boolean) {
  await expect
    .poll(
      async () => {
        if (!done()) await page.clock.runFor(1_000)
        return done()
      },
      { intervals: [100], timeout: 60_000 },
    )
    .toBe(true)
}

test.beforeEach(async ({ request }) => {
  await request.post(`${STUB_URL}/__test/mode`, { data: { mode: 'renewable' } })
  await request.post(`${STUB_URL}/api/auth/refresh`)
})

test('the player retries a segment the restarting server refuses, then starts again where the viewer was', async ({
  page,
}) => {
  await page.clock.install()
  await routeGraphqlSocket(page)
  let refusals = 0
  const started = await serveARestartingServer(page, () => refusals)
  await routeMedia(page)
  await page.route(SECOND_SEGMENT, (route) => {
    refusals += 1
    return route.abort('connectionrefused')
  })
  await page.goto('/play/file-1')
  await expect.poll(() => firstFrameDecoded(page)).toBe(true)
  await watchFrom(page, 2)

  await runTheClockUntil(page, () => started.startPositions.length === 2)

  expect(started).toEqual({ startPositions: [null, 2], failuresBefore: [0, 11] })
  await expect.poll(() => firstFrameDecoded(page)).toBe(true)
  expect(await playhead(page)).toBe(2)
  await expect(page.getByRole('alert')).toBeHidden()
})

test('the player starts a new playback session where the viewer was when the server cannot start the stream session again', async ({
  page,
}) => {
  await routeGraphqlSocket(page)
  let notFound = 0
  const started = await serveARestartingServer(page, () => notFound)
  await routeMedia(page)
  const held: Route[] = []
  await page.route(SECOND_SEGMENT, (route) => {
    held.push(route)
  })
  await page.goto('/play/file-1')
  await expect.poll(() => firstFrameDecoded(page)).toBe(true)
  await watchFrom(page, 2)
  await expect.poll(() => held.length).toBeGreaterThan(0)

  notFound += 1
  await held.at(-1)?.fulfill({ status: 404 })

  await expect.poll(() => started).toEqual({ startPositions: [null, 2], failuresBefore: [0, 1] })
  await expect.poll(() => firstFrameDecoded(page)).toBe(true)
  expect(await playhead(page)).toBe(2)
  await expect(page.getByRole('alert')).toBeHidden()
})
