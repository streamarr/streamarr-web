import { skipToken, useQuery } from '@apollo/client/react'
import { PlayerSubtitleModesDocument, type SubtitleMode } from '../graphql/generated/graphql'
import type { PlayableMediaTitle } from './usePlayerTitle'

/**
 * The subtitle mode the playing episode or movie gets, its own override included. There is none
 * without a media title, and none while the mode loads or cannot be read.
 */
export function usePlayerSubtitleMode(
  mediaTitle: PlayableMediaTitle | undefined,
): SubtitleMode | undefined {
  const { data } = useQuery(
    PlayerSubtitleModesDocument,
    mediaTitle
      ? { variables: { id: mediaTitle.id, movie: mediaTitle.kind === 'movie' } }
      : skipToken,
  )
  if (!mediaTitle || !data) {
    return undefined
  }
  const title = mediaTitle.kind === 'movie' ? data.movie : data.episode
  return title?.selectedProfileState?.languagePreference.subtitleMode
}
