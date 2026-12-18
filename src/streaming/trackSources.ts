import Hls, { type MediaPlaylist } from 'hls.js'
import { type HlsRenditionCues, isRenditionCueTrack, showRenditionCues } from './renditionCueTracks'

interface TrackOption {
  id: number
  label: string
  /** The language code the stream tags the track with, such as `fr` or `fre`; none when untagged. */
  language?: string
}

/** A subtitle track, and whether it is forced or SDH. */
export interface SubtitleOption extends TrackOption {
  /** The rendition's NAME, or the element track's label, as the stream gives it. */
  name: string
  forced: boolean
  sdh: boolean
}

/** An audio track, and whether the stream session that a pick of it would start ends too soon. */
export interface AudioOption extends TrackOption {
  /** The playlist's NAME, which hls.js can replace with the language in its display name. */
  renditionName?: string
  /** The viewer's position lies at or past that stream session's media end. */
  pastMediaEnd?: boolean
}

/** The tracks of one kind a stream offers, and the one in use; null when none is. */
interface TrackChoice<Option extends TrackOption = TrackOption> {
  options: readonly Option[]
  selected: number | null
}

export interface StreamTracks {
  audio: TrackChoice<AudioOption>
  subtitles: TrackChoice<SubtitleOption>
}

/** The audio and subtitle tracks of one attached stream. */
export interface TrackSource {
  /** Returns the same object until the tracks, or the choice among them, change. */
  read: () => StreamTracks
  subscribe: (onChange: () => void) => () => void
  /** Resolves whether the stream moved to that audio track; false when it plays it already. */
  selectAudio: (id: number) => Promise<boolean>
  /** A locally playing rendition can still be awaiting the server's decision. */
  isConfirmedRendition?: (name: string) => boolean
  /** Null turns subtitles off. */
  selectSubtitles: (id: number | null) => void
}

export const NO_TRACKS: StreamTracks = {
  audio: { options: [], selected: null },
  subtitles: { options: [], selected: null },
}

const HLS_TRACK_EVENTS = [
  Hls.Events.AUDIO_TRACKS_UPDATED,
  Hls.Events.AUDIO_TRACK_SWITCHING,
  Hls.Events.AUDIO_TRACK_SWITCHED,
  Hls.Events.SUBTITLE_TRACKS_UPDATED,
  Hls.Events.SUBTITLE_TRACK_SWITCH,
] as const

const HLS_SUBTITLES_OFF = -1

// The CHARACTERISTICS value that marks a rendition for the deaf and hard of hearing.
const SDH_CHARACTERISTIC = 'public.accessibility.transcribes-spoken-dialog'

type HlsTrack = Pick<MediaPlaylist, 'name' | 'lang' | 'characteristics'> & {
  attrs?: { NAME?: string }
  forced?: boolean
}

/** The part of an hls.js instance that lists the stream's tracks and switches between them. */
export interface HlsTracks {
  on: (event: (typeof HLS_TRACK_EVENTS)[number], listener: () => void) => void
  off: (event: (typeof HLS_TRACK_EVENTS)[number], listener: () => void) => void
  readonly audioTracks: readonly HlsTrack[]
  audioTrack: number
  readonly subtitleTracks: readonly HlsTrack[]
  subtitleTrack: number
}

/** An audio track of the media file, by its position among the file's audio tracks in stream order. */
export interface FileAudioTrack {
  position: number
  /** How many audio tracks the file has. */
  fileTrackCount: number
}

/** The file's audio track that an HLS stream session starts on. */
export interface StartingAudioTrack extends FileAudioTrack {
  /** The positions of the stream session's replacement audio tracks, which have no rendition. */
  replacementPositions: readonly number[]
}

/**
 * The index of the rendition that plays `track`, or null. The server lists the renditions in stream
 * order and skips the replacement audio tracks, so each earlier replacement moves the index back.
 */
