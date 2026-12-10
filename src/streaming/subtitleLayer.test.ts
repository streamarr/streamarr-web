import { describe, expect, it } from 'vitest'
import type { OriginalDocumentFormat } from '../graphql/generated/graphql'
import { playerSubtitles, type SubtitleTrack } from './subtitleLayer'
import type { SubtitleOption } from './trackSources'

const ASS_ONLY: readonly OriginalDocumentFormat[] = ['ASS']
const NO_LAYER: readonly OriginalDocumentFormat[] = []

function rendition(
  overrides: Partial<SubtitleOption> & Pick<SubtitleOption, 'id' | 'name'>,
): SubtitleOption {
  return { label: overrides.name, forced: false, sdh: false, ...overrides }
}

function track(
  overrides: Partial<SubtitleTrack> & Pick<SubtitleTrack, 'name'>,
  format?: OriginalDocumentFormat,
): SubtitleTrack {
  const url = `/api/stream/sess-1/subtitles/${overrides.name}/original?t=playback-token`
  return {
    position: 0,
    language: 'en',
    forced: false,
    originalDocument: format ? { format, url } : null,
    ...overrides,
  }
}

const DIALOGUE = track({ name: 'English' }, 'SUBRIP')
const SIGNS = track({ name: 'Signs' }, 'ASS')
const SIGNS_FORCED = track({ name: 'Signs', forced: true }, 'ASS')
const MOV_TEXT = track({ name: 'Commentary' })

const DIALOGUE_RENDITION = rendition({ id: 0, name: 'English', language: 'en' })
const SIGNS_RENDITION = rendition({ id: 1, name: 'Signs', language: 'en' })
const SIGNS_FORCED_RENDITION = rendition({ id: 2, name: 'Signs', language: 'en', forced: true })
const MOV_TEXT_RENDITION = rendition({ id: 3, name: 'Commentary', language: 'en' })

function layerDocument({ originalDocument }: SubtitleTrack) {
  return { by: 'layer', documentUrl: originalDocument?.url }
}

