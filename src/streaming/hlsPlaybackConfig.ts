import Hls, {
  type ErrorData,
  ErrorController,
  type Events,
  type FragmentLoaderConstructor,
  type FragmentLoaderContext,
  type HlsConfig,
  type LoadPolicy,
  type Loader,
  type LoaderCallbacks,
  type LoaderConfiguration,
  LoaderContextType,
  type LoaderStats,
  type NetworkErrorAction,
  PlaylistLevelType,
  type RetryConfig,
  SubtitleStreamController,
  type VideoSelectionOption,
} from 'hls.js'
import { failsDuringRestart, type RetryPeriod } from './retryPeriod'

// A starting variant's first byte arrives once its first segment is stored whole, and the server
// replaces one that stores nothing within its producer stall threshold plus one target segment
// duration (16 s by default). The rest covers the request reaching the server before it counts.
const STARTING_VARIANT_WAIT_MS = 20_000
// hls.js otherwise keeps a variant that failed out of its choices for the rest of the session. The
// expiry covers a variant whose failure made hls.js switch variants; a timed-out request that
// hls.js retries leaves only a fragment error, which no expiry lifts.
const FAILED_VARIANT_PENALTY_MS = 60_000
// hls.js checks a loading segment's progress against the forward buffer as often.
const FORWARD_BUFFER_CHECK_MS = 100
// hls.js checks as often whether it should load another subtitle segment.
const SUBTITLE_CHECK_MS = 500
// hls.js declares its error actions as a const enum, which isolated modules cannot read.
const SEND_ALTERNATE_TO_PENALTY_BOX: NetworkErrorAction.SendAlternateToPenaltyBox = 2

type ForwardBuffers = Pick<Hls, 'mainForwardBufferInfo' | 'audioForwardBufferInfo'>
type LoadingPlayer = ForwardBuffers & Pick<Hls, 'ttfbEstimate'>

/**
 * The hls.js settings the player plays with. `player` returns the hls.js instance they are given
 * to; it is read only while that instance loads segments.
 */
export function hlsPlaybackConfig({
  player,
  videoPreference,
  onSubtitleRenditionFailed,
  retryPeriod,
}: {
  player: () => LoadingPlayer
  /** The ranges hls.js may start on, which it keeps for as long as it plays. */
  videoPreference: VideoSelectionOption
  /** Names a subtitle rendition that hls.js gave up loading, which leaves playback going. */
  onSubtitleRenditionFailed: (rendition: number) => void
  /** Decides how long hls.js retries the requests that fail while a server instance restarts. */
  retryPeriod: Pick<RetryPeriod, 'failed' | 'retries'>
}): Partial<HlsConfig> {
  const { manifestLoadPolicy, playlistLoadPolicy, fragLoadPolicy } = Hls.DefaultConfig
  // hls.js retries a multivariant playlist inside its loader, which reports no error between tries.
  const failedManifest = () => {
    retryPeriod.failed()
    return retryPeriod.retries()
  }
  const decision: ErrorDecision = { subtitles: false }
  const ridesRestarts = () => !decision.subtitles
  return {
    manifestLoadPolicy: retryingWhile(failedManifest, manifestLoadPolicy),
    playlistLoadPolicy: retryingWhile(retryPeriod.retries, playlistLoadPolicy, ridesRestarts),
    fragLoadPolicy: retryingWhile(retryPeriod.retries, fragLoadPolicy, ridesRestarts),
    fLoader: segmentLoaderWithinForwardBuffer(player),
    errorPenaltyExpireMs: FAILED_VARIANT_PENALTY_MS,
    // Until it measures a segment, hls.js estimates the bandwidth as the first-listed variant's
    // BANDWIDTH, by default at most 5 Mb/s, and starts on the best variant within that. The server
    // has already started the first-listed variant, so the estimate takes its BANDWIDTH whole.
    abrEwmaDefaultEstimateMax: Number.POSITIVE_INFINITY,
    videoPreference,
    errorController: errorControllerSparingPlayback({
      onSubtitleRenditionFailed,
      retryPeriod,
      decision,
    }),
    subtitleStreamController: SubtitleControllerThatKeepsLoading,
    // WebKit turns off the track that hls.js shows when hls.js adds its <track> elements, and hls.js
    // drops the cues it parses meanwhile, so the player shows the cues itself (`showRenditionCues`).
    renderTextTracksNatively: false,
  }
}

