import { expect, test } from '@playwright/test'
import { STUB_URL } from './ports'
import { firstFailure, openThePlayer, restartingServer, runTheClockUntil } from './restartingServer'
import { firstFrameDecoded, playhead } from './subtitleStream'

test.use({ serviceWorkers: 'block' })
// A test waits out the retry period on the page's clock, one second at a time.
test.describe.configure({ timeout: 120_000 })

const HLS_TYPE = 'application/vnd.apple.mpegurl'

// Without MediaSource the player leaves HLS to the element, as it does on an iPhone.
test.beforeEach(async ({ page, request, browserName }) => {
  test.skip(browserName !== 'webkit', 'Only WebKit plays HLS in the element')
  const playsHls = await page.evaluate(
    (type) => document.createElement('video').canPlayType(type) !== '',
    HLS_TYPE,
  )
  test.skip(!playsHls, 'This WebKit build cannot play HLS in the element')
  await page.addInitScript(() => {
    Reflect.deleteProperty(window, 'MediaSource')
    Reflect.deleteProperty(window, 'ManagedMediaSource')
  })
  await request.post(`${STUB_URL}/__test/mode`, { data: { mode: 'renewable' } })
  await request.post(`${STUB_URL}/api/auth/refresh`)
})

test('the player shows the first frame when the native stream answers again 49 s after the viewer pressed Play', async ({
  page,
}) => {
  const server = restartingServer()
  await openThePlayer(page, server, {
    failing: /\/api\/stream\/sess-1\/multivariant\.m3u8/,
    outage: 'empty HTTP 503 answers',
  })
  // The viewer presses Play while the first request for the stream waits for its answer.
  await page.getByRole('button', { name: 'Play' }).click()
  server.restart()
  server.answersAgainAt = (await firstFailure(server)) + 49_000

  await runTheClockUntil(page, () => server.answeredAt !== undefined)

  await expect.poll(() => firstFrameDecoded(page)).toBe(true)
  await expect.poll(() => playhead(page)).toBeGreaterThan(1)
  expect(server.created).toHaveLength(1)
  await expect(page.getByRole('alert')).toBeHidden()
})
