import { useApolloClient } from '@apollo/client/react'
import { useRouter } from '@tanstack/react-router'
import { type RefObject, useCallback, useEffect, useRef, useState } from 'react'
import type { PlayerPlayback, ReplacementOutcome } from './playerPlayback'
import {
  type ExtractedSubtitleTrack,
  followSubtitleExtraction,
  type SubtitleExtraction,
} from './subtitleExtraction'
import { extractedTrackToSwitchTo, type SubtitleChoice } from './subtitleSelection'

const NO_TRACKS: readonly ExtractedSubtitleTrack[] = []

export interface ExtractedSubtitles {
  /** Follows a playback session's subtitle extraction; returns the function that stops it. */
  follow: (playbackSessionId: string) => () => void
  /** The tracks that finished extracting after the stream session that plays started. */
  tracks: readonly ExtractedSubtitleTrack[]
  /** Switches to the picked track; settles as the switch does, when one starts. */
  choose: (track: ExtractedSubtitleTrack) => Promise<ReplacementOutcome> | undefined
}

/**
 * The subtitle tracks that finish extracting while a stream session plays (ADR 0097). Once they do,
 * the stream session switches once by itself to the viewer's pick or the track the server prefers;
 * with neither, or after Off, it plays on until a pick.
 */
export function useExtractedSubtitles({
  streamSessionId,
  choice,
  playback,
  onAnnouncementFailed,
  onTracksRead,
}: {
  /** The stream session that plays; null while none is attached. */
  streamSessionId: string | null
  choice: SubtitleChoice
  playback: RefObject<PlayerPlayback | null>
  /** Hears why the tracks could not be announced or read, in the server's words if any. */
  onAnnouncementFailed: (message: string) => void
  /** Hears an announcement or a read that brought the tracks. */
  onTracksRead: () => void
}): ExtractedSubtitles {
  const client = useApolloClient()
  const { subscriptions } = useRouter().options.context
  // By stream session, since a read answered for an earlier one can arrive after the current one's.
  const [extractions, setExtractions] = useState<ReadonlyMap<string, SubtitleExtraction>>(
    () => new Map(),
  )
  const offered = streamSessionId === null ? null : (extractions.get(streamSessionId) ?? null)
  // The stream session that a switch already left, so that it switches by itself at most once.
  const switchedFrom = useRef<string | null>(null)

  const follow = useCallback(
    (playbackSessionId: string) =>
      followSubtitleExtraction({
        client,
        subscriptions,
        playbackSessionId,
        onExtraction: (extraction) =>
          setExtractions((known) => new Map(known).set(extraction.streamSessionId, extraction)),
        onFailure: onAnnouncementFailed,
        onTracksRead,
        window,
        document,
      }),
    [client, subscriptions, onAnnouncementFailed, onTracksRead],
  )

  useEffect(() => {
    if (!offered || switchedFrom.current === offered.streamSessionId) return
    const track = extractedTrackToSwitchTo(offered.tracks, choice)
    if (!track) return
    switchedFrom.current = offered.streamSessionId
    void playback.current?.switchSubtitleTrack({
      streamSessionId: offered.streamSessionId,
      subtitleTrackPosition: track.position,
    })
  }, [offered, choice, playback])

  const choose = (track: ExtractedSubtitleTrack) => {
    if (!offered) return undefined
    switchedFrom.current = offered.streamSessionId
    return playback.current?.switchSubtitleTrack({
      streamSessionId: offered.streamSessionId,
      subtitleTrackPosition: track.position,
    })
  }

  return { follow, tracks: offered?.tracks ?? NO_TRACKS, choose }
}
