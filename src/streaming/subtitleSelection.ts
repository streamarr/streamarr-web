import type { SubtitleMode } from '../graphql/generated/graphql'
import type { SubtitleOption } from './trackSources'

/** A subtitle rendition as the viewer picked it, which a new stream session lists again. */
export type PickedRendition = Omit<SubtitleOption, 'id'>

/** The viewer's subtitle choice: none yet, Off, or one rendition. */
export type SubtitleChoice =
  { kind: 'unpicked' } | { kind: 'off' } | { kind: 'rendition'; rendition: PickedRendition }

/** The subtitle rendition that a stream session starts with, by its name and its language. */
export interface StartingRendition {
  name: string
  language?: string | null
}

/** The rendition to show, and the one the Subtitles picker marks; null for none and for Off. */
export interface SubtitleSelection {
  shown: number | null
  marked: number | null
}

export function subtitleSelection(input: {
  renditions: readonly SubtitleOption[]
  mode?: SubtitleMode
  audioLanguage?: string
  choice: SubtitleChoice
  startingRendition?: StartingRendition
}): SubtitleSelection {
  void input
  throw new Error('Not implemented')
}
