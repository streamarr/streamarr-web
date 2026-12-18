export interface FakeAudioTrack {
  label: string
  language: string
  enabled: boolean
}

export interface FakeTextTrack {
  /** WebKit gives a track of forced subtitles only the kind `forced`, outside lib.dom's kinds. */
  kind: TextTrackKind | 'forced'
  label: string
  language: string
  mode: TextTrackMode
}

// A media element's track list as a browser builds one: indexed tracks on an event target, which
// announces a change whenever a track is switched on or off.
function fakeTrackList<Track extends object>(tracks: Track[]): EventTarget & ArrayLike<Track> {
  const list = new EventTarget()
  for (const track of tracks) {
    announceSwitches(track, list)
  }
  return Object.assign(list, tracks, { length: tracks.length })
}

function announceSwitches(track: object, list: EventTarget) {
  for (const switchKey of ['enabled', 'mode'].filter((key) => key in track)) {
    let value: unknown = Reflect.get(track, switchKey)
    Object.defineProperty(track, switchKey, {
      get: () => value,
      set: (next: unknown) => {
        if (next === value) return
        value = next
        list.dispatchEvent(new Event('change'))
      },
    })
  }
}

/** Gives the element the track lists a browser that plays HLS itself would. */
export function giveElementTracks(
  video: HTMLVideoElement,
  { audio = [], text = [] }: { audio?: FakeAudioTrack[]; text?: FakeTextTrack[] },
): { audioTracks: EventTarget; textTracks: EventTarget } {
  const audioTracks = fakeTrackList(audio)
  const textTracks = fakeTrackList(text)
  Object.defineProperty(video, 'audioTracks', { configurable: true, value: audioTracks })
  Object.defineProperty(video, 'textTracks', { configurable: true, value: textTracks })
  return { audioTracks, textTracks }
}

/**
 * Adds tracks to an element's track list, as a browser does once it reads them from a stream: at
 * the end, or before the track at `at` to keep the stream's order, and announces each in an
 * `addtrack` event that carries it.
 */
export function listTracks<Track extends object>(
  list: EventTarget,
  tracks: Track[],
  { at }: { at?: number } = {},
) {
  const listed = Array.from(list as unknown as ArrayLike<Track>)
  listed.splice(at ?? listed.length, 0, ...tracks)
  tracks.forEach((track) => announceSwitches(track, list))
  Object.assign(list, listed, { length: listed.length })
  for (const track of tracks) {
    list.dispatchEvent(Object.assign(new Event('addtrack'), { track }))
  }
}

/** Empties an element's track list, as a browser does when the element loads its stream again. */
export function forgetTracks(list: EventTarget) {
  const listed = Array.from(list as unknown as ArrayLike<object>)
  listed.forEach((_track, index) => Reflect.deleteProperty(list, index))
  Object.assign(list, { length: 0 })
  for (const track of listed) {
    list.dispatchEvent(Object.assign(new Event('removetrack'), { track }))
  }
}
