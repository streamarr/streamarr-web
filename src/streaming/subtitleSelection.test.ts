import { describe, expect, it } from 'vitest'
import type { SubtitleMode } from '../graphql/generated/graphql'
import {
  showsExtractedSubtitles,
  type SubtitleChoice,
  subtitleSelection,
} from './subtitleSelection'
import type { SubtitleOption } from './trackSources'

// A rendition whose NAME is its label unless `name` says otherwise.
function rendition(
  overrides: Partial<SubtitleOption> & Pick<SubtitleOption, 'id' | 'label'>,
): SubtitleOption {
  return { name: overrides.label, forced: false, sdh: false, ...overrides }
}

const ENGLISH = rendition({ id: 0, label: 'English', language: 'en' })
const ENGLISH_FORCED = rendition({ id: 1, label: 'English Forced', language: 'en', forced: true })
const FRENCH_FORCED = rendition({ id: 2, label: 'French Forced', language: 'fr', forced: true })
const RENDITIONS = [ENGLISH, ENGLISH_FORCED, FRENCH_FORCED]

const UNPICKED: SubtitleChoice = { kind: 'unpicked' }
const OFF: SubtitleChoice = { kind: 'off' }

function picked({ label, name, language, forced, sdh }: SubtitleOption): SubtitleChoice {
  return { kind: 'rendition', rendition: { label, name, language, forced, sdh } }
}

const FORCED_ONLY = { shown: ENGLISH_FORCED.id, marked: null }
const NOTHING = { shown: null, marked: null }

