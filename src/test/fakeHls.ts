import type { BufferInfo, HlsConfig, LoadPolicy, RetryConfig } from 'hls.js'
import { vi } from 'vitest'

type HlsListener = (event: string, data: unknown) => void

export interface FakeHlsTrack {
  name: string
  attrs?: { NAME?: string }
  lang?: string
  audioCodec?: string
  /** The rendition's CHANNELS attribute. */
  channels?: string
  /** Whether the rendition carries FORCED=YES. */
  forced?: boolean
  /** The rendition's CHARACTERISTICS attribute. */
  characteristics?: string
}

/** A variant as hls.js parses it from the multivariant playlist. */
export interface FakeHlsLevel {
  height: number
  bitrate: number
  videoCodec?: string
  audioCodec?: string
  /** The SUPPLEMENTAL-CODECS of the variant, as Dolby Vision on a compatible base names it. */
  supplemental?: { videoCodec?: string }
  codecSet?: string
  videoRange?: string
  /** How often the variant's playlist has failed since it last loaded. */
  loadError?: number
}

/** An error as hls.js reports it, with the action its error controller chose for it. */
export interface FakeHlsError {
  type: string
  details: string
  fatal: boolean
  errorAction?: { action: number; flags: number; resolved?: boolean }
  context?: { type: string; id: number | null }
  frag?: { type: string; level: number }
  response?: { code?: number }
}

// hls.js hands its error controller what it reports; a fake error carries the part tests give.
interface ErrorOut {
  onErrorOut(event: string, data: FakeHlsError): void
}

// hls.js's NetworkErrorAction.SendAlternateToPenaltyBox, which stops playback when nothing resolves it.
const SEND_ALTERNATE_TO_PENALTY_BOX = 2

// As hls.js's own, it stops playback on an error whose action leaves it unresolved.
class FakeErrorController {
  onErrorOut(_event: string, data: FakeHlsError) {
    if (data.errorAction?.action === SEND_ALTERNATE_TO_PENALTY_BOX && !data.errorAction.resolved) {
      data.fatal = true
    }
  }
}

const listeners = new Map<string, Set<HlsListener>>()

function playlistAttributes(track: FakeHlsTrack | undefined) {
  return track?.attrs ?? { NAME: track?.name }
}

/** What every hls.js instance a test creates shares: its method spies, its settings, its track state and its forward buffers. */
export const hls = {
  loadSource: vi.fn(),
  attachMedia: vi.fn(),
  destroy: vi.fn(),
  on: vi.fn((event: string, listener: HlsListener) => {
    listeners.set(event, (listeners.get(event) ?? new Set()).add(listener))
  }),
  off: vi.fn((event: string, listener: HlsListener) => {
    listeners.get(event)?.delete(listener)
  }),
  emit: (event: string, data: object = {}) =>
    listeners.get(event)?.forEach((listener) => listener(event, data)),
  /** Asks the latest instance's settings whether to retry a request that failed with `status`. */
  retries: (
    status: number,
    policy: 'manifestLoadPolicy' | 'fragLoadPolicy' = 'fragLoadPolicy',
  ): boolean => {
    const shouldRetry = hls.config?.[policy]?.default.errorRetry?.shouldRetry
    return shouldRetry?.(UNUSED_RETRY, 0, false, { url: '', code: status }, false) ?? false
  },
  /** Reports `error` as hls.js does: its error controller handles it before any listener hears it. */
  reportError: (error: FakeHlsError) => {
    errorController?.onErrorOut(FakeHls.Events.ERROR, error)
    hls.emit(FakeHls.Events.ERROR, error)
  },
  supported: true,
  audioTracks: [] as FakeHlsTrack[],
  audioTrack: -1,
  audioSwitch: 'immediate' as 'immediate' | 'loading' | 'delayed',
  finishAudioSwitch(id: number) {
    const track = hls.audioTracks[id]
    hls.audioTrack = id
    hls.emit('hlsAudioTrackSwitched', { id, attrs: playlistAttributes(track) })
  },
  subtitleTracks: [] as FakeHlsTrack[],
  subtitleTrack: -1,
  config: undefined as Partial<HlsConfig> | undefined,
  mainForwardBufferInfo: null as BufferInfo | null,
  audioForwardBufferInfo: null as BufferInfo | null,
  latestLevelDetails: null as { targetduration: number } | null,
  levels: [] as FakeHlsLevel[],
  currentLevel: -1,
  nextLoadLevel: -1,
  loadLevelObj: null as FakeHlsLevel | null,
  bandwidthEstimate: Number.NaN,
}

// The error controller of the latest hls.js instance, built from its settings.
let errorController: ErrorOut | undefined

export function resetFakeHls() {
  listeners.clear()
  errorController = undefined
  hls.supported = true
  hls.audioTracks = []
  hls.audioTrack = -1
  hls.audioSwitch = 'immediate'
  hls.subtitleTracks = []
  hls.subtitleTrack = -1
  hls.config = undefined
  hls.mainForwardBufferInfo = null
  hls.audioForwardBufferInfo = null
  hls.latestLevelDetails = null
  hls.levels = []
  hls.currentLevel = -1
  hls.nextLoadLevel = -1
  hls.loadLevelObj = null
  hls.bandwidthEstimate = Number.NaN
}