export function renditionOfFileAudioTrack(
  track: StartingAudioTrack | null,
  renditions: number,
): number | null {
  if (!track || track.replacementPositions.includes(track.position)) return null
  if (renditions !== track.fileTrackCount - track.replacementPositions.length) return null
  const earlierReplacements = track.replacementPositions.filter((p) => p < track.position).length
  const rendition = track.position - earlierReplacements
  return rendition < renditions ? rendition : null
}

/** The tracks of an HLS stream, whose chosen subtitle rendition may fail to load. */
export interface HlsTrackSource extends TrackSource {
  audioSwitched: (id: number, name: string | undefined) => void
  audioFailed: (id: number) => void
  stopSwitchingAudio: () => void
  /**
   * Turns hls.js away from `rendition` while it is the chosen one, which the source still reads as
   * chosen until another pick; returns whether it did. Choosing it again loads it again.
   */
  stopFailedSubtitles: (rendition: number) => boolean
}

type AudioDeadline = (onExpired: () => void) => { end: () => void }

// hls.js reports the requested index before loading an alternate playlist. A muxed track
// can announce completion synchronously inside the setter.
function observeAudio(hls: HlsTracks, createDeadline: AudioDeadline) {
  let pending:
    | {
        id: number
        name: string
        previous: number
        resolve: (moved: boolean) => void
        deadline: ReturnType<AudioDeadline>
      }
    | undefined
  let failed: { id: number; previous: number } | undefined
  const selected = () => pending?.previous ?? failed?.previous ?? hls.audioTrack

  function settle(moved: boolean) {
    if (!pending) return
    pending.deadline.end()
    pending.resolve(moved)
    pending = undefined
  }

  function fail(id: number) {
    if (pending?.id !== id) return
    failed = { id, previous: pending.previous }
    settle(false)
  }

  function select(id: number): Promise<boolean> {
    const previous = selected()
    // hls.js skips an already loaded VOD playlist while its index is still selected.
    if (failed?.id === id && hls.audioTrack === id && previous >= 0) hls.audioTrack = previous
    failed = undefined
    settle(false)
    const name = hls.audioTracks[id]?.attrs?.NAME
    if (!name || previous === id) {
      hls.audioTrack = id
      return Promise.resolve(previous !== id && hls.audioTrack === id)
    }
    return new Promise((resolve) => {
      pending = { id, name, previous, resolve, deadline: createDeadline(() => fail(id)) }
      hls.audioTrack = id
    })
  }

  return {
    selected,
    select,
    fail,
    stop: () => settle(false),
    switched: (id: number, name: string | undefined) => {
      if (pending?.id !== id || pending.name !== name) return
      settle(hls.audioTracks[id]?.attrs?.NAME === name && hls.audioTrack === id)
    },
  }
}

