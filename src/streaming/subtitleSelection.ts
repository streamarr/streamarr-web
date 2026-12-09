import type { SubtitleMode } from '../graphql/generated/graphql'
import { languageOfTrack } from '../languages/languages'
import type { SubtitleOption } from './trackSources'

/**
 * A subtitle rendition as the viewer picked it, which a new stream session lists again. A track
 * that finished extracting gives no SDH, so any rendition of its other traits matches it.
 */
export type PickedRendition = Omit<SubtitleOption, 'id' | 'sdh'> & { sdh?: boolean }

/** The viewer's subtitle choice: none yet, Off, or one rendition. */
export type SubtitleChoice =
  { kind: 'unpicked' } | { kind: 'off' } | { kind: 'rendition'; rendition: PickedRendition }

/** The subtitle rendition that a stream session starts with, by its NAME and its LANGUAGE. */
export interface StartingRendition {
  name: string
  language?: string | null
}

/** The rendition to show, and the one the Subtitles picker marks; null for none and for Off. */
export interface SubtitleSelection {
  shown: number | null
  marked: number | null
}

/**
 * The subtitle rendition the player turns on (ADR 0096, ADR 0097): the viewer's pick, else the one
 * the stream session starts with. Without either, it shows the forced rendition in the playing
 * audio's language unless the mode is `OFF` or unknown, and the picker marks Off meanwhile.
 */
export function subtitleSelection({
  renditions,
  mode,
  audioLanguage,
  choice,
  startingRendition,
}: {
  renditions: readonly SubtitleOption[]
  /** The episode's or movie's subtitle mode; none while it is unknown. */
  mode?: SubtitleMode
  /** The language code of the audio that plays. */
  audioLanguage?: string
  choice: SubtitleChoice
  startingRendition?: StartingRendition | null
}): SubtitleSelection {
  const chosen = chosenRendition(renditions, choice, startingRendition)
  if (chosen) {
    return { shown: chosen.id, marked: chosen.id }
  }
  return { shown: forcedRendition(renditions, mode, audioLanguage)?.id ?? null, marked: null }
}

function chosenRendition(
  renditions: readonly SubtitleOption[],
  choice: SubtitleChoice,
  startingRendition: StartingRendition | null | undefined,
): SubtitleOption | undefined {
  switch (choice.kind) {
    case 'off':
      return undefined
    case 'unpicked':
      return startingRendition ? namedRendition(renditions, startingRendition) : undefined
    case 'rendition':
      return pickedRendition(renditions, choice.rendition)
  }
}

function namedRendition(
  renditions: readonly SubtitleOption[],
  { name, language }: StartingRendition,
): SubtitleOption | undefined {
  return renditions.find(
    (rendition) => rendition.name === name && rendition.language === (language ?? undefined),
  )
}

// The same rendition in another stream session of the file: one of its language, forced and SDH,
// and of its name when several are.
function pickedRendition<Rendition extends RenditionTraits>(
  renditions: readonly Rendition[],
  picked: PickedRendition,
): Rendition | undefined {
  const alike = renditions.filter(
    (rendition) =>
      rendition.forced === picked.forced &&
      sameSdh(picked.sdh, rendition.sdh) &&
      sameLanguage(picked.language, rendition.language ?? undefined),
  )
  return alike.find((rendition) => rendition.name === picked.name) ?? alike[0]
}

// Either side may not know whether a track is SDH, and then it matches both.
function sameSdh(sdh: boolean | undefined, other: boolean | undefined): boolean {
  return sdh === undefined || other === undefined || sdh === other
}

// A code outside the language table has no language, so only the same code matches it.
function sameLanguage(code: string | undefined, other: string | undefined): boolean {
  const language = languageOfTrack(code)
  return language === undefined ? code === other : language === languageOfTrack(other)
}

/**
 * Whether the viewer's choice, else the subtitle mode, shows a subtitle track that finished
 * extracting after the stream session started: a picked rendition does and Off does not; `ALWAYS`
 * does, and `FORCED` for a forced track in the playing audio's language.
 */
export function showsExtractedSubtitles({
  tracks,
  mode,
  audioLanguage,
  choice,
}: {
  tracks: readonly SubtitleTraits[]
  mode?: SubtitleMode
  audioLanguage?: string
  choice: SubtitleChoice
}): boolean {
  switch (choice.kind) {
    case 'off':
      return false
    case 'rendition':
      return true
    case 'unpicked':
      return mode === 'ALWAYS' || forcedRendition(tracks, mode, audioLanguage) !== undefined
  }
}

interface SubtitleTraits {
  language?: string | null
  forced: boolean
}

interface RenditionTraits extends SubtitleTraits {
  name: string
  sdh?: boolean
}

function forcedRendition<Track extends SubtitleTraits>(
  renditions: readonly Track[],
  mode: SubtitleMode | undefined,
  audioLanguage: string | undefined,
): Track | undefined {
  const language = languageOfTrack(audioLanguage)
  if (mode === undefined || mode === 'OFF' || language === undefined) {
    return undefined
  }
  return renditions.find(
    (rendition) =>
      rendition.forced && languageOfTrack(rendition.language ?? undefined) === language,
  )
}
