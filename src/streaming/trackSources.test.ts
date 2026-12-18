import Hls from 'hls.js'
import { describe, expect, it, vi } from 'vitest'
import {
  type FakeAudioTrack,
  type FakeTextTrack,
  giveElementTracks,
  listTracks,
  scriptTextTracks,
} from '../test/mediaTracks'
import type { HlsRenditionCues } from './renditionCueTracks'
import {
  type HlsTracks,
  NO_TRACKS,
  hlsTrackSource,
  listedAudioTrackSource,
  nativeTrackSource,
  replacementAudioTrackSource,
} from './trackSources'

const HLS_TRACK_EVENTS = [
  Hls.Events.AUDIO_TRACKS_UPDATED,
  Hls.Events.AUDIO_TRACK_SWITCHING,
  Hls.Events.AUDIO_TRACK_SWITCHED,
  Hls.Events.SUBTITLE_TRACKS_UPDATED,
  Hls.Events.SUBTITLE_TRACK_SWITCH,
]

type FakeHls = HlsTracks & HlsRenditionCues & { emit: (event: string, data?: object) => void }

type Listener = (event: string, data: never) => void

const createDeadline = () => ({ end: vi.fn() })

const STAYS_ATTACHED = new AbortController().signal

// The CHARACTERISTICS of an SDH rendition, as the server writes them.
const SDH =
  'public.accessibility.transcribes-spoken-dialog,public.accessibility.describes-music-and-sound'

// As hls.js parses an EXT-X-MEDIA tag: a rendition without a NAME takes its LANGUAGE as its name.
function parsedRendition({ NAME, LANGUAGE }: { NAME?: string; LANGUAGE?: string }) {
  return { name: NAME || LANGUAGE || '', lang: LANGUAGE }
}

function fakeHls(
  tracks: Partial<
    Pick<HlsTracks, 'audioTracks' | 'audioTrack' | 'subtitleTracks' | 'subtitleTrack'> &
      Pick<HlsRenditionCues, 'media'>
  >,
): FakeHls {
  const listeners = new Map<string, Set<Listener>>()
  return {
    audioTracks: [],
    audioTrack: -1,
    subtitleTracks: [],
    subtitleTrack: -1,
    media: null,
    ...tracks,
    on: (event: string, listener: Listener) => {
      listeners.set(event, (listeners.get(event) ?? new Set()).add(listener))
    },
    off: (event: string, listener: Listener) => {
      listeners.get(event)?.delete(listener)
    },
    emit: (event, data) =>
      listeners.get(event)?.forEach((listener) => listener(event, data as never)),
  }
}

