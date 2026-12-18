import Hls from 'hls.js'
import { describe, expect, it } from 'vitest'
import { type FakeCue, scriptTextTracks } from '../test/mediaTracks'
import { isRenditionCueTrack, showRenditionCues } from './renditionCueTracks'

type Listener = (event: string, data: never) => void

// The CHARACTERISTICS of an SDH rendition, as the server writes them.
const SDH =
  'public.accessibility.transcribes-spoken-dialog,public.accessibility.describes-music-and-sound'

interface Rendition {
  name: string
  lang: string
  characteristics?: string
}

const RENDITIONS: Rendition[] = [
  { name: 'English', lang: 'en' },
  { name: 'Français', lang: 'fr' },
]

const HELLO = { id: 'hello', startTime: 0, endTime: 6, text: 'Hello' }
const BONJOUR = { id: 'bonjour', startTime: 0, endTime: 6, text: 'Bonjour' }

type Media = ReturnType<typeof scriptTextTracks>

// An hls.js instance that plays the renditions on `media`, which it attaches to once it is built.
function fakeHls(media: Media | null) {
  const listeners = new Map<string, Listener[]>()
  const hls = {
    media,
    subtitleTracks: RENDITIONS,
    subtitleTrack: -1,
    on(event: string, listener: Listener) {
      listeners.set(event, [...(listeners.get(event) ?? []), listener])
    },
    emit(event: string, data?: object) {
      listeners.get(event)?.forEach((listener) => listener(event, data as never))
    },
    play(rendition: number) {
      hls.subtitleTrack = rendition
      hls.emit(Hls.Events.SUBTITLE_TRACK_SWITCH, { id: rendition })
    },
    parse(rendition: number, cues: FakeCue[]) {
      const subtitleTrack = RENDITIONS[rendition]
      hls.emit(Hls.Events.CUES_PARSED, { type: 'subtitles', cues, subtitleTrack })
    },
  }
  showRenditionCues(hls)
  if (media) hls.emit(Hls.Events.MEDIA_ATTACHED, { media })
  return hls
}

// A track list that, like a browser's, announces the switches of its tracks in one later `change`.
function laterChanges() {
  const list = new EventTarget()
  const dispatch = list.dispatchEvent.bind(list)
  let pending = false
  list.dispatchEvent = (event) => {
    if (event.type !== 'change') return dispatch(event)
    pending = true
    return true
  }
  const announce = () => {
    if (!pending) return
    pending = false
    dispatch(new Event('change'))
  }
  return { list, announce }
}

function shown(media: Media) {
  return media.added
    .filter((track) => track.mode === 'showing')
    .map(({ label, language, cues }) => ({ label, language, cues: cues.map(({ text }) => text) }))
}