// The load policies the player's settings build on; this fake loads nothing with them.
const UNUSED_RETRY: RetryConfig = { maxNumRetry: 0, retryDelayMs: 0, maxRetryDelayMs: 0 }
const UNUSED_LOAD_POLICY: LoadPolicy = {
  default: {
    maxTimeToFirstByteMs: 0,
    maxLoadTimeMs: 0,
    timeoutRetry: null,
    errorRetry: UNUSED_RETRY,
  },
}

class FakeHls {
  static DefaultConfig = {
    manifestLoadPolicy: UNUSED_LOAD_POLICY,
    playlistLoadPolicy: UNUSED_LOAD_POLICY,
    fragLoadPolicy: UNUSED_LOAD_POLICY,
  }
  static ErrorTypes = { NETWORK_ERROR: 'networkError', MEDIA_ERROR: 'mediaError' }
  static ErrorDetails = {
    MANIFEST_INCOMPATIBLE_CODECS_ERROR: 'manifestIncompatibleCodecsError',
    BUFFER_INCOMPATIBLE_CODECS_ERROR: 'bufferIncompatibleCodecsError',
    BUFFER_ADD_CODEC_ERROR: 'bufferAddCodecError',
    FRAG_LOAD_TIMEOUT: 'fragLoadTimeOut',
  }
  static Events = {
    ERROR: 'hlsError',
    FRAG_LOADED: 'hlsFragLoaded',
    AUDIO_TRACKS_UPDATED: 'hlsAudioTracksUpdated',
    AUDIO_TRACK_SWITCHING: 'hlsAudioTrackSwitching',
    AUDIO_TRACK_SWITCHED: 'hlsAudioTrackSwitched',
    SUBTITLE_TRACKS_UPDATED: 'hlsSubtitleTracksUpdated',
    SUBTITLE_TRACK_SWITCH: 'hlsSubtitleTrackSwitch',
    SUBTITLE_FRAG_PROCESSED: 'hlsSubtitleFragProcessed',
    CUES_PARSED: 'hlsCuesParsed',
    MEDIA_ATTACHED: 'hlsMediaAttached',
    MEDIA_DETACHING: 'hlsMediaDetaching',
    FRAG_LOADING: 'hlsFragLoading',
  }
  static isSupported() {
    return hls.supported
  }
  // As hls.js does, a destroyed instance stops calling the listeners it was given.
  private readonly heard: [string, HlsListener][] = []
  constructor(config?: Partial<HlsConfig>) {
    hls.config = config
    // The controller only listens to the instance it is built for. Its listeners hear every event,
    // and `hls.on` records only the player's.
    const instance = { on: (event: string, listener: HlsListener) => this.listen(event, listener) }
    errorController = config?.errorController
      ? new config.errorController(instance as never)
      : new FakeErrorController()
  }
  private listen(event: string, listener: HlsListener) {
    this.heard.push([event, listener])
    listeners.set(event, (listeners.get(event) ?? new Set()).add(listener))
  }
  loadSource = hls.loadSource
  attachMedia = hls.attachMedia
  destroy = () => {
    hls.destroy()
    for (const [event, listener] of this.heard) {
      listeners.get(event)?.delete(listener)
    }
  }
  on = (event: string, listener: HlsListener) => {
    this.heard.push([event, listener])
    hls.on(event, listener)
  }
  off = hls.off
  get audioTracks() {
    return hls.audioTracks.map((track) => ({
      ...track,
      attrs: playlistAttributes(track),
    }))
  }
  get audioTrack() {
    return hls.audioTrack
  }
  set audioTrack(id: number) {
    if (hls.audioSwitch !== 'delayed') hls.audioTrack = id
    hls.emit(FakeHls.Events.AUDIO_TRACK_SWITCHING, { id })
    if (hls.audioSwitch === 'immediate' && hls.audioTrack === id) hls.finishAudioSwitch(id)
  }
  get subtitleTracks() {
    return hls.subtitleTracks
  }
  get subtitleTrack() {
    return hls.subtitleTrack
  }
  set subtitleTrack(id: number) {
    hls.subtitleTrack = id
    hls.emit(FakeHls.Events.SUBTITLE_TRACK_SWITCH)
  }
  get mainForwardBufferInfo() {
    return hls.mainForwardBufferInfo
  }
  get audioForwardBufferInfo() {
    return hls.audioForwardBufferInfo
  }
  get latestLevelDetails() {
    return hls.latestLevelDetails
  }
  get levels() {
    return hls.levels
  }
  get currentLevel() {
    return hls.currentLevel
  }
  set nextLoadLevel(level: number) {
    hls.nextLoadLevel = level
  }
  get loadLevelObj() {
    return hls.loadLevelObj
  }
  get bandwidthEstimate() {
    return hls.bandwidthEstimate
  }
}

/** Mock hls.js with it: `vi.mock('hls.js', async () => (await import(…)).hlsModule)`. */
export const hlsModule = {
  default: FakeHls,
  ErrorController: FakeErrorController,
  SubtitleStreamController: class {},
  LoaderContextType: { AUDIO_TRACK: 'audioTrack', SUBTITLE_TRACK: 'subtitleTrack' },
  PlaylistLevelType: { MAIN: 'main', AUDIO: 'audio', SUBTITLE: 'subtitle' },
}
