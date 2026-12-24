import type { APIRequestContext, Page, Request } from '@playwright/test'
import { STUB_URL } from './ports'
import { operationName, PLAYBACK_ID, playbackSession } from './subtitleStream'

/** The path of the playback session's stream: its multivariant playlist and its variants. */
export const LADDER_STREAM_PATH = '/api/stream/ladder/'

export interface LadderPlayback {
  choice: string
  transcodeMode: string
}

function playbackOf({ choice, transcodeMode }: LadderPlayback) {
  const streamUrl = `${LADDER_STREAM_PATH}multivariant.m3u8?t=playback-token`
  return {
    ...playbackSession({ id: 'sess-1', streamUrl, transcodeMode }),
    requestedChoice: choice,
    playbackChoice: choice,
    audioSelection: { position: 0, renditionName: null, chosenByViewer: false },
    offeredChoices: ['ORIGINAL', 'AUTO', 'HIGH_720P', 'MEDIUM_480P', 'LOW_360P'],
  }
}

function isMutation(call: Request): boolean {
  const body = call.postDataJSON() as { query?: string } | null
  return body?.query?.trimStart().startsWith('mutation') ?? false
}

/**
 * Signs the page in and answers the player's GraphQL operations for one playback session of the
 * movie m1, whose stream lies under LADDER_STREAM_PATH. Returns each playback-session mutation the
 * player sends, in order, as it sends them; reads are left out.
 */
export async function routeLadderPlayback(
  page: Page,
  request: APIRequestContext,
  playback: LadderPlayback,
): Promise<string[]> {
  const mutations: string[] = []
  await request.post(`${STUB_URL}/__test/mode`, { data: { mode: 'renewable' } })
  await request.post(`${STUB_URL}/api/auth/refresh`)
  const operations: Record<string, unknown> = {
    CreatePlaybackSession: {
      createPlaybackSession: { playbackSession: playbackOf(playback), userErrors: [] },
    },
    PlaybackSession: { playbackSession: playbackOf(playback) },
    PlayerMediaTitle: { movie: { __typename: 'Movie', id: 'm1', title: 'Everlight' } },
    ReportStreamSessionTimeline: { reportStreamSessionTimeline: true },
    DestroyPlaybackSession: {
      destroyPlaybackSession: { playbackSessionId: PLAYBACK_ID, userErrors: [] },
    },
  }
  await page.route('**/graphql*', async (route) => {
    const name = operationName(route.request())
    if (name.includes('Playback') && isMutation(route.request())) mutations.push(name)
    const data = operations[name]
    return data ? route.fulfill({ json: { data } }) : route.continue()
  })
  return mutations
}