describe('showRenditionCues', () => {
  it('shouldShowTheCuesThatHlsParsesForTheRenditionItPlaysOnATrackOfThePlayersOwn', () => {
    const media = scriptTextTracks()
    const hls = fakeHls(media)

    hls.play(0)
    hls.parse(0, [HELLO])

    expect(shown(media)).toEqual([{ label: 'English', language: 'en', cues: ['Hello'] }])
    expect(media.added.map(isRenditionCueTrack)).toEqual([true])
  })

  it('shouldShowTheRenditionThatHlsPlaysOnceHlsAttachesToTheElement', () => {
    const media = scriptTextTracks()
    const hls = fakeHls(null)
    hls.play(0)

    hls.media = media
    hls.emit(Hls.Events.MEDIA_ATTACHED, { media })

    expect(shown(media)).toEqual([{ label: 'English', language: 'en', cues: [] }])
  })

  it('shouldTurnTheTrackOffWhileHlsPlaysNoRendition', () => {
    const media = scriptTextTracks()
    const hls = fakeHls(media)
    hls.play(0)
    hls.parse(0, [HELLO])

    hls.play(-1)

    expect(media.added.map(({ label, mode }) => ({ label, mode }))).toEqual([
      { label: 'English', mode: 'disabled' },
    ])
  })

  it('shouldKeepTheCuesOfARenditionForWhenHlsPlaysItAgainWithoutParsingThemAgain', () => {
    const media = scriptTextTracks()
    const hls = fakeHls(media)
    hls.play(0)
    hls.parse(0, [HELLO])
    hls.play(1)
    hls.parse(1, [BONJOUR])
    expect(shown(media)).toEqual([{ label: 'Français', language: 'fr', cues: ['Bonjour'] }])

    hls.play(0)

    expect(shown(media)).toEqual([{ label: 'English', language: 'en', cues: ['Hello'] }])
  })

  it('shouldAddEachCueOnceWhenHlsParsesItsSegmentAgain', () => {
    const media = scriptTextTracks()
    const hls = fakeHls(media)
    hls.play(0)
    hls.parse(0, [HELLO])

    hls.parse(0, [{ ...HELLO }, { id: 'again', startTime: 6, endTime: 12, text: 'Again' }])

    expect(shown(media)).toEqual([{ label: 'English', language: 'en', cues: ['Hello', 'Again'] }])
  })

  it('shouldKeepCuesThatShareTimesAndTextButCarryIdsOfTheirOwn', () => {
    const media = scriptTextTracks()
    const hls = fakeHls(media)
    hls.play(0)
    const top = { ...HELLO, id: 'top' }
    const bottom = { ...HELLO, id: 'bottom' }

    hls.parse(0, [top, bottom])
    hls.parse(0, [top, bottom])

    expect(shown(media)).toEqual([{ label: 'English', language: 'en', cues: ['Hello', 'Hello'] }])
  })

  it('shouldShowAnSdhRenditionOnACaptionsTrackEvenWhereAnotherRenditionHadItsNameAndLanguage', () => {
    const media = scriptTextTracks()
    const earlier = fakeHls(media)
    earlier.play(0)
    earlier.emit(Hls.Events.MEDIA_DETACHING, {})
    const next = fakeHls(media)
    next.subtitleTracks = [{ ...RENDITIONS[0], characteristics: SDH }]

    next.play(0)

    expect(media.added.filter(({ mode }) => mode === 'showing').map(({ kind }) => kind)).toEqual([
      'captions',
    ])
  })

  it('shouldTurnOffAPlayerTrackThatTheBrowserShowsWhileHlsPlaysNoRendition', () => {
    const media = scriptTextTracks()
    const hls = fakeHls(media)
    hls.play(0)
    hls.parse(0, [HELLO])
    hls.play(-1)

    media.added[0].mode = 'showing'

    expect(shown(media)).toEqual([])
  })

  it('shouldShowThePlayingRenditionAgainWhenTheBrowserTurnsItsTrackOff', () => {
    const media = scriptTextTracks()
    const hls = fakeHls(media)
    hls.play(0)
    hls.parse(0, [HELLO])

    media.added[0].mode = 'disabled'

    expect(shown(media)).toEqual([{ label: 'English', language: 'en', cues: ['Hello'] }])
  })

  it('shouldShowTheCuesThatHlsParsesWhileTheBrowserHasTurnedTheTrackOffOnceItIsBackOn', () => {
    const changes = laterChanges()
    const media = scriptTextTracks(changes.list)
    const hls = fakeHls(media)
    hls.play(0)
    changes.announce()

    media.added[0].mode = 'disabled'
    hls.parse(0, [HELLO])
    changes.announce()

    expect(shown(media)).toEqual([{ label: 'English', language: 'en', cues: ['Hello'] }])
  })

  it('shouldIgnoreCaptionsThatNoRenditionCarries', () => {
    const media = scriptTextTracks()
    const hls = fakeHls(media)

    hls.emit(Hls.Events.CUES_PARSED, { type: 'captions', cues: [HELLO], track: 'textTrack1' })

    expect(media.added).toEqual([])
  })

  it('shouldTakeItsCuesOffAndShowNothingOnceHlsLeavesTheElement', () => {
    const media = scriptTextTracks()
    const hls = fakeHls(media)
    hls.play(1)
    hls.parse(1, [BONJOUR])
    hls.play(0)
    hls.parse(0, [HELLO])

    hls.emit(Hls.Events.MEDIA_DETACHING, {})

    expect(media.added.map(({ mode, cues }) => ({ mode, cues }))).toEqual([
      { mode: 'disabled', cues: [] },
      { mode: 'disabled', cues: [] },
    ])
  })

  it('shouldReuseTheElementsTrackOfARenditionInTheNextStreamSession', () => {
    const media = scriptTextTracks()
    const first = fakeHls(media)
    first.play(0)
    first.parse(0, [HELLO])
    first.emit(Hls.Events.MEDIA_DETACHING, {})

    const next = fakeHls(media)
    next.play(0)
    next.parse(0, [{ id: 'later', startTime: 6, endTime: 12, text: 'Later' }])

    expect(media.added).toHaveLength(1)
    expect(shown(media)).toEqual([{ label: 'English', language: 'en', cues: ['Later'] }])
  })
})