// hls.js turns a rendition on by itself, by its DEFAULT attribute, so the source turns hls.js back to
// the rendition it was last asked for.
export function hlsTrackSource({
  hls,
  createDeadline,
  startingAudio = null,
}: {
  hls: HlsTracks & HlsRenditionCues
  createDeadline: AudioDeadline
  startingAudio?: StartingAudioTrack | null
}): HlsTrackSource {
  let chosenSubtitles = HLS_SUBTITLES_OFF
  const audio = observeAudio(hls, createDeadline)
  let chosenSubtitlesFailed = false
  let audioToStartOn = startingAudio
  const keepChosenSubtitles = () => {
    const kept = chosenSubtitlesFailed ? HLS_SUBTITLES_OFF : chosenSubtitles
    if (hls.subtitleTrack !== kept) {
      hls.subtitleTrack = kept
    }
  }
  const startOnTheFileAudioTrack = () => {
    if (hls.audioTracks.length === 0) return
    const rendition = renditionOfFileAudioTrack(audioToStartOn, hls.audioTracks.length)
    audioToStartOn = null
    if (rendition !== null) hls.audioTrack = rendition
  }
  hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, startOnTheFileAudioTrack)
  hls.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, keepChosenSubtitles)
  hls.on(Hls.Events.SUBTITLE_TRACK_SWITCH, keepChosenSubtitles)
  // Listening after keepChosenSubtitles, it shows the rendition that hls.js was turned back to.
  showRenditionCues(hls)
  return {
    read: unchangedUntilDifferent(() => ({
      audio: choice(
        hls.audioTracks.map((track, index) => ({
          ...hlsTrackOption(track, index),
          renditionName: track.attrs?.NAME,
        })),
        audio.selected(),
      ),
      subtitles: choice(
        hls.subtitleTracks.map((track, index) => ({
          ...hlsTrackOption(track, index),
          name: track.name,
          forced: track.forced === true,
          sdh: track.characteristics?.split(',').includes(SDH_CHARACTERISTIC) === true,
        })),
        chosenSubtitlesFailed ? chosenSubtitles : hls.subtitleTrack,
      ),
    })),
    subscribe: (onChange) => {
      for (const event of HLS_TRACK_EVENTS) {
        hls.on(event, onChange)
      }
      return () => {
        for (const event of HLS_TRACK_EVENTS) {
          hls.off(event, onChange)
        }
      }
    },
    selectAudio: (id) => {
      audioToStartOn = null
      return audio.select(id)
    },
    audioSwitched: audio.switched,
    audioFailed: audio.fail,
    stopSwitchingAudio: audio.stop,
    selectSubtitles: (id) => {
      chosenSubtitles = id ?? HLS_SUBTITLES_OFF
      chosenSubtitlesFailed = false
      keepChosenSubtitles()
    },
    stopFailedSubtitles: (rendition) => {
      if (chosenSubtitlesFailed || rendition !== chosenSubtitles) {
        return false
      }
      chosenSubtitlesFailed = true
      keepChosenSubtitles()
      return true
    },
  }
}

/** One audio track that the server lists for a direct-played file. */
export interface ListedAudioTrack {
  position: number
  language?: string | null
  title?: string | null
}

/**
 * The tracks of a direct-played file whose element can neither list nor switch its audio tracks:
 * the audio tracks the server lists, with the one that plays selected, beside the element's own
 * subtitles. Choosing another audio track hands it to `onChooseAudio`, which moves playback to it.
 */
export function listedAudioTrackSource(
  elementTracks: TrackSource,
  {
    audioTracks,
    playing,
    onChooseAudio,
  }: {
    audioTracks: readonly ListedAudioTrack[]
    playing: number | null
    /** Resolves whether playback moved to the track. */
    onChooseAudio: (position: number) => Promise<boolean>
  },
): TrackSource {
  const audio = choice(
    audioTracks.map((track) => ({
      id: track.position,
      label: trackLabel(
        { name: track.title ?? undefined, language: track.language ?? undefined },
        track.position,
      ),
      language: track.language ?? undefined,
    })),
    playing ?? -1,
  )
  return {
    read: unchangedUntilDifferent(() => ({ audio, subtitles: elementTracks.read().subtitles })),
    subscribe: elementTracks.subscribe,
    selectAudio: (id) => (id === playing ? Promise.resolve(false) : onChooseAudio(id)),
    selectSubtitles: elementTracks.selectSubtitles,
  }
}

/** A track of the file that an HLS stream session plays only in a stream session replacing it. */
export interface ReplacementAudioTrack {
  position: number
  name: string
  language: string | null
  mediaEndSeconds: number
}

export interface RenditionPick {
  name: string
  previous?: string
  moved: Promise<boolean>
}

/**
 * The stream's tracks, with its replacement audio tracks listed after its audio renditions.
 * Choosing a replacement audio track hands its position to `onChooseAudio`.
 */
