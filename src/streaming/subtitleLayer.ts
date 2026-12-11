import type {
  OriginalDocumentFormat,
  PlaybackSessionFieldsFragment,
  SubtitleLayerFormat,
} from '../graphql/generated/graphql'
import { renditionLabel, type SubtitleOption } from './trackSources'

type ReadyStreamSession = Extract<
  PlaybackSessionFieldsFragment['currentFormatAttempt'],
  { __typename: 'ReadyPlaybackFormatAttempt' }
>['streamSession']

/** The subtitle tracks and fonts of one stream session, whose URLs name that stream session. */
export type SessionSubtitles = Pick<ReadyStreamSession, 'subtitleTracks' | 'fonts'>

/** A text subtitle track of the media file, as a stream session lists it. */
export type SubtitleTrack = SessionSubtitles['subtitleTracks'][number]

/** What the subtitle layer draws: a track's original document, and its stream session's fonts. */
export interface LayerSubtitle {
  /** The original document's text, as the player read it. */
  document: string
  fontUrls: readonly string[]
}

/** Starts drawing `subtitle` over `video`, in `layer`; the function it returns stops the drawing. */
export type DrawSubtitles = (
  target: { video: HTMLVideoElement; layer: HTMLElement },
  subtitle: LayerSubtitle,
) => () => void

/** A subtitle layer: the formats of original document that it draws, and how it draws one. */
export interface SubtitleLayer {
  formats: readonly OriginalDocumentFormat[]
  draw: DrawSubtitles
}

/**
 * Reads the original document at `url`. Resolves null when the request fails on the way, the server
 * answers with an error status, or `signal` aborts the read.
 */
export async function readOriginalDocument(
  url: string,
  signal: AbortSignal,
): Promise<string | null> {
  try {
    const response = await fetch(url, { signal })
    return response.ok ? await response.text() : null
  } catch {
    return null
  }
}

// The capability declaration names each format of original document that a layer draws alike.
const DECLARED_FORMATS: Record<
  Exclude<OriginalDocumentFormat, '%future added value'>,
  SubtitleLayerFormat
> = { ASS: 'ASS', PGS: 'PGS', SUBRIP: 'SUBRIP' }

/** The formats a capability declaration names for `layer`; an empty list declares no layer. */
export function declaredLayerFormats(layer: SubtitleLayer | undefined): SubtitleLayerFormat[] {
  return (layer?.formats ?? []).flatMap((format) =>
    format === '%future added value' ? [] : [DECLARED_FORMATS[format]],
  )
}

/** How the player shows a subtitle it offers: by its WebVTT rendition, or in the subtitle layer. */
export type SubtitleShowing =
  { by: 'rendition'; rendition: number } | { by: 'layer'; documentUrl: string }

export interface PlayerSubtitle {
  option: SubtitleOption
  showing: SubtitleShowing
}

/**
 * The subtitles the player offers: every rendition the stream lists, then each track of the stream
 * session that only the subtitle layer can show. The layer draws a track whose original document has
 * a format among `layerFormats`, and that track's rendition stays off.
 */
export function playerSubtitles({
  renditions,
  tracks,
  layerFormats,
}: {
  renditions: readonly SubtitleOption[]
  tracks: readonly SubtitleTrack[]
  layerFormats: readonly OriginalDocumentFormat[]
}): PlayerSubtitle[] {
  const offered = renditions.map((option) => {
    const track = tracks.find((candidate) => standsFor(option, candidate))
    const documentUrl = track && drawnDocument(track, layerFormats)
    const showing: SubtitleShowing = documentUrl
      ? { by: 'layer', documentUrl }
      : { by: 'rendition', rendition: option.id }
    return { option, showing }
  })
  const firstFreeId = Math.max(-1, ...renditions.map((option) => option.id)) + 1
  const layerOnly = tracks
    .filter((track) => !renditions.some((option) => standsFor(option, track)))
    .flatMap((track) => {
      const documentUrl = drawnDocument(track, layerFormats)
      return documentUrl ? [{ track, documentUrl }] : []
    })
    .map(({ track, documentUrl }, index) => ({
      option: layerOption(track, firstFreeId + index),
      showing: { by: 'layer', documentUrl } as const,
    }))
  return [...offered, ...layerOnly]
}

// A track's rendition carries the track's name as its NAME and its language as its LANGUAGE.
function standsFor(option: SubtitleOption, track: SubtitleTrack): boolean {
  return (
    option.name === track.name &&
    option.language === (track.language ?? undefined) &&
    option.forced === track.forced
  )
}

function drawnDocument(
  { originalDocument }: SubtitleTrack,
  layerFormats: readonly OriginalDocumentFormat[],
): string | undefined {
  if (!originalDocument || !layerFormats.includes(originalDocument.format)) {
    return undefined
  }
  return originalDocument.url
}

function layerOption(track: SubtitleTrack, id: number): SubtitleOption {
  const language = track.language ?? undefined
  return {
    id,
    name: track.name,
    label: renditionLabel({ name: track.name, language }, id),
    language,
    forced: track.forced,
    sdh: false,
  }
}