describe('hlsTrackSource', () => {
  it('shouldListTheStreamsAudioAndSubtitleTracksByName', () => {
    const source = hlsTrackSource({
      hls: fakeHls({
        audioTracks: [
          { name: 'English', lang: 'en' },
          { name: 'Commentary', lang: 'en' },
        ],
        audioTrack: 1,
        subtitleTracks: [{ name: 'English (SDH)', lang: 'en' }],
      }),
      createDeadline,
    })

    expect(source.read()).toEqual({
      audio: {
        options: [
          { id: 0, label: 'English', language: 'en' },
          { id: 1, label: 'Commentary', language: 'en' },
        ],
        selected: 1,
      },
      subtitles: {
        options: [
          {
            id: 0,
            label: 'English (SDH)',
            name: 'English (SDH)',
            language: 'en',
            forced: false,
            sdh: false,
          },
        ],
        selected: null,
      },
    })
  })

  it('shouldReportEachRenditionsLanguageAndWhetherItIsForcedOrSdh', () => {
    const source = hlsTrackSource({
      hls: fakeHls({
        subtitleTracks: [
          { name: 'English', lang: 'en', forced: false },
          { name: 'English Forced', lang: 'en', forced: true },
          { name: 'English CC', lang: 'en-US', forced: false, characteristics: SDH },
          { name: 'Signs', lang: 'eng', forced: false, characteristics: 'public.easy-to-read' },
          { name: 'Unknown', forced: true },
        ],
      }),
      createDeadline,
    })

    expect(source.read().subtitles.options).toEqual([
      { id: 0, label: 'English', name: 'English', language: 'en', forced: false, sdh: false },
      {
        id: 1,
        label: 'English Forced',
        name: 'English Forced',
        language: 'en',
        forced: true,
        sdh: false,
      },
      {
        id: 2,
        label: 'English CC',
        name: 'English CC',
        language: 'en-US',
        forced: false,
        sdh: true,
      },
      { id: 3, label: 'Signs', name: 'Signs', language: 'eng', forced: false, sdh: false },
      { id: 4, label: 'Unknown', name: 'Unknown', language: undefined, forced: true, sdh: false },
    ])
  })

  it('shouldKeepTheNameOfARenditionNamedAfterItsLanguageCodeWhileItsLabelNamesTheLanguage', () => {
    const source = hlsTrackSource({
      hls: fakeHls({ subtitleTracks: [{ name: 'en', lang: 'en' }] }),
      createDeadline,
    })

    expect(source.read().subtitles.options).toEqual([
      { id: 0, label: 'English', name: 'en', language: 'en', forced: false, sdh: false },
    ])
  })

  it('shouldTurnOffEveryRenditionThatHlsTurnsOnByItself', () => {
    const hls = fakeHls({ subtitleTracks: [{ name: 'English' }, { name: 'English Forced' }] })
    hlsTrackSource({ hls, createDeadline })

    hls.subtitleTrack = 1
    hls.emit(Hls.Events.SUBTITLE_TRACK_SWITCH)
    expect(hls.subtitleTrack).toBe(-1)

    hls.subtitleTrack = 0
    hls.emit(Hls.Events.SUBTITLE_TRACKS_UPDATED)
    expect(hls.subtitleTrack).toBe(-1)
  })

  it('shouldKeepHlsOnTheRenditionTheSourceWasLastAskedFor', () => {
    const hls = fakeHls({ subtitleTracks: [{ name: 'English' }, { name: 'English Forced' }] })
    const source = hlsTrackSource({ hls, createDeadline })

    source.selectSubtitles(0)
    hls.subtitleTrack = 1
    hls.emit(Hls.Events.SUBTITLE_TRACK_SWITCH)
    expect(hls.subtitleTrack).toBe(0)

    source.selectSubtitles(null)
    hls.subtitleTrack = 0
    hls.emit(Hls.Events.SUBTITLE_TRACKS_UPDATED)
    expect(hls.subtitleTrack).toBe(-1)
  })

  describe('when hls.js parses the cues of a subtitle rendition', () => {
    const HELLO = { startTime: 0, endTime: 6, text: 'Hello' }

    function shownCues(media: ReturnType<typeof scriptTextTracks>) {
      return media.added
        .filter((track) => track.mode === 'showing')
        .map(({ label, cues }) => ({ label, cues: cues.map(({ text }) => text) }))
    }

    it('shouldShowTheCuesOfTheChosenRenditionUntilSubtitlesAreTurnedOff', () => {
      const media = scriptTextTracks()
      const hls = fakeHls({ media, subtitleTracks: [{ name: 'English', lang: 'en' }] })
      const source = hlsTrackSource({ hls, createDeadline })

      source.selectSubtitles(0)
      hls.emit(Hls.Events.SUBTITLE_TRACK_SWITCH)
      hls.emit(Hls.Events.CUES_PARSED, { cues: [HELLO], subtitleTrack: hls.subtitleTracks[0] })
      expect(shownCues(media)).toEqual([{ label: 'English', cues: ['Hello'] }])

      source.selectSubtitles(null)
      hls.emit(Hls.Events.SUBTITLE_TRACK_SWITCH)
      expect(shownCues(media)).toEqual([])
    })

    it('shouldShowNoRenditionThatHlsTurnsOnByItself', () => {
      const media = scriptTextTracks()
      const hls = fakeHls({ media, subtitleTracks: [{ name: 'English Forced', lang: 'en' }] })
      hlsTrackSource({ hls, createDeadline })

      hls.subtitleTrack = 0
      hls.emit(Hls.Events.SUBTITLE_TRACK_SWITCH)

      expect(shownCues(media)).toEqual([])
    })
  })

  it('shouldNameAnUnnamedTrackByItsLanguageThenByItsPlace', () => {
    const source = hlsTrackSource({
      hls: fakeHls({
        audioTracks: [
          parsedRendition({ LANGUAGE: 'fr' }),
          parsedRendition({}),
          parsedRendition({ LANGUAGE: 'not a language' }),
        ],
      }),
      createDeadline,
    })

    expect(source.read().audio.options.map((option) => option.label)).toEqual([
      'French',
      'Track 2',
      'Track 3',
    ])
    expect(source.read().audio.options.map((option) => option.language)).toEqual([
      'fr',
      undefined,
      'not a language',
    ])
  })

  it('shouldReadTheSameTracksUntilTheyChange', () => {
    const hls = fakeHls({ audioTracks: [{ name: 'English' }, { name: 'Deutsch' }], audioTrack: 0 })
    const source = hlsTrackSource({ hls, createDeadline })
    const first = source.read()

    expect(source.read()).toBe(first)
    hls.audioTrack = 1
    expect(source.read()).not.toBe(first)
    expect(source.read().audio.selected).toBe(1)
  })

  it('shouldAnnounceEachTrackChangeUntilUnsubscribed', () => {
    const hls = fakeHls({})
    const onChange = vi.fn()
    const unsubscribe = hlsTrackSource({ hls, createDeadline }).subscribe(onChange)

    HLS_TRACK_EVENTS.forEach((event) => hls.emit(event))
    expect(onChange).toHaveBeenCalledTimes(HLS_TRACK_EVENTS.length)

    unsubscribe()
    HLS_TRACK_EVENTS.forEach((event) => hls.emit(event))
    expect(onChange).toHaveBeenCalledTimes(HLS_TRACK_EVENTS.length)
  })

  it('shouldSwitchTheStreamsTracksThroughHls', async () => {
    const hls = fakeHls({
      audioTracks: [{ name: 'English' }, { name: 'Deutsch' }],
      audioTrack: 0,
      subtitleTracks: [{ name: 'English' }],
    })
    const source = hlsTrackSource({ hls, createDeadline })

    await expect(source.selectAudio(1)).resolves.toBe(true)
    await expect(source.selectAudio(1)).resolves.toBe(false)
    source.selectSubtitles(0)
    expect([hls.audioTrack, hls.subtitleTrack]).toEqual([1, 0])

    source.selectSubtitles(null)
    expect(hls.subtitleTrack).toBe(-1)
  })

  describe('when the chosen subtitle rendition cannot load', () => {
    const englishAndForced = () =>
      fakeHls({ subtitleTracks: [{ name: 'English' }, { name: 'English Forced' }] })

    it('shouldTurnHlsAwayFromTheRenditionWhileReadingItAsTheChosenOne', () => {
      const hls = englishAndForced()
      const source = hlsTrackSource({ hls, createDeadline })
      source.selectSubtitles(0)

      expect(source.stopFailedSubtitles(0)).toBe(true)
      expect(hls.subtitleTrack).toBe(-1)
      expect(source.read().subtitles.selected).toBe(0)

      hls.subtitleTrack = 0
      hls.emit(Hls.Events.SUBTITLE_TRACK_SWITCH)
      expect(hls.subtitleTrack).toBe(-1)
      expect(source.stopFailedSubtitles(0)).toBe(false)
    })

    it('shouldLoadTheRenditionAgainWhenItIsChosenAgain', () => {
      const hls = englishAndForced()
      const source = hlsTrackSource({ hls, createDeadline })
      source.selectSubtitles(0)
      source.stopFailedSubtitles(0)

      source.selectSubtitles(0)

      expect(hls.subtitleTrack).toBe(0)
      expect(source.read().subtitles.selected).toBe(0)
      expect(source.stopFailedSubtitles(0)).toBe(true)
    })

    it('shouldLeaveHlsOnTheChosenSubtitlesWhenAnotherRenditionCannotLoad', () => {
      const hls = englishAndForced()
      const source = hlsTrackSource({ hls, createDeadline })
      source.selectSubtitles(0)
      source.selectSubtitles(1)

      expect(source.stopFailedSubtitles(0)).toBe(false)
      expect(hls.subtitleTrack).toBe(1)

      source.selectSubtitles(null)
      expect(source.stopFailedSubtitles(1)).toBe(false)
      expect(source.read().subtitles.selected).toBeNull()
    })
  })

  describe('when the stream starts on an audio track of the file', () => {
    const TWO_RENDITIONS = [{ name: 'English' }, { name: 'French' }]

    function listRenditions(hls: FakeHls, renditions: HlsTracks['audioTracks']) {
      Object.assign(hls, { audioTracks: renditions, audioTrack: 0 })
      hls.emit(Hls.Events.AUDIO_TRACKS_UPDATED)
    }

    const FRENCH_OF_TWO = { position: 1, fileTrackCount: 2, replacementPositions: [] }

    it('shouldStartOnTheRenditionAtTheTracksPositionOnceHlsListsARenditionPerTrack', () => {
      const hls = fakeHls({})
      hlsTrackSource({ hls, createDeadline, startingAudio: FRENCH_OF_TWO })

      hls.emit(Hls.Events.AUDIO_TRACKS_UPDATED)
      listRenditions(hls, TWO_RENDITIONS)

      expect(hls.audioTrack).toBe(1)
    })

    it.each([
      { case: 'Later', position: 1, replacementPositions: [2] },
      { case: 'Earlier', position: 2, replacementPositions: [0] },
    ])(
      'shouldStartOnTheRenditionOfTheTrackWhenAnotherTrackOfTheFileIsAReplacementAudioTrack(that track: $case)',
      ({ position, replacementPositions }) => {
        const hls = fakeHls({})
        hlsTrackSource({
          hls,
          createDeadline,
          startingAudio: { position, fileTrackCount: 3, replacementPositions },
        })

        listRenditions(hls, TWO_RENDITIONS)

        expect(hls.audioTrack).toBe(1)
      },
    )

    it.each([
      {
        case: 'ListsFewerRenditionsThanTheFileHasTracksBesideItsReplacementAudioTracks',
        position: 1,
        fileTrackCount: 3,
        replacementPositions: [],
      },
      {
        case: 'ListsNoRenditionAtTheTracksPosition',
        position: 2,
        fileTrackCount: 2,
        replacementPositions: [],
      },
      {
        case: 'PlaysTheTrackAsAReplacementAudioTrack',
        position: 1,
        fileTrackCount: 3,
        replacementPositions: [1],
      },
    ])(
      'shouldStartOnThePlaylistsRenditionWhenHls$case',
      ({ position, fileTrackCount, replacementPositions }) => {
        const hls = fakeHls({})
        hlsTrackSource({
          hls,
          createDeadline,
          startingAudio: { position, fileTrackCount, replacementPositions },
        })

        listRenditions(hls, TWO_RENDITIONS)

        expect(hls.audioTrack).toBe(0)
      },
    )

    it('shouldKeepTheViewersPickMadeBeforeHlsListsTheRenditions', async () => {
      const hls = fakeHls({})
      const source = hlsTrackSource({ hls, createDeadline, startingAudio: FRENCH_OF_TWO })
      await source.selectAudio(0)

      listRenditions(hls, TWO_RENDITIONS)

      expect(hls.audioTrack).toBe(0)
    })

    it('shouldStartOnTheTrackOnlyOnceWhenHlsListsTheRenditionsAgain', () => {
      const hls = fakeHls({})
      hlsTrackSource({ hls, createDeadline, startingAudio: FRENCH_OF_TWO })
      listRenditions(hls, TWO_RENDITIONS)

      listRenditions(hls, TWO_RENDITIONS)

      expect(hls.audioTrack).toBe(0)
    })
  })
})