describe('subtitleSelection', () => {
  it('shouldTurnOnTheRenditionTheStreamSessionNamesWhenTheViewerPickedNothing', () => {
    expect(
      subtitleSelection({
        renditions: RENDITIONS,
        mode: 'ALWAYS',
        audioLanguage: 'en',
        choice: UNPICKED,
        startingRendition: { name: 'English', language: 'en' },
      }),
    ).toEqual({ shown: ENGLISH.id, marked: ENGLISH.id })
  })

  it('shouldFindTheRenditionTheStreamSessionNamesByItsNameWhenItsLabelDiffers', () => {
    const namedEn = rendition({ id: 3, label: 'English', name: 'en', language: 'en' })

    expect(
      subtitleSelection({
        renditions: [ENGLISH_FORCED, namedEn],
        mode: 'ALWAYS',
        audioLanguage: 'en',
        choice: UNPICKED,
        startingRendition: { name: 'en', language: 'en' },
      }),
    ).toEqual({ shown: namedEn.id, marked: namedEn.id })
  })

  it('shouldFindThePickedRenditionByItsNameAmongRenditionsWithTheSameLabel', () => {
    const namedEn = rendition({ id: 3, label: 'English', name: 'en', language: 'en' })

    expect(
      subtitleSelection({
        renditions: [namedEn, ENGLISH],
        mode: 'FORCED',
        audioLanguage: 'en',
        choice: picked(ENGLISH),
      }),
    ).toEqual({ shown: ENGLISH.id, marked: ENGLISH.id })
  })

  it('shouldApplyTheForcedRuleWhenTheStreamSessionNamesARenditionItDoesNotList', () => {
    expect(
      subtitleSelection({
        renditions: RENDITIONS,
        mode: 'FORCED',
        audioLanguage: 'en',
        choice: UNPICKED,
        startingRendition: { name: 'English', language: 'de' },
      }),
    ).toEqual(FORCED_ONLY)
  })

  it.each<{ mode: SubtitleMode; choice: SubtitleChoice }>([
    { mode: 'FORCED', choice: UNPICKED },
    { mode: 'ALWAYS', choice: UNPICKED },
    { mode: 'FORCED', choice: OFF },
    { mode: 'ALWAYS', choice: OFF },
  ])(
    'shouldShowTheForcedRenditionInTheAudiosLanguageWhileNoFullSubtitleIsOn $mode $choice.kind',
    ({ mode, choice }) => {
      expect(
        subtitleSelection({ renditions: RENDITIONS, mode, audioLanguage: 'fr', choice }),
      ).toEqual({ shown: FRENCH_FORCED.id, marked: null })
    },
  )

  it.each<SubtitleChoice>([UNPICKED, OFF])(
    'shouldShowNoForcedRenditionUnderTheModeOff $kind',
    (choice) => {
      expect(
        subtitleSelection({ renditions: RENDITIONS, mode: 'OFF', audioLanguage: 'en', choice }),
      ).toEqual(NOTHING)
    },
  )

  it('shouldShowNoForcedRenditionWhileTheModeIsUnknown', () => {
    expect(
      subtitleSelection({ renditions: RENDITIONS, audioLanguage: 'en', choice: UNPICKED }),
    ).toEqual(NOTHING)
  })

  it('shouldShowNoForcedRenditionWhenNoneIsInTheAudiosLanguage', () => {
    expect(
      subtitleSelection({
        renditions: RENDITIONS,
        mode: 'FORCED',
        audioLanguage: 'de',
        choice: UNPICKED,
      }),
    ).toEqual(NOTHING)
  })

  it.each([
    { audio: 'qaa', forced: 'qaa' },
    { audio: undefined, forced: undefined },
    { audio: 'und', forced: 'und' },
  ])('shouldMatchNoForcedRenditionWhenTheAudiosCodeNamesNoLanguage $audio', ({ audio, forced }) => {
    const untabled = rendition({ id: 0, label: 'Forced', language: forced, forced: true })

    expect(
      subtitleSelection({
        renditions: [untabled],
        mode: 'FORCED',
        audioLanguage: audio,
        choice: UNPICKED,
      }),
    ).toEqual(NOTHING)
  })

  it.each([
    { audio: 'eng', forced: 'en' },
    { audio: 'en', forced: 'eng' },
    { audio: 'en-US', forced: 'en' },
    { audio: 'en', forced: 'en-US' },
    { audio: 'eng', forced: 'en-US' },
  ])('shouldMatchTheAudiosLanguageWhateverCodeNamesIt $audio $forced', ({ audio, forced }) => {
    const forcedRendition = rendition({ id: 4, label: 'Forced', language: forced, forced: true })

    expect(
      subtitleSelection({
        renditions: [ENGLISH, forcedRendition],
        mode: 'FORCED',
        audioLanguage: audio,
        choice: UNPICKED,
      }),
    ).toEqual({ shown: 4, marked: null })
  })

  it.each<SubtitleMode>(['OFF', 'FORCED', 'ALWAYS'])(
    'shouldKeepTheFullRenditionTheViewerPickedWhateverTheMode %s',
    (mode) => {
      expect(
        subtitleSelection({
          renditions: RENDITIONS,
          mode,
          audioLanguage: 'fr',
          choice: picked(ENGLISH),
          startingRendition: { name: 'French Forced', language: 'fr' },
        }),
      ).toEqual({ shown: ENGLISH.id, marked: ENGLISH.id })
    },
  )

  it('shouldMarkAForcedRenditionTheViewerPickedAndKeepItWhateverTheAudio', () => {
    expect(
      subtitleSelection({
        renditions: RENDITIONS,
        mode: 'FORCED',
        audioLanguage: 'en',
        choice: picked(FRENCH_FORCED),
      }),
    ).toEqual({ shown: FRENCH_FORCED.id, marked: FRENCH_FORCED.id })
  })

  it('shouldApplyTheForcedRuleInPlaceOfTheStartingRenditionAfterTheViewerPickedOff', () => {
    expect(
      subtitleSelection({
        renditions: RENDITIONS,
        mode: 'ALWAYS',
        audioLanguage: 'en',
        choice: OFF,
        startingRendition: { name: 'English', language: 'en' },
      }),
    ).toEqual(FORCED_ONLY)
  })

  it('shouldFindThePickedRenditionAgainByItsLanguageAndItsForcedAndSdhCharacteristics', () => {
    const replacement = [
      rendition({ id: 0, label: 'English Forced', language: 'en', forced: true }),
      rendition({ id: 1, label: 'English', language: 'en' }),
      rendition({ id: 2, label: 'English CC', language: 'en-GB', sdh: true }),
    ]
    const sdh = rendition({ id: 7, label: 'English SDH', language: 'eng', sdh: true })

    expect(
      subtitleSelection({
        renditions: replacement,
        mode: 'FORCED',
        audioLanguage: 'en',
        choice: picked(sdh),
      }),
    ).toEqual({ shown: 2, marked: 2 })
  })

  it('shouldFindThePickedRenditionByItsNameAmongRenditionsOfOneLanguageAndKind', () => {
    const commentary = rendition({ id: 1, label: 'English Commentary', language: 'en' })

    expect(
      subtitleSelection({
        renditions: [ENGLISH, commentary],
        mode: 'FORCED',
        audioLanguage: 'en',
        choice: picked(commentary),
      }),
    ).toEqual({ shown: 1, marked: 1 })
  })

  it.each([
    { pickedLanguage: 'qaa', listedLanguage: 'qab', expected: FORCED_ONLY },
    { pickedLanguage: 'qaa', listedLanguage: 'qaa', expected: { shown: 3, marked: 3 } },
  ])(
    'shouldFindAPickedRenditionWithACodeOutsideTheLanguageTableOnlyByTheSameCode $listedLanguage',
    ({ pickedLanguage, listedLanguage, expected }) => {
      const listed = rendition({ id: 3, label: 'Commentary', language: listedLanguage })

      expect(
        subtitleSelection({
          renditions: [...RENDITIONS, listed],
          mode: 'FORCED',
          audioLanguage: 'en',
          choice: picked({ ...listed, language: pickedLanguage }),
        }),
      ).toEqual(expected)
    },
  )

  it('shouldApplyTheForcedRuleWhenThePickedRenditionIsNotListed', () => {
    const german = rendition({ id: 5, label: 'Deutsch', language: 'de' })

    expect(
      subtitleSelection({
        renditions: RENDITIONS,
        mode: 'FORCED',
        audioLanguage: 'en',
        choice: picked(german),
      }),
    ).toEqual(FORCED_ONLY)
  })
})