export function replacementAudioTrackSource(
  streamTracks: TrackSource,
  {
    replacementAudioTracks,
    onChooseAudio,
    onChooseLocalAudio,
    onChooseRendition,
    onReselectRendition,
    isConfirmedRendition,
    viewerPosition,
  }: Pick<TrackSource, 'isConfirmedRendition'> & {
    replacementAudioTracks: readonly ReplacementAudioTrack[]
    /** Resolves whether playback moved to the track. */
    onChooseAudio: (position: number) => Promise<boolean>
    onChooseLocalAudio: () => void
    onChooseRendition: (pick: RenditionPick) => Promise<boolean>
    onReselectRendition?: (name: string, id: number) => Promise<boolean>
    /** Seconds from the start of the media, where a switch would start the new stream session. */
    viewerPosition: { read: () => number; subscribe: (onChange: () => void) => () => void }
  },
): TrackSource {
  function selectAudio(id: number) {
    const { options, selected } = streamTracks.read().audio
    const replacement: ReplacementAudioTrack | undefined =
      replacementAudioTracks[id - options.length]
    if (replacement) return onChooseAudio(replacement.position)
    const name = options[id]?.renditionName
    if (!name) onChooseLocalAudio()
    if (name && selected === id && onReselectRendition) return onReselectRendition(name, id)
    const moved = streamTracks.selectAudio(id)
    if (!name || selected === id) return moved
    return onChooseRendition({
      name,
      previous: selected === null ? undefined : options[selected]?.renditionName,
      moved,
    })
  }

  return {
    isConfirmedRendition,
    read: unchangedUntilDifferent(() => {
      const tracks = streamTracks.read()
      const renditions = tracks.audio.options
      const position = viewerPosition.read()
      const replacements = replacementAudioTracks.map((track, index) => ({
        id: renditions.length + index,
        label: track.name,
        language: track.language ?? undefined,
        pastMediaEnd: track.mediaEndSeconds <= position,
      }))
      return { ...tracks, audio: { ...tracks.audio, options: [...renditions, ...replacements] } }
    }),
    subscribe: (onChange) => {
      const stopTracks = streamTracks.subscribe(onChange)
      const stopPosition = viewerPosition.subscribe(onChange)
      return () => {
        stopTracks()
        stopPosition()
      }
    },
    selectAudio,
    selectSubtitles: streamTracks.selectSubtitles,
  }
}

const TRACK_LIST_EVENTS = ['addtrack', 'removetrack', 'change'] as const

interface ElementTrack {
  label?: string
  language?: string
}

interface ElementAudioTrack extends ElementTrack {
  enabled: boolean
}

/**
 * Reads the tracks a browser that plays HLS itself lists on the element. Until `detached` aborts, it
 * turns the element back to the subtitles it was last asked for whenever it lists a subtitle track.
 */
export function nativeTrackSource(video: HTMLVideoElement, detached: AbortSignal): TrackSource {
  let chosenSubtitles: TextTrack | undefined
  // WebKit picks subtitles by itself just before it announces each subtitle track it lists. A pick
  // from its own menu announces no track, so the viewer's pick there stands.
  const keepChosenSubtitles = (event: Event) => {
    const tracks = subtitleTracksOf(video)
    if (announcesOneOf(event, tracks)) {
      showOnly(tracks, chosenSubtitles)
    }
  }
  const stopKeeping = listenToTrackList(video.textTracks, ['addtrack'], keepChosenSubtitles)
  detached.addEventListener('abort', stopKeeping, { once: true })
  return {
    read: unchangedUntilDifferent(() => {
      const audio = audioTracksOf(video)
      const subtitles = subtitleTracksOf(video)
      return {
        audio: choice(
          audio.map((track, index) => elementTrackOption(track, index)),
          audio.findIndex((track) => track.enabled),
        ),
        subtitles: choice(
          subtitles.map((track, index) => ({
            ...elementTrackOption(track, index),
            name: track.label,
            forced: isForcedOnly(track),
            sdh: track.kind === 'captions',
          })),
          subtitles.findIndex((track) => track.mode === 'showing'),
        ),
      }
    }),
    subscribe: (onChange) => {
      const stops = [audioTrackListOf(video), video.textTracks].map((list) =>
        listenToTrackList(list, TRACK_LIST_EVENTS, onChange),
      )
      return () => stops.forEach((stop) => stop())
    },
    selectAudio: (id) => {
      const tracks = audioTracksOf(video)
      const moves = tracks[id]?.enabled === false
      tracks.forEach((track, index) => {
        track.enabled = index === id
      })
      return Promise.resolve(moves)
    },
    selectSubtitles: (id) => {
      const tracks = subtitleTracksOf(video)
      chosenSubtitles = id === null ? undefined : tracks[id]
      showOnly(tracks, chosenSubtitles)
    },
  }
}

