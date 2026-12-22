import { expect, type Page, test } from '@playwright/test'
import { STUB_URL } from './ports'
import {
  firstFailure,
  openThePlayer,
  type RestartingServer,
  restartingServer,
  runTheClockUntil,
} from './restartingServer'
import { firstFrameDecoded, playhead, watchFrom } from './subtitleStream'

test.use({ serviceWorkers: 'block' })
// A test waits out the retry period on the page's clock, one second at a time.
test.describe.configure({ timeout: 120_000 })

const RETRY_PERIOD_MS = 60_000
const STARTUP_DEADLINE_MS = 30_000
const FIRST_SEGMENT_SECONDS = 6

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
