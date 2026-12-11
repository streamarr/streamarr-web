import type { ApolloClient, ErrorLike } from '@apollo/client'
import {
  PlaybackSubtitleExtractionDocument,
  PlaybackSubtitleExtractionFinishedDocument,
  type SubtitleExtractionFieldsFragment,
} from '../graphql/generated/graphql'
import { requestFailureMessage } from '../graphql/requestErrors'
import { installRevalidation } from '../graphql/revalidation'
import type { SubscriptionTransport } from '../graphql/subscriptionTransport'

const ANNOUNCEMENT_FAILED = "The list of subtitle tracks couldn't update, so some may be missing."

/** A subtitle track that finished extracting after its stream session started (ADR 0097). */
export interface ExtractedSubtitleTrack {
  /** The position by which a subtitle switch asks for the track. */
  position: number
  /** The NAME of the rendition that plays the track once a switch replaces the stream session. */
  name: string
  language?: string
  forced: boolean
  /** Whether the Profile's preferences would start a stream session on the track (ADR 0096). */
  preferred: boolean
}

/** The subtitle tracks that finished extracting after the stream session started. */
export interface SubtitleExtraction {
  streamSessionId: string
  tracks: readonly ExtractedSubtitleTrack[]
}

type PageEvents = Pick<Parameters<typeof installRevalidation>[0], 'window' | 'document'>

interface FollowedPlaybackSession extends PageEvents {
  client: ApolloClient
  subscriptions: Pick<
    SubscriptionTransport,
    'onMissedChanges' | 'reportMissedChangesOnceSubscribed'
  >
  playbackSessionId: string
  onExtraction: (extraction: SubtitleExtraction) => void
  /** Hears why an announcement or a read of the playback session failed, in the server's words if any. */
  onFailure: (message: string) => void
  /** Hears an announcement or a read of the playback session that brought its tracks. */
  onTracksRead: () => void
}

/**
 * Follows the subtitle extraction of the playback session's current stream session: it subscribes,
 * then reads the playback session on each gap that the app's queries read again on. Returns the
 * function that stops following.
 */
export function followSubtitleExtraction({
  client,
  subscriptions,
  playbackSessionId,
  onExtraction,
  onFailure,
  onTracksRead,
  window,
  document,
}: FollowedPlaybackSession): () => void {
  let stopped = false
  let failures = 0
  // A request error of any kind, one on the way included, leaves the list as it was. A read that
  // began before a failure may lack the tracks that the failed announcement was about, and a stream
  // session that is not ready yet lists none.
  const hear = (
    playbackSession: SubtitleExtractionFieldsFragment | null | undefined,
    error: ErrorLike | undefined,
    failuresBefore = failures,
  ) => {
    if (stopped) return
    const extraction = extractionIn(playbackSession)
    if (extraction) onExtraction(extraction)
    if (error) {
      failures += 1
      onFailure(requestFailureMessage(error, ANNOUNCEMENT_FAILED))
      return
    }
    const ready = playbackSession?.currentFormatAttempt.__typename === 'ReadyPlaybackFormatAttempt'
    if (ready && failuresBefore === failures) onTracksRead()
  }
  const subscription = client
    .subscribe({
      query: PlaybackSubtitleExtractionFinishedDocument,
      variables: { playbackSessionId },
      fetchPolicy: 'no-cache',
      errorPolicy: 'all',
    })
    .subscribe({ next: ({ data, error }) => hear(data?.playbackSubtitleExtractionFinished, error) })
  const read = async () => {
    const failuresBefore = failures
    const { data, error } = await client.query({
      query: PlaybackSubtitleExtractionDocument,
      variables: { id: playbackSessionId },
      fetchPolicy: 'no-cache',
      errorPolicy: 'all',
      context: { queryDeduplication: false },
    })
    hear(data?.playbackSession, error, failuresBefore)
  }
  // Every read starts here, so revalidation already knows of each one in flight.
  const stopReading = installRevalidation({
    refetchActive: read,
    isReading: () => false,
    onMissedChanges: (listener) => subscriptions.onMissedChanges(listener),
    window,
    document,
  })
  subscriptions.reportMissedChangesOnceSubscribed()
  return () => {
    stopped = true
    stopReading()
    subscription.unsubscribe()
  }
}

// A stream session that started with the extraction serves its tracks itself.
function extractionIn(
  playbackSession: SubtitleExtractionFieldsFragment | null | undefined,
): SubtitleExtraction | undefined {
  const attempt = playbackSession?.currentFormatAttempt
  if (attempt?.__typename !== 'ReadyPlaybackFormatAttempt') return undefined
  const { id, subtitleTracks, replacementSubtitleTracks } = attempt.streamSession
  if (subtitleTracks.length > 0 || replacementSubtitleTracks.length === 0) return undefined
  return {
    streamSessionId: id,
    tracks: replacementSubtitleTracks.map(({ position, name, language, forced, preferred }) => ({
      position,
      name,
      language: language ?? undefined,
      forced,
      preferred,
    })),
  }
}