// lib.dom's Event does not carry the track that an addtrack event announces.
function announcesOneOf(event: Event, tracks: readonly unknown[]): boolean {
  return tracks.includes(Reflect.get(event, 'track'))
}

function showOnly(tracks: readonly TextTrack[], shown: TextTrack | undefined) {
  for (const track of tracks) {
    track.mode = track === shown ? 'showing' : 'disabled'
  }
}

// lib.dom does not declare audioTracks, and only some browsers implement it.
function audioTrackListOf(video: HTMLVideoElement): unknown {
  return Reflect.get(video, 'audioTracks')
}

function audioTracksOf(video: HTMLVideoElement): ElementAudioTrack[] {
  const list = audioTrackListOf(video)
  return isArrayLike(list) ? Array.from(list).filter(isElementAudioTrack) : []
}

function subtitleTracksOf(video: HTMLVideoElement): TextTrack[] {
  return Array.from(video.textTracks).filter(
    (track) =>
      !isRenditionCueTrack(track) &&
      (track.kind === 'subtitles' || track.kind === 'captions' || isForcedOnly(track)),
  )
}

// WebKit gives a track of forced subtitles only the kind `forced`, and may show it by itself.
function isForcedOnly(track: TextTrack): boolean {
  const kind: string = track.kind
  return kind === 'forced'
}

function listenToTrackList(
  list: unknown,
  types: readonly string[],
  onEvent: (event: Event) => void,
): () => void {
  if (!(list instanceof EventTarget)) {
    return () => undefined
  }
  for (const type of types) {
    list.addEventListener(type, onEvent)
  }
  return () => {
    for (const type of types) {
      list.removeEventListener(type, onEvent)
    }
  }
}

function isArrayLike(value: unknown): value is ArrayLike<unknown> {
  return (
    typeof value === 'object' && value !== null && typeof Reflect.get(value, 'length') === 'number'
  )
}

function isElementAudioTrack(value: unknown): value is ElementAudioTrack {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof Reflect.get(value, 'enabled') === 'boolean'
  )
}

function choice<Option extends TrackOption>(
  options: Option[],
  selectedIndex: number,
): TrackChoice<Option> {
  const selected = selectedIndex >= 0 && selectedIndex < options.length ? selectedIndex : null
  return { options, selected }
}

function hlsTrackOption(track: HlsTrack, index: number): TrackOption {
  return {
    id: index,
    label: renditionLabel({ name: track.name, language: track.lang }, index),
    language: track.lang || undefined,
  }
}

/** A rendition's label: its NAME, or its language when the NAME is only its language code. */
export function renditionLabel(
  { name, language }: { name: string; language?: string },
  index: number,
): string {
  // hls.js names a rendition that declares no NAME after its language code.
  return trackLabel({ name: name === language ? undefined : name, language }, index)
}

function elementTrackOption(track: ElementTrack, index: number): TrackOption {
  return {
    id: index,
    label: trackLabel({ name: track.label, language: track.language }, index),
    language: track.language || undefined,
  }
}

// The interface is in English, so the languages it names are too.
const languageNames = new Intl.DisplayNames(['en'], { type: 'language' })

function trackLabel(
  { name, language }: { name?: string; language?: string },
  index: number,
): string {
  if (name) {
    return name
  }
  return languageName(language) ?? `Track ${index + 1}`
}

// ISO 639's `und` marks a language as undetermined, which names no language.
function languageName(code: string | undefined): string | undefined {
  if (!code || code === 'und') {
    return undefined
  }
  try {
    return languageNames.of(code)
  } catch {
    return undefined
  }
}

function unchangedUntilDifferent(read: () => StreamTracks): () => StreamTracks {
  let tracks = NO_TRACKS
  let fingerprint = JSON.stringify(NO_TRACKS)
  return () => {
    const next = read()
    const nextFingerprint = JSON.stringify(next)
    if (nextFingerprint !== fingerprint) {
      tracks = next
      fingerprint = nextFingerprint
    }
    return tracks
  }
}
