import { expect, test } from '@playwright/test'
import { routeGraphqlSocket } from './graphqlSocket'
import { STUB_URL } from './ports'
import {
  firstFrameDecoded,
  MULTIVARIANT,
  operationName,
  PLAYBACK_ID,
  playbackSession,
  routeMedia,
  watchFrom,
} from './subtitleStream'

test.use({ serviceWorkers: 'block' })

test('the shared socket starts pending playback, then recovers a missed replacement on reconnect', async ({
  page,
  request,
}) => {
  await request.post(`${STUB_URL}/__test/mode`, { data: { mode: 'renewable' } })
  await request.post(`${STUB_URL}/api/auth/refresh`)
  await page.clock.install()
  const socket = await routeGraphqlSocket(page)
  const operation = 'PlaybackSessionChanged'
  const first = playbackSession({ id: 'one', streamUrl: '/api/stream/e2e/multivariant.m3u8?first' })
  const pending = {
    ...first,
    currentFormatAttempt: { __typename: 'PendingPlaybackFormatAttempt', streamSessionId: 'one' },
  }
  const replacement = playbackSession({
    id: 'two',
    streamUrl: '/api/stream/e2e/multivariant.m3u8?second',
  })
  let current: unknown = pending
  const reads: unknown[] = []
  const loads: string[] = []
  await page.route('**/graphql*', async (route) => {
    const name = operationName(route.request())
    if (name === 'CreatePlaybackSession') {
      return route.fulfill({
        json: { data: { createPlaybackSession: { playbackSession: pending, userErrors: [] } } },
      })
    }
    if (name === 'PlaybackSession') {
      const body = route.request().postDataJSON() as { variables: unknown }
      reads.push(body.variables)
      return route.fulfill({ json: { data: { playbackSession: current } } })
    }
    if (name === 'ReportStreamSessionTimeline') {
      return route.fulfill({ json: { data: { reportStreamSessionTimeline: true } } })
    }
    return route.continue()
  })
  await routeMedia(page, (url) => {
    loads.push(url.search)
    return MULTIVARIANT
  })
  await page.goto('/play/file-1')
  await expect.poll(() => socket.isLive(operation)).toBe(true)
  expect(socket.isLive('PlaybackSubtitleExtractionFinished')).toBe(true)
  expect(socket.state.connections).toBe(1)
  const variables = { id: PLAYBACK_ID }
  await expect.poll(() => reads).toEqual([variables])
  await page.clock.runFor(5000)
  expect(reads).toEqual([variables])
  expect(loads).toEqual([])

  current = first
  socket.publish(operation, { data: { playbackSessionChanged: first } })
  await expect.poll(() => firstFrameDecoded(page)).toBe(true)
  await watchFrom(page, 2)
  socket.publish(operation, { data: { playbackSessionChanged: first } })
  await page.clock.runFor(5000)
  expect(loads).toEqual(['?first'])
  expect(reads).toEqual([variables])

  current = replacement
  await socket.closeAll(4200)
  await expect.poll(() => loads).toEqual(['?first', '?second'])
  await expect.poll(() => firstFrameDecoded(page)).toBe(true)
  await page.clock.runFor(5000)
  expect(socket.state.connections).toBe(2)
  expect(socket.state.subscribes.filter((name) => name === operation)).toHaveLength(2)
  expect(reads).toEqual([variables, variables])
  await page.goto('/')
  await expect.poll(() => socket.isLive(operation)).toBe(false)
})