describe('nativeTrackSource', () => {
  function forcedTrack(overrides: Partial<FakeTextTrack> = {}): FakeTextTrack {
    return {
      kind: 'forced',
      label: 'English Forced',
      language: 'en',
      mode: 'disabled',
      ...overrides,
    }
  }

  function englishTrack(): FakeTextTrack {
    return { kind: 'subtitles', label: 'English', language: 'en', mode: 'disabled' }
  }

  it('shouldListTheElementsAudioTracksAndItsSubtitleAndCaptionTracks', () => {
    const video = document.createElement('video')
    giveElementTracks(video, {
      audio: [
        { label: 'English', language: 'en', enabled: false },
        { label: '', language: 'de', enabled: true },
      ],
      text: [
        { kind: 'subtitles', label: 'English', language: 'en', mode: 'disabled' },
        { kind: 'metadata', label: '', language: '', mode: 'hidden' },
        { kind: 'captions', label: 'English (SDH)', language: 'en', mode: 'showing' },
      ],
    })

    expect(nativeTrackSource(video, STAYS_ATTACHED).read()).toEqual({
      audio: {
        options: [
          { id: 0, label: 'English', language: 'en' },
          { id: 1, label: 'German', language: 'de' },
        ],
        selected: 1,
      },
      subtitles: {
        options: [
          { id: 0, label: 'English', name: 'English', language: 'en', forced: false, sdh: false },
          {
            id: 1,
            label: 'English (SDH)',
            name: 'English (SDH)',
            language: 'en',
            forced: false,
            sdh: true,
          },
        ],
        selected: 1,
      },
    })
  })

  it('shouldListATrackOfForcedSubtitlesAsAForcedSubtitleAndTurnItOffWhenWebKitShowsIt', () => {
    const video = document.createElement('video')
    const forced: FakeTextTrack = {
      kind: 'forced',
      label: 'English Forced',
      language: 'en',
      mode: 'showing',
    }
    giveElementTracks(video, {
      text: [{ kind: 'subtitles', label: 'English', language: 'en', mode: 'disabled' }, forced],
    })
    const source = nativeTrackSource(video, STAYS_ATTACHED)

    expect(source.read().subtitles).toEqual({
      options: [
        { id: 0, label: 'English', name: 'English', language: 'en', forced: false, sdh: false },
        {
          id: 1,
          label: 'English Forced',
          name: 'English Forced',
          language: 'en',
          forced: true,
          sdh: false,
        },
      ],
      selected: 1,
    })

    source.selectSubtitles(null)
    expect(forced.mode).toBe('disabled')
  })

  it('shouldTurnOffATrackThatWebKitShowsByItselfWhenItListsTheTrack', () => {
    const video = document.createElement('video')
    const { textTracks } = giveElementTracks(video, {})
    nativeTrackSource(video, STAYS_ATTACHED).selectSubtitles(null)
    const forced = forcedTrack({ mode: 'showing' })

    listTracks(textTracks, [forced])

    expect(forced.mode).toBe('disabled')
  })

  it('shouldShowTheTrackItWasAskedForAgainWhenWebKitListsATrackInItsPlace', () => {
    const video = document.createElement('video')
    const english = englishTrack()
    const { textTracks } = giveElementTracks(video, { text: [english] })
    nativeTrackSource(video, STAYS_ATTACHED).selectSubtitles(0)
    const forced = forcedTrack({ mode: 'showing' })
    english.mode = 'disabled'

    listTracks(textTracks, [forced])

    expect([english.mode, forced.mode]).toEqual(['showing', 'disabled'])
  })

  // WebKit's own Off shows the forced track in the audio's language.
  it('shouldLeaveTheTracksTheViewerPicksInTheElementsOwnMenu', () => {
    const video = document.createElement('video')
    const english = englishTrack()
    const forced = forcedTrack()
    giveElementTracks(video, { text: [english, forced] })
    nativeTrackSource(video, STAYS_ATTACHED).selectSubtitles(0)

    english.mode = 'disabled'
    forced.mode = 'showing'

    expect([english.mode, forced.mode]).toEqual(['disabled', 'showing'])
  })

  // WebKit lists a metadata track when timed metadata arrives in the stream.
  it('shouldLeaveTheSubtitlesAloneWhenTheElementListsATrackOfAnotherKind', () => {
    const video = document.createElement('video')
    const english = englishTrack()
    const { textTracks } = giveElementTracks(video, { text: [english] })
    nativeTrackSource(video, STAYS_ATTACHED).selectSubtitles(null)
    english.mode = 'showing'

    listTracks(textTracks, [{ kind: 'metadata', label: '', language: '', mode: 'hidden' }])

    expect(english.mode).toBe('showing')
  })

  it('shouldKeepShowingAForcedTrackItIsAskedToShow', () => {
    const video = document.createElement('video')
    const forced = forcedTrack()
    giveElementTracks(video, { text: [forced] })

    nativeTrackSource(video, STAYS_ATTACHED).selectSubtitles(0)

    expect(forced.mode).toBe('showing')
  })

  it('shouldLeaveTheElementsTracksAloneOnceItsStreamDetaches', () => {
    const video = document.createElement('video')
    const { textTracks } = giveElementTracks(video, {})
    const attached = new AbortController()
    nativeTrackSource(video, attached.signal).selectSubtitles(null)
    attached.abort()
    const forced = forcedTrack({ mode: 'showing' })

    listTracks(textTracks, [forced])

    expect(forced.mode).toBe('showing')
  })

  it('shouldLeaveOutTheTracksOnWhichAnEarlierHlsStreamShowedItsSubtitles', () => {
    const video = document.createElement('video')
    const { textTracks } = giveElementTracks(video, { text: [englishTrack()] })
    Object.defineProperty(video, 'addTextTrack', {
      value: scriptTextTracks(textTracks).addTextTrack,
    })
    const hls = fakeHls({ media: video, subtitleTracks: [{ name: 'Français', lang: 'fr' }] })
    hlsTrackSource({ hls, createDeadline }).selectSubtitles(0)
    hls.emit(Hls.Events.SUBTITLE_TRACK_SWITCH)
    hls.emit(Hls.Events.MEDIA_DETACHING)

    const subtitles = nativeTrackSource(video, STAYS_ATTACHED).read().subtitles

    expect(Array.from(video.textTracks, ({ label }) => label)).toEqual(['English', 'Français'])
    expect(subtitles.options.map(({ label }) => label)).toEqual(['English'])
  })

  it('shouldReadNoTracksFromAnElementWithoutTrackLists', () => {
    const video = document.createElement('video')
    Object.defineProperty(video, 'audioTracks', { configurable: true, value: undefined })
    const source = nativeTrackSource(video, STAYS_ATTACHED)

    const unsubscribe = source.subscribe(vi.fn())

    expect(source.read()).toEqual(NO_TRACKS)
    unsubscribe()
  })

  it('shouldAnnounceAddedRemovedAndChangedTracksUntilUnsubscribed', () => {
    const video = document.createElement('video')
    const lists = giveElementTracks(video, {})
    const onChange = vi.fn()
    const unsubscribe = nativeTrackSource(video, STAYS_ATTACHED).subscribe(onChange)
    const announceEveryChange = () => {
      for (const list of [lists.audioTracks, lists.textTracks]) {
        for (const type of ['addtrack', 'removetrack', 'change']) {
          list.dispatchEvent(new Event(type))
        }
      }
    }

    announceEveryChange()
    expect(onChange).toHaveBeenCalledTimes(6)

    unsubscribe()
    announceEveryChange()
    expect(onChange).toHaveBeenCalledTimes(6)
  })

  it('shouldSwitchTheElementsOwnTracks', async () => {
    const video = document.createElement('video')
    const audio: FakeAudioTrack[] = [
      { label: 'English', language: 'en', enabled: true },
      { label: 'Commentary', language: 'en', enabled: false },
    ]
    const text: FakeTextTrack[] = [
      { kind: 'subtitles', label: 'English', language: 'en', mode: 'showing' },
      { kind: 'metadata', label: '', language: '', mode: 'hidden' },
      { kind: 'captions', label: 'English (SDH)', language: 'en', mode: 'disabled' },
    ]
    giveElementTracks(video, { audio, text })
    const source = nativeTrackSource(video, STAYS_ATTACHED)

    await expect(source.selectAudio(1)).resolves.toBe(true)
    await expect(source.selectAudio(1)).resolves.toBe(false)
    source.selectSubtitles(1)
    expect(audio.map((track) => track.enabled)).toEqual([false, true])
    expect(text.map((track) => track.mode)).toEqual(['disabled', 'hidden', 'showing'])

    source.selectSubtitles(null)
    expect(text.map((track) => track.mode)).toEqual(['disabled', 'hidden', 'disabled'])
  })
})

