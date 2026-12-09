import { useApolloClient } from '@apollo/client/react'
import { useRouter } from '@tanstack/react-router'
import { type RefObject, useCallback, useEffect, useRef, useState } from 'react'
import type { SubtitleMode } from '../graphql/generated/graphql'
import type { PlayerPlayback } from './playerPlayback'
import {
  type ExtractedSubtitleTrack,
  followSubtitleExtraction,
  type SubtitleExtraction,
} from './subtitleExtraction'
import { showsExtractedSubtitles, type SubtitleChoice } from './subtitleSelection'

const NO_TRACKS: readonly ExtractedSubtitleTrack[] = []

/** What decides whether the extracted subtitles show without a pick. */
interface SubtitlePreference {
  mode?: SubtitleMode
  audioLanguage?: string
  choice: SubtitleChoice
}

export interface ExtractedSubtitles {
  /** Follows a playback session's subtitle extraction; returns the function that stops it. */
  follow: (playbackSessionId: string) => () => void
  /** The tracks that finished extracting after the stream session that plays started. */
  tracks: readonly ExtractedSubtitleTrack[]
  /** Switches to the picked track, and resolves whether playback moved to it. */
  choose: (track: ExtractedSubtitleTrack) => Promise<boolean>
}

/**
 * The subtitle tracks that finish extracting while a stream session plays (ADR 0097). Once they do,
 * a preference that shows subtitles switches the stream session once by itself, letting the
 * Profile's preferences choose the track; otherwise the stream session plays on until a pick.
 */
export function useExtractedSubtitles({
  streamSessionId,
  preference: { mode, audioLanguage, choice },
  playback,
  onNotice,
}: {
  /** The stream session that plays; null while none is attached. */
  streamSessionId: string | null
  preference: SubtitlePreference
  playback: RefObject<PlayerPlayback | null>
  onNotice: (text: string) => void
}): ExtractedSubtitles {
  const client = useApolloClient()
  const { subscriptions } = useRouter().options.context
  const [extraction, setExtraction] = useState<SubtitleExtraction | null>(null)
  const offered = extraction?.streamSessionId === streamSessionId ? extraction : null
  // The stream session that a switch already left, so that it switches by itself at most once.
  const switchedFrom = useRef<string | null>(null)

  const follow = useCallback(
    (playbackSessionId: string) =>
      followSubtitleExtraction({
        client,
        subscriptions,
        playbackSessionId,
        onExtraction: setExtraction,
        onFailure: onNotice,
        window,
        document,
      }),
    [client, subscriptions, onNotice],
  )

  useEffect(() => {
    if (!offered || switchedFrom.current === offered.streamSessionId) return
    if (!showsExtractedSubtitles({ tracks: offered.tracks, mode, audioLanguage, choice })) return
    switchedFrom.current = offered.streamSessionId
    void playback.current?.switchSubtitleTrack({
      streamSessionId: offered.streamSessionId,
      subtitleTrackPosition: null,
    })
  }, [offered, mode, audioLanguage, choice, playback])

  const choose = (track: ExtractedSubtitleTrack) => {
    if (!offered || !playback.current) return Promise.resolve(false)
    switchedFrom.current = offered.streamSessionId
    return playback.current.switchSubtitleTrack({
      streamSessionId: offered.streamSessionId,
      subtitleTrackPosition: track.position,
    })
  }

  return { follow, tracks: offered?.tracks ?? NO_TRACKS, choose }
}
