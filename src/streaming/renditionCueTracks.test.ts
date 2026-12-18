import Hls from 'hls.js'
import { describe, expect, it } from 'vitest'
import { type FakeCue, scriptTextTracks } from '../test/mediaTracks'
import { isRenditionCueTrack, showRenditionCues } from './renditionCueTracks'

type Listener = (event: string, data: never) => void

const RENDITIONS = [
  { name: 'English', lang: 'en' },
  { name: 'Français', lang: 'fr' },
]

const HELLO = { startTime: 0, endTime: 6, text: 'Hello' }
const BONJOUR = { startTime: 0, endTime: 6, text: 'Bonjour' }

type Media = ReturnType<typeof scriptTextTracks>

// An hls.js instance that plays the renditions on `media`, which it is attached to from the start.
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
  return hls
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

  it('shouldShowNoCuesWhileHlsPlaysNoRendition', () => {
    const media = scriptTextTracks()
    const hls = fakeHls(media)
    hls.play(0)
    hls.parse(0, [HELLO])

    hls.play(-1)

    expect(shown(media)).toEqual([])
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

    hls.parse(0, [{ ...HELLO }, { startTime: 6, endTime: 12, text: 'Again' }])

    expect(shown(media)).toEqual([{ label: 'English', language: 'en', cues: ['Hello', 'Again'] }])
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
    next.parse(0, [{ startTime: 6, endTime: 12, text: 'Later' }])

    expect(media.added).toHaveLength(1)
    expect(shown(media)).toEqual([{ label: 'English', language: 'en', cues: ['Later'] }])
  })
})