describe('listedAudioTrackSource', () => {
  it('shouldNameEachListedTrackByItsTitleThenItsLanguageThenItsPlace', () => {
    const video = document.createElement('video')
    const source = listedAudioTrackSource(nativeTrackSource(video, STAYS_ATTACHED), {
      audioTracks: [
        { position: 0, language: 'eng', title: 'Commentary' },
        { position: 1, language: 'fre', title: null },
        { position: 2, language: 'und', title: null },
        { position: 3, language: null, title: null },
      ],
      playing: 1,
      onChooseAudio: async () => true,
    })

    const { options, selected } = source.read().audio
    expect(options.map(({ id, label }) => ({ id, label }))).toEqual([
      { id: 0, label: 'Commentary' },
      { id: 1, label: 'French' },
      { id: 2, label: 'Track 3' },
      { id: 3, label: 'Track 4' },
    ])
    expect(selected).toBe(1)
  })

  it('shouldTagEachListedTrackWithTheLanguageTheFileGivesIt', () => {
    const source = listedAudioTrackSource(
      nativeTrackSource(document.createElement('video'), STAYS_ATTACHED),
      {
        audioTracks: [
          { position: 0, language: 'fre', title: 'Commentaire' },
          { position: 1, language: null, title: null },
        ],
        playing: 0,
        onChooseAudio: async () => true,
      },
    )

    expect(source.read().audio.options.map((option) => option.language)).toEqual(['fre', undefined])
  })

  it('shouldHandOnlyAnotherTrackToTheSwitchWhenTheViewerChoosesOne', async () => {
    const chosen: number[] = []
    const source = listedAudioTrackSource(
      nativeTrackSource(document.createElement('video'), STAYS_ATTACHED),
      {
        audioTracks: [
          { position: 0, language: 'eng' },
          { position: 1, language: 'fre' },
        ],
        playing: 0,
        onChooseAudio: async (position) => {
          chosen.push(position)
          return true
        },
      },
    )

    await expect(source.selectAudio(0)).resolves.toBe(false)
    await expect(source.selectAudio(1)).resolves.toBe(true)
    expect(chosen).toEqual([1])
  })
})