// hls.js stops its subtitle checks at Off and starts them again only for a rendition whose playlist
// it has. For any other one it checks once when that arrives and once after each segment, so its
// subtitles would end when the buffer is full or a request fails.
class SubtitleControllerThatKeepsLoading extends SubtitleStreamController {
  override doTick() {
    this.setInterval(SUBTITLE_CHECK_MS)
    super.doTick()
  }
}

// hls.js asks the retry hooks of a failed playlist or segment while its error controller decides
// what to do, and names them no request type, so the controller notes it first.
interface ErrorDecision {
  subtitles: boolean
}

// hls.js counts the failures of every request of a kind together, video and audio alike, so only
// the time since the first one tells how long a restarting server instance has had.
function retryingWhile(
  retries: () => boolean,
  { default: policy }: LoadPolicy,
  ridesRestarts = () => true,
): LoadPolicy {
  const shouldRetry: RetryConfig['shouldRetry'] = (_config, _count, _timeout, response, retry) =>
    failsDuringRestart(response?.code) && ridesRestarts() ? retries() : retry
  const errorRetry = policy.errorRetry && { ...policy.errorRetry, shouldRetry }
  return { default: { ...policy, errorRetry } }
}

// hls.js stops playback when it gives up on any rendition, but subtitles that cannot load leave
// the video and audio playing. They keep hls.js's own decision, so hls.js gives up on them too.
function errorControllerSparingPlayback({
  onSubtitleRenditionFailed,
  retryPeriod,
  decision,
}: {
  onSubtitleRenditionFailed: (rendition: number) => void
  retryPeriod: Pick<RetryPeriod, 'failed' | 'retries'>
  decision: ErrorDecision
}): typeof ErrorController {
  return class ErrorControllerSparingPlayback extends ErrorController {
    // hls.js builds this controller before its stream and playlist controllers, so the second
    // listener sets the retry count before they read it. The first runs before the controller's own.
    constructor(hls: Hls) {
      hls.on(Hls.Events.ERROR, (_event, data) => {
        decision.subtitles = loadsSubtitles(data)
      })
      super(hls)
      hls.on(Hls.Events.ERROR, (_event, data) => allowRetriesWithin(retryPeriod, data))
    }

    override onErrorOut(event: Events.ERROR, data: ErrorData) {
      const rendition = givenUpSubtitleRendition(data)
      if (rendition === null) {
        super.onErrorOut(event, data)
        return
      }
      onSubtitleRenditionFailed(rendition)
    }
  }
}

// hls.js also stops retrying at the retry count of its load policy, which stays its own for every
// other failure. Subtitles that fail leave playback going, so they keep to that count.
function allowRetriesWithin(retryPeriod: Pick<RetryPeriod, 'failed' | 'retries'>, data: ErrorData) {
  if (!failsDuringRestart(data.response?.code) || loadsSubtitles(data)) return
  retryPeriod.failed()
  const { errorAction } = data
  if (!errorAction?.retryConfig || !retryPeriod.retries()) return
  errorAction.retryConfig = { ...errorAction.retryConfig, maxNumRetry: Number.POSITIVE_INFINITY }
}

/** Whether a failed request was for a subtitle rendition. */
export function loadsSubtitles({ context, frag }: ErrorData): boolean {
  return (
    context?.type === LoaderContextType.SUBTITLE_TRACK || frag?.type === PlaylistLevelType.SUBTITLE
  )
}

function givenUpSubtitleRendition({ errorAction, context, frag }: ErrorData): number | null {
  if (errorAction?.action !== SEND_ALTERNATE_TO_PENALTY_BOX || errorAction.resolved) {
    return null
  }
  if (context?.type === LoaderContextType.SUBTITLE_TRACK) {
    return context.id
  }
  if (frag?.type === PlaylistLevelType.SUBTITLE) {
    return frag.level
  }
  return null
}

