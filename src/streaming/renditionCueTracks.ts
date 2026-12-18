import Hls, { type Events, type MediaPlaylist } from 'hls.js'

type Rendition = Pick<MediaPlaylist, 'name' | 'lang' | 'characteristics'>

type Cue = Pick<TextTrackCue, 'id' | 'startTime' | 'endTime'>

interface CueTrack {
  mode: TextTrackMode
  addCue(cue: Cue): void
  removeCue(cue: Cue): void
}

interface CueMedia {
  readonly textTracks: EventTarget
  addTextTrack(kind: TextTrackKind, label?: string, language?: string): CueTrack
}

interface ParsedCues {
  cues: readonly Cue[]
  /** The rendition the cues belong to; none for captions that the video carries. */
  subtitleTrack?: Rendition
}

/** The part of an hls.js instance that hands over the cues it parses for its subtitle renditions. */
export interface HlsRenditionCues {
  readonly media: CueMedia | null
  readonly subtitleTracks: readonly Rendition[]
  readonly subtitleTrack: number
  on(event: Events.CUES_PARSED, listener: (event: unknown, data: ParsedCues) => void): void
  on(
    event: Events.SUBTITLE_TRACK_SWITCH | Events.MEDIA_ATTACHED | Events.MEDIA_DETACHING,
    listener: () => void,
  ): void
}

// The CHARACTERISTICS value that marks a rendition for the deaf and hard of hearing.
const SDH_CHARACTERISTIC = 'public.accessibility.transcribes-spoken-dialog'

/** Whether the rendition's CHARACTERISTICS mark it for the deaf and hard of hearing. */
export function isSdhRendition({
  characteristics,
}: Pick<MediaPlaylist, 'characteristics'>): boolean {
  return characteristics?.split(',').includes(SDH_CHARACTERISTIC) === true
}

// An element keeps every text track that a script adds to it, so each element reuses one track per
// rendition kind, name and language across its stream sessions.
const tracksOfMedia = new WeakMap<CueMedia, Map<string, CueTrack>>()
const renditionTracks = new WeakSet<object>()

/** Whether the player added the track to show a subtitle rendition's cues. */
export function isRenditionCueTrack(track: object): boolean {
  return renditionTracks.has(track)
}

function renditionTrack(media: CueMedia, rendition: Rendition): CueTrack {
  const { name, lang = '' } = rendition
  const kind = isSdhRendition(rendition) ? 'captions' : 'subtitles'
  const tracks = tracksOfMedia.get(media) ?? new Map<string, CueTrack>()
  tracksOfMedia.set(media, tracks)
  const key = JSON.stringify([kind, name, lang])
  const listed = tracks.get(key)
  if (listed) return listed
  const track = media.addTextTrack(kind, name, lang)
  tracks.set(key, track)
  renditionTracks.add(track)
  track.mode = 'disabled'
  return track
}

/**
 * Shows the cues that hls.js parses for the subtitle rendition it plays on text tracks that the
 * player adds to the element, and takes the cues off once hls.js leaves the element.
 */
export function showRenditionCues(hls: HlsRenditionCues): void {
  // The cues that this stream session added to each track, by their ids.
  const sessionCues = new Map<CueTrack, Map<string, Cue>>()
  const cuesOn = (track: CueTrack) => {
    const cues = sessionCues.get(track) ?? new Map<string, Cue>()
    sessionCues.set(track, cues)
    return cues
  }
  const showPlayingRendition = () => {
    const playing: Rendition | undefined = hls.subtitleTracks[hls.subtitleTrack]
    const shown = hls.media && playing ? renditionTrack(hls.media, playing) : undefined
    if (shown) cuesOn(shown)
    for (const track of sessionCues.keys()) {
      const mode = track === shown ? 'showing' : 'disabled'
      if (track.mode !== mode) track.mode = mode
    }
  }
  hls.on(Hls.Events.CUES_PARSED, (_event, { cues, subtitleTrack }) => {
    if (!hls.media || !subtitleTrack) return
    const track = renditionTrack(hls.media, subtitleTrack)
    const added = cuesOn(track)
    // hls.js parses a segment again when it loads the segment again, and adds a cue id only once.
    for (const cue of cues) {
      if (added.has(cue.id)) continue
      track.addCue(cue)
      added.set(cue.id, cue)
    }
  })
  hls.on(Hls.Events.SUBTITLE_TRACK_SWITCH, showPlayingRendition)
  // hls.js reads the element's tracks no longer, so the player switches its own tracks back whenever
  // the browser switches one.
  hls.on(Hls.Events.MEDIA_ATTACHED, () => {
    hls.media?.textTracks.addEventListener('change', showPlayingRendition)
    showPlayingRendition()
  })
  hls.on(Hls.Events.MEDIA_DETACHING, () => {
    hls.media?.textTracks.removeEventListener('change', showPlayingRendition)
    for (const [track, cues] of sessionCues) {
      cues.forEach((cue) => track.removeCue(cue))
      track.mode = 'disabled'
    }
    sessionCues.clear()
  })
}