describe('replacementAudioTrackSource', () => {
  it('shouldReportOnlyPlaylistNamesWhenTwoRenditionsHaveTheSameLanguageAndLabel', async () => {
    const hls = fakeHls({
      audioTrack: 0,
      audioTracks: [
        { name: 'English', attrs: { NAME: 'English' } },
        { ...parsedRendition({ LANGUAGE: 'fr' }), attrs: {} },
        { ...parsedRendition({ LANGUAGE: 'fr', NAME: 'fr' }), attrs: { NAME: 'fr' } },
      ],
    })
    const onChooseLocalAudio = vi.fn()
    const onChooseRendition = vi.fn(async () => true)
    const renditions = hlsTrackSource({ hls, createDeadline })
    const source = replacementAudioTrackSource(renditions, {
      replacementAudioTracks: [],
      onChooseAudio: async () => false,
      onChooseLocalAudio,
      onChooseRendition,
      viewerPosition: { read: () => 0, subscribe: () => () => undefined },
    })

    const local = source.selectAudio(1)
    expect(onChooseLocalAudio).toHaveBeenCalledOnce()
    await local
    await source.selectAudio(1)
    expect(onChooseRendition).not.toHaveBeenCalled()
    const selected = source.selectAudio(2)
    renditions.audioSwitched(2, 'fr')
    await selected

    expect(onChooseLocalAudio).toHaveBeenCalledTimes(2)
    expect(onChooseRendition).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name: 'fr' }),
    )
  })

  it('shouldTellItsSubscribersWhenTheViewerPositionReachesAReplacementAudioTracksMediaEnd', () => {
    let seconds = 59.5
    const positionMoves = new Set<() => void>()
    const source = replacementAudioTrackSource(
      nativeTrackSource(document.createElement('video'), STAYS_ATTACHED),
      {
        replacementAudioTracks: [
          { position: 1, name: 'Described', language: 'en', mediaEndSeconds: 60 },
        ],
        onChooseAudio: async () => true,
        onChooseLocalAudio: vi.fn(),
        onChooseRendition: async () => true,
        viewerPosition: {
          read: () => seconds,
          subscribe: (onChange) => {
            positionMoves.add(onChange)
            return () => positionMoves.delete(onChange)
          },
        },
      },
    )
    const onChange = vi.fn()
    source.subscribe(onChange)

    seconds = 60
    for (const move of positionMoves) move()

    expect(onChange).toHaveBeenCalledOnce()
    expect(source.read().audio.options.map((option) => option.pastMediaEnd)).toEqual([true])
  })
})