describe('showsExtractedSubtitles', () => {
  const FULL_ENGLISH = { forced: false, language: 'en' }
  const FORCED_ENGLISH = { forced: true, language: 'en' }
  const FORCED_FRENCH = { forced: true, language: 'fr' }

  it('shouldShowTheExtractedSubtitlesWhenTheModeIsAlways', () => {
    expect(
      showsExtractedSubtitles({
        tracks: [FULL_ENGLISH],
        mode: 'ALWAYS',
        audioLanguage: 'fre',
        choice: UNPICKED,
      }),
    ).toBe(true)
  })

  it('shouldShowTheExtractedSubtitlesWhenAForcedTrackIsInThePlayingAudiosLanguage', () => {
    expect(
      showsExtractedSubtitles({
        tracks: [FULL_ENGLISH, FORCED_ENGLISH],
        mode: 'FORCED',
        audioLanguage: 'eng',
        choice: UNPICKED,
      }),
    ).toBe(true)
  })

  it('shouldShowNoExtractedSubtitlesWhenNoForcedTrackIsInThePlayingAudiosLanguage', () => {
    expect(
      showsExtractedSubtitles({
        tracks: [FULL_ENGLISH, FORCED_FRENCH],
        mode: 'FORCED',
        audioLanguage: 'eng',
        choice: UNPICKED,
      }),
    ).toBe(false)
  })

  it.each<SubtitleMode | undefined>(['OFF', undefined])(
    'shouldShowNoExtractedSubtitlesWhenTheModeIs %s',
    (mode) => {
      expect(
        showsExtractedSubtitles({
          tracks: [FULL_ENGLISH, FORCED_ENGLISH],
          mode,
          audioLanguage: 'eng',
          choice: UNPICKED,
        }),
      ).toBe(false)
    },
  )

  it('shouldShowTheExtractedSubtitlesWhenTheViewerPickedARendition', () => {
    expect(
      showsExtractedSubtitles({
        tracks: [FULL_ENGLISH],
        mode: 'OFF',
        audioLanguage: 'eng',
        choice: picked(ENGLISH),
      }),
    ).toBe(true)
  })

  it('shouldShowNoExtractedSubtitlesWhenTheViewerPickedOff', () => {
    expect(
      showsExtractedSubtitles({
        tracks: [FULL_ENGLISH, FORCED_ENGLISH],
        mode: 'ALWAYS',
        audioLanguage: 'eng',
        choice: OFF,
      }),
    ).toBe(false)
  })
})
