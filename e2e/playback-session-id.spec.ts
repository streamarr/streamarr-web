import { expect, type Page, type Route, test } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { routeGraphqlSocket } from './graphqlSocket'
import { STUB_URL } from './ports'
import {
  firstFrameDecoded,
  operationName,
  playbackSession,
  TOKEN,
  watchFrom,
} from './subtitleStream'

test.use({ serviceWorkers: 'block' })

const CANONICAL_LOWERCASE_UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/
const STREAM_PATH = '/api/stream/sess-1/'
const MULTIVARIANT = [
  '#EXTM3U',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="English",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,URI="audio.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=200000,RESOLUTION=320x180,CODECS="avc1.64001f,mp4a.40.2",AUDIO="audio"',
  'video.m3u8',
  '',
].join('\n')

function streamQuery(playbackSessionId: string): string {
  return new URLSearchParams({ ps: playbackSessionId, t: TOKEN }).toString()
}

// As the server writes a playlist: every URI in it carries `ps` and the playback token in `t`.
function withStreamQuery(playlist: string, query: string): string {
  return playlist
    .split('\n')
    .map((line) => line.replace(/URI="([^"]+)"/, `URI="$1?${query}"`))
    .map((line) => (line === '' || line.startsWith('#') ? line : `${line}?${query}`))
    .join('\n')
}

function playbackOf(playbackSessionId: string) {
  const streamUrl = `${STREAM_PATH}multivariant.m3u8?${streamQuery(playbackSessionId)}`
  return { ...playbackSession({ id: 'sess-1', streamUrl }), id: playbackSessionId }
}

// The server creates the playback session under the ID that the player chose, and writes that ID
// into the stream URL and every playlist. Returns the chosen IDs.
async function serveTheServer(page: Page): Promise<string[]> {
  const chosen: string[] = []
  await page.route('**/graphql*', async (route) => {
    const name = operationName(route.request())
    if (name === 'CreatePlaybackSession') {
      const { variables } = route.request().postDataJSON() as {
        variables: { input: { playbackSessionId: string } }
      }
      chosen.push(variables.input.playbackSessionId)
      const payload = {
        playbackSession: playbackOf(variables.input.playbackSessionId),
        userErrors: [],
      }
      return route.fulfill({ json: { data: { createPlaybackSession: payload } } })
    }
    if (name === 'PlaybackSession') {
      const { variables } = route.request().postDataJSON() as { variables: { id: string } }
      return route.fulfill({ json: { data: { playbackSession: playbackOf(variables.id) } } })
    }
    if (name === 'ReportStreamSessionTimeline') {
      return route.fulfill({ json: { data: { reportStreamSessionTimeline: true } } })
    }
    return route.continue()
  })
  await page.route(`**${STREAM_PATH}**`, (route) => serveStream(route, chosen))
  return chosen
}

async function serveStream(route: Route, chosen: readonly string[]) {
  const name = basename(new URL(route.request().url()).pathname)
  const query = streamQuery(chosen[0])
  if (name === 'multivariant.m3u8') {
    return route.fulfill({
      contentType: 'application/vnd.apple.mpegurl',
      body: withStreamQuery(MULTIVARIANT, query),
    })
  }
  const path = fileURLToPath(new URL(`fixtures/two-segments/${name}`, import.meta.url))
  if (!name.endsWith('.m3u8')) return route.fulfill({ contentType: 'video/mp4', path })
  const playlist = await readFile(path, 'utf8')
  return route.fulfill({
    contentType: 'application/vnd.apple.mpegurl',
    body: withStreamQuery(playlist, query),
  })
}

// The `ps` values that the stream requests carried, and those of each GraphQL operation over HTTP.
function recordPs(page: Page) {
  const stream = new Set<string | null>()
  const operations = new Map<string, Set<string | null>>()
  page.on('request', (request) => {
    const url = new URL(request.url())
    const ps = url.searchParams.get('ps')
    if (url.pathname.startsWith(STREAM_PATH)) stream.add(ps)
    if (url.pathname !== '/graphql' || request.method() !== 'POST') return
    const name = operationName(request)
    operations.set(name, (operations.get(name) ?? new Set()).add(ps))
  })
  return { stream, operations }
}

test('the stream requests and the playback GraphQL requests carry the ps that the player chose', async ({
  page,
  request,
}) => {
  await request.post(`${STUB_URL}/__test/mode`, { data: { mode: 'renewable' } })
  await request.post(`${STUB_URL}/api/auth/refresh`)
  await routeGraphqlSocket(page)
  const chosen = await serveTheServer(page)
  const ps = recordPs(page)

  await page.goto('/play/file-1')
  await expect.poll(() => firstFrameDecoded(page)).toBe(true)
  await watchFrom(page, 2)
  await expect.poll(() => ps.operations.has('ReportStreamSessionTimeline')).toBe(true)

  expect(chosen).toEqual([expect.stringMatching(CANONICAL_LOWERCASE_UUID)])
  const [id] = chosen
  expect(ps.stream).toEqual(new Set([id]))
  const playbackOperations = [
    'CreatePlaybackSession',
    'PlaybackSession',
    'PlaybackSubtitleExtraction',
    'ReportStreamSessionTimeline',
  ]
  expect(playbackOperations.map((name) => [name, ps.operations.get(name)])).toEqual(
    playbackOperations.map((name) => [name, new Set([id])]),
  )
  const others = [...ps.operations].filter(([name]) => !playbackOperations.includes(name))
  expect(others).not.toEqual([])
  expect(others).toEqual(others.map(([name]) => [name, new Set([null])]))
})