describe('playerSubtitles', () => {
  it('shouldDrawATrackInTheLayerWhenTheLayerDrawsTheFormatOfItsOriginalDocument', () => {
    expect(
      playerSubtitles({
        renditions: [DIALOGUE_RENDITION, SIGNS_RENDITION],
        tracks: [DIALOGUE, SIGNS],
        layerFormats: ASS_ONLY,
      }),
    ).toEqual([
      { option: DIALOGUE_RENDITION, showing: { by: 'rendition', rendition: 0 } },
      { option: SIGNS_RENDITION, showing: layerDocument(SIGNS) },
    ])
  })

  it('shouldShowTheRenditionOfATrackWithoutAnOriginalDocument', () => {
    expect(
      playerSubtitles({
        renditions: [MOV_TEXT_RENDITION],
        tracks: [MOV_TEXT],
        layerFormats: ['ASS', 'SUBRIP'],
      }),
    ).toEqual([{ option: MOV_TEXT_RENDITION, showing: { by: 'rendition', rendition: 3 } }])
  })

  it('shouldShowEveryTrackByItsRenditionWhenThePlayerHasNoLayer', () => {
    expect(
      playerSubtitles({
        renditions: [DIALOGUE_RENDITION, SIGNS_RENDITION],
        tracks: [DIALOGUE, SIGNS],
        layerFormats: NO_LAYER,
      }),
    ).toEqual([
      { option: DIALOGUE_RENDITION, showing: { by: 'rendition', rendition: 0 } },
      { option: SIGNS_RENDITION, showing: { by: 'rendition', rendition: 1 } },
    ])
  })

  it('shouldTellTwoTracksOfOneNameApartByWhetherTheyAreForced', () => {
    const signsFull = track({ name: 'Signs' }, 'SUBRIP')

    expect(
      playerSubtitles({
        renditions: [SIGNS_RENDITION, SIGNS_FORCED_RENDITION],
        tracks: [signsFull, SIGNS_FORCED],
        layerFormats: ASS_ONLY,
      }),
    ).toEqual([
      { option: SIGNS_RENDITION, showing: { by: 'rendition', rendition: 1 } },
      { option: SIGNS_FORCED_RENDITION, showing: layerDocument(SIGNS_FORCED) },
    ])
  })

  it('shouldTellTwoTracksOfOneNameApartByLanguage', () => {
    const french = rendition({ id: 0, name: 'Signs', language: 'fr' })

    expect(
      playerSubtitles({
        renditions: [french, SIGNS_RENDITION],
        tracks: [track({ name: 'Signs', language: 'fr' }, 'SUBRIP'), SIGNS],
        layerFormats: ASS_ONLY,
      }),
    ).toEqual([
      { option: french, showing: { by: 'rendition', rendition: 0 } },
      { option: SIGNS_RENDITION, showing: layerDocument(SIGNS) },
    ])
  })

  it('shouldMatchATrackWithoutALanguageToTheRenditionWithoutOne', () => {
    const untagged = rendition({ id: 0, name: 'Signs' })
    const untaggedTrack = track({ name: 'Signs', language: null }, 'ASS')

    expect(
      playerSubtitles({ renditions: [untagged], tracks: [untaggedTrack], layerFormats: ASS_ONLY }),
    ).toEqual([{ option: untagged, showing: layerDocument(untaggedTrack) }])
  })

  it('shouldFindTheRenditionOfATrackByItsNameWhenItsLabelNamesItsLanguage', () => {
    const named = rendition({ id: 0, name: 'en', label: 'English', language: 'en' })
    const namedTrack = track({ name: 'en' }, 'ASS')

    expect(
      playerSubtitles({ renditions: [named], tracks: [namedTrack], layerFormats: ASS_ONLY }),
    ).toEqual([{ option: named, showing: layerDocument(namedTrack) }])
  })

  it('shouldShowARenditionThatNoTrackOfTheStreamSessionMatchesByItself', () => {
    expect(
      playerSubtitles({ renditions: [SIGNS_RENDITION], tracks: [], layerFormats: ASS_ONLY }),
    ).toEqual([{ option: SIGNS_RENDITION, showing: { by: 'rendition', rendition: 1 } }])
  })

  it('shouldOfferATrackThatOnlyTheLayerShowsAfterEveryRendition', () => {
    const elementTrack = rendition({ id: 0, name: 'Commentary', language: 'en' })

    expect(
      playerSubtitles({
        renditions: [elementTrack],
        tracks: [DIALOGUE, SIGNS_FORCED],
        layerFormats: ASS_ONLY,
      }),
    ).toEqual([
      { option: elementTrack, showing: { by: 'rendition', rendition: 0 } },
      {
        option: { id: 1, name: 'Signs', label: 'Signs', language: 'en', forced: true, sdh: false },
        showing: layerDocument(SIGNS_FORCED),
      },
    ])
  })

  it('shouldOfferATrackWithoutALanguageThatOnlyTheLayerShowsWithoutOne', () => {
    const untagged = track({ name: 'Signs', language: null }, 'ASS')

    expect(playerSubtitles({ renditions: [], tracks: [untagged], layerFormats: ASS_ONLY })).toEqual(
      [
        {
          option: {
            id: 0,
            name: 'Signs',
            label: 'Signs',
            language: undefined,
            forced: false,
            sdh: false,
          },
          showing: layerDocument(untagged),
        },
      ],
    )
  })

  it('shouldLabelATrackThatOnlyTheLayerShowsByItsLanguageWhenItsNameIsItsLanguageCode', () => {
    const named = track({ name: 'en' }, 'ASS')

    expect(playerSubtitles({ renditions: [], tracks: [named], layerFormats: ASS_ONLY })).toEqual([
      {
        option: { id: 0, name: 'en', label: 'English', language: 'en', forced: false, sdh: false },
        showing: layerDocument(named),
      },
    ])
  })

  it('shouldOfferNoTrackThatNeitherARenditionNorTheLayerShows', () => {
    expect(
      playerSubtitles({ renditions: [], tracks: [DIALOGUE, MOV_TEXT], layerFormats: ASS_ONLY }),
    ).toEqual([])
  })
})
