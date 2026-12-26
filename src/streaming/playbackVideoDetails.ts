import type { VideoCodecProfile, VideoFormatFieldsFragment } from '../graphql/generated/graphql'
import type { TrackRow } from './playbackDecisionText'

type Details = VideoFormatFieldsFragment['details']
const UNKNOWN = 'Unknown'
// The names leave out the codec, which stands beside them wherever they show.
const PROFILES: Record<Exclude<VideoCodecProfile, '%future added value'>, string> = {
  H264_CONSTRAINED_BASELINE: 'Constrained Baseline',
  H264_BASELINE: 'Baseline',
  H264_MAIN: 'Main',
  H264_EXTENDED: 'Extended',
  H264_HIGH: 'High',
  H264_HIGH_10: 'High 10',
  H264_HIGH_422: 'High 4:2:2',
  H264_HIGH_444_PREDICTIVE: 'High 4:4:4 Predictive',
  HEVC_MAIN: 'Main',
  HEVC_MAIN_10: 'Main 10',
  HEVC_MAIN_STILL_PICTURE: 'Main Still Picture',
  HEVC_FORMAT_RANGE_EXTENSIONS: 'Format Range Extensions',
  AV1_MAIN: 'Main',
  AV1_HIGH: 'High',
  AV1_PROFESSIONAL: 'Professional',
}

const BASES: Record<string, string> = { SDR: 'SDR', PQ: 'PQ (ST 2084)', HLG: 'HLG', NONE: 'None' }
const CHROMA: Record<string, string> = {
  CHROMA_420: '4:2:0',
  CHROMA_422: '4:2:2',
  CHROMA_444: '4:4:4',
  MONOCHROME: 'Monochrome',
}
const REWRITES: Record<string, string> = {
  CONVERT_DOLBY_VISION_PROFILE_7_TO_8_1: 'Dolby Vision 7 → 8.1; enhancement layer removed',
  STRIP_DOLBY_VISION: 'Dolby Vision removed',
  STRIP_HDR10_PLUS: 'HDR10+ removed',
  NORMALIZE_DOLBY_VISION_RECORD: 'Dolby Vision record normalized',
  NAME_ASSUMED_SOURCE_MATRIX: 'Color matrix added',
}

function nameIn(names: Record<string, string>, value: string | null | undefined): string | null {
  return value && Object.hasOwn(names, value) ? names[value] : null
}

function named(names: Record<string, string>, value: string | null | undefined): string {
  return nameIn(names, value) ?? UNKNOWN
}

function presence(value: string | undefined): string {
  return named({ PRESENT: 'Present', ABSENT: 'Absent' }, value)
}

/*
 * Each value as a reason's sentence and the details table write it, and null when the server does not
 * know it or this app has no name for it.
 */

export function codecProfileText(details: Details): string | null {
  return nameIn(PROFILES, details?.codecProfile)
}

export function codecLevelText(details: Details): string | null {
  return details?.codecLevel == null ? null : String(details.codecLevel / 10)
}

export function bitDepthText(details: Details): string | null {
  return details?.bitDepth == null ? null : `${details.bitDepth}-bit`
}

export function chromaText(details: Details): string | null {
  return nameIn(CHROMA, details?.chromaSubsampling)
}

export function dolbyVisionProfileText(details: Details): string | null {
  const dolby = details?.dolbyVision
  if (dolby?.presence !== 'PRESENT' || dolby.profile === null) return null
  const { profile, baseLayerCompatibilityId } = dolby
  const suffix =
    (profile === 8 || profile === 10) && baseLayerCompatibilityId !== null
      ? `.${baseLayerCompatibilityId}`
      : ''
  return `${profile}${suffix}`
}

function dolbyVisionRowText(details: Details): string {
  if (details?.dolbyVision.presence === 'ABSENT') return 'None'
  const profile = dolbyVisionProfileText(details)
  return profile === null ? UNKNOWN : `${profile} · level ${details?.dolbyVision.level ?? UNKNOWN}`
}

function mastering(details: Details): string {
  const display = details?.masteringDisplay
  return display ? `${display.minLuminance}–${display.maxLuminance} nits` : UNKNOWN
}

function light(value: number | null | undefined): string {
  return value ? `${value} nits` : UNKNOWN
}

export function detailedHdrText(details: NonNullable<Details>): string {
  if (details.dolbyVision.presence === 'PRESENT') return 'Dolby Vision'
  if (details.hdr10Plus === 'PRESENT') return 'HDR10+'
  return named({ SDR: 'SDR', PQ: 'HDR10', HLG: 'HLG' }, details.compatibleBase)
}

/** Compare only facts the server supplies; these are not observations of the display. */
export function videoDetailsRows(
  source: VideoFormatFieldsFragment,
  output: VideoFormatFieldsFragment,
): TrackRow[] {
  if (!source.details && !output.details) return []
  const row = (name: string, text: (details: Details) => string): TrackRow => {
    const original = text(source.details)
    const playing = text(output.details)
    return { name, original, playing, changed: original !== playing }
  }
  const rows = [
    row('Codec profile', (details) => codecProfileText(details) ?? UNKNOWN),
    row('Codec level', (details) => codecLevelText(details) ?? UNKNOWN),
    row('Bit depth', (details) => bitDepthText(details) ?? UNKNOWN),
    row('Chroma', (details) => chromaText(details) ?? UNKNOWN),
    row('HDR base', (details) => named(BASES, details?.compatibleBase)),
    row('HDR10+', (details) => presence(details?.hdr10Plus)),
  ]
  if ([source, output].some((format) => format.details?.dolbyVision.presence === 'PRESENT')) {
    rows.push(
      row('Dolby Vision profile', dolbyVisionRowText),
      row('Enhancement layer', (details) => {
        if (details?.dolbyVision.presence === 'ABSENT') return 'None'
        return named(
          { NONE: 'None', MEL: 'MEL', FEL: 'FEL' },
          details?.dolbyVision.enhancementLayer,
        )
      }),
    )
  }
  if (source.details?.masteringDisplay || output.details?.masteringDisplay) {
    rows.push(row('Mastering display', mastering))
  }
  if (source.details?.contentLightLevel || output.details?.contentLightLevel) {
    rows.push(row('MaxCLL', (details) => light(details?.contentLightLevel?.maxContentLightLevel)))
    rows.push(
      row('MaxFALL', (details) => light(details?.contentLightLevel?.maxFrameAverageLightLevel)),
    )
  }
  if (output.details?.bitstreamRewrites.length) {
    rows.push(
      row('Bitstream changes', (details) =>
        details?.bitstreamRewrites.length
          ? details.bitstreamRewrites.map((rewrite) => named(REWRITES, rewrite)).join('; ')
          : 'None',
      ),
    )
  }
  return rows
}