function segmentLoaderWithinForwardBuffer(player: () => LoadingPlayer): FragmentLoaderConstructor {
  return class SegmentLoader implements Loader<FragmentLoaderContext> {
    private readonly network: Loader<FragmentLoaderContext>
    private forwardBufferCheck: ReturnType<typeof setInterval> | undefined
    private outlivedForwardBuffer = false

    constructor(config: HlsConfig) {
      // hls.js casts its network loader the same way: one loader class serves every request type.
      this.network = new config.loader(config) as Loader<FragmentLoaderContext>
    }

    get context() {
      return this.network.context
    }

    get stats() {
      return this.network.stats
    }

    load(
      context: FragmentLoaderContext,
      config: LoaderConfiguration,
      callbacks: LoaderCallbacks<FragmentLoaderContext>,
    ) {
      const { loadPolicy } = config
      const defaultWaitMs = loadPolicy.maxTimeToFirstByteMs
      const maxTimeToFirstByteMs = firstByteWaitMs(defaultWaitMs, forwardBufferMs(player()))
      this.network.load(
        context,
        { ...config, loadPolicy: { ...loadPolicy, maxTimeToFirstByteMs } },
        this.reportingTo(callbacks, defaultWaitMs),
      )
      if (maxTimeToFirstByteMs > defaultWaitMs) {
        this.forwardBufferCheck = setInterval(
          () => this.timeOutPastForwardBuffer(defaultWaitMs),
          FORWARD_BUFFER_CHECK_MS,
        )
      }
    }

    abort() {
      this.stopForwardBufferCheck()
      this.network.abort()
    }

    destroy() {
      this.stopForwardBufferCheck()
      this.network.destroy()
    }

    // hls.js keeps a request alive across a seek inside the buffer, and a seek, a buffer flush or
    // faster playback leaves less buffer than the wait was sized for, so the wait shrinks with it.
    private timeOutPastForwardBuffer(defaultWaitMs: number) {
      const { loading } = this.network.stats
      if (loading.first) {
        this.stopForwardBufferCheck()
        return
      }
      const waitedMs = performance.now() - loading.start
      const untilBufferRunsOutMs = waitedMs + forwardBufferMs(player())
      if (waitedMs < firstByteWaitMs(defaultWaitMs, untilBufferRunsOutMs)) {
        return
      }
      this.outlivedForwardBuffer = true
      this.abort()
    }

    // The abort this loader makes when the buffer runs short reaches hls.js as the timeout it gets
    // when a first byte is late, so hls.js recovers from both the same way.
    private reportingTo(
      callbacks: LoaderCallbacks<FragmentLoaderContext>,
      defaultWaitMs: number,
    ): LoaderCallbacks<FragmentLoaderContext> {
      return {
        ...callbacks,
        onSuccess: (response, stats, context, networkDetails) => {
          this.stopForwardBufferCheck()
          reportStartingVariantWaitAsEstimate(stats, defaultWaitMs, player().ttfbEstimate)
          callbacks.onSuccess(response, stats, context, networkDetails)
        },
        onError: (...args) => {
          this.stopForwardBufferCheck()
          callbacks.onError(...args)
        },
        onTimeout: (...args) => {
          this.stopForwardBufferCheck()
          callbacks.onTimeout(...args)
        },
        onAbort: (...args) => {
          if (this.outlivedForwardBuffer) {
            callbacks.onTimeout(...args)
            return
          }
          callbacks.onAbort?.(...args)
        },
      }
    }

    private stopForwardBufferCheck() {
      clearInterval(this.forwardBufferCheck)
    }
  }
}

// A request that gives up still leaves the default wait in the buffer, so the request hls.js makes
// next, usually at a lower variant, has as long as any request had before playback would stall.
function firstByteWaitMs(defaultWaitMs: number, untilBufferRunsOutMs: number): number {
  return Math.max(
    defaultWaitMs,
    Math.min(STARTING_VARIANT_WAIT_MS, untilBufferRunsOutMs - defaultWaitMs),
  )
}

// hls.js samples bandwidth over a segment's load less at most its time-to-first-byte estimate, so a
// first byte that only a starting variant's longer wait lets arrive would count the producer's
// startup as transfer time. Reporting that wait as the estimate leaves the transfer alone.
function reportStartingVariantWaitAsEstimate(
  stats: LoaderStats,
  defaultWaitMs: number,
  timeToFirstByteEstimateMs: number,
) {
  const { loading } = stats
  if (loading.first - loading.start <= defaultWaitMs) {
    return
  }
  loading.start = loading.first - timeToFirstByteEstimateMs
}

function forwardBufferMs({
  mainForwardBufferInfo,
  audioForwardBufferInfo,
}: ForwardBuffers): number {
  const main = mainForwardBufferInfo?.len ?? 0
  const audio = audioForwardBufferInfo?.len ?? main
  return Math.min(main, audio) * 1000
}
