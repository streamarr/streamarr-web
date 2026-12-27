import Hls, {
  type BufferInfo,
  type ErrorData,
  Events,
  Fragment,
  type HlsConfig,
  type LoaderStats,
  type VideoSelectionOption,
  PlaylistLevelType,
  XhrLoader,
} from 'hls.js'
import { delay, HttpResponse, http } from 'msw'
import { afterEach, assert, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import {
  fakeNetworkLoader,
  forwardBuffer,
  hlsConfigWith,
  segmentCallbacks,
  segmentContext,
  segmentLoadConfiguration,
} from '../test/fakeNetworkLoader'
import { deferred } from '../test/deferred'
import { COPY_LADDER, LADDER_URL, type ListedVariant, loadLadder } from '../test/hlsLadder'
import { server } from '../test/server'
import { hlsPlaybackConfig } from './hlsPlaybackConfig'
import { createRetryPeriod, type RetryPeriod } from './retryPeriod'

const SEGMENT_URL = 'https://streamarr.test/api/stream/segment.m4s'

interface ForwardBuffers {
  mainForwardBufferInfo: BufferInfo | null
  audioForwardBufferInfo: BufferInfo | null
}

// What the player gives hls.js for an SDR-only declaration.
const SDR_ONLY: VideoSelectionOption = { preferHDR: false, allowedVideoRanges: ['SDR'] }

// The segment tests play no subtitles.
const SPARED_RENDITIONS_UNHEARD = { onSubtitleRenditionFailed: () => undefined }

// A retry period that no test hears from, for streams whose server instance does not restart.
function unheardRetryPeriod(): RetryPeriod {
  return createRetryPeriod({ onStarted: () => undefined, onOutlasted: () => undefined })
}

// A retry period that a video request's failure has started, as a restarting server instance does.
function restartingRetryPeriod(): RetryPeriod {
  const period = unheardRetryPeriod()
  period.failed()
  return period
}

// hls.js's time-to-first-byte estimate before it has sampled a segment.
const DEFAULT_TIME_TO_FIRST_BYTE_ESTIMATE_MS = 100

function playerWith(buffers: ForwardBuffers) {
  return () => ({ ...buffers, ttfbEstimate: DEFAULT_TIME_TO_FIRST_BYTE_ESTIMATE_MS })
}

function loadSegment(buffers: ForwardBuffers) {
  const network = fakeNetworkLoader()
  const config = hlsConfigWith(
    hlsPlaybackConfig({
      ...SPARED_RENDITIONS_UNHEARD,
      player: playerWith(buffers),
      videoPreference: SDR_ONLY,
      retryPeriod: unheardRetryPeriod(),
    }),
    network,
  )
  const SegmentLoader = config.fLoader
  assert(SegmentLoader)
  const loader = new SegmentLoader(config)
  loader.load(segmentContext(), segmentLoadConfiguration(), segmentCallbacks())
  return { loader, network }
}

function firstByteWaitsMs(buffers: ForwardBuffers): number[] {
  return loadSegment(buffers).network.loads.map(
    ({ config }) => config.loadPolicy.maxTimeToFirstByteMs,
  )
}

interface SegmentOutcome {
  outcome: 'loaded' | 'failed' | 'timedOut' | 'aborted'
  afterMs: number
  requestAborted: boolean
}

// The server answers once the test responds, as it answers a starting variant's first segment once
// the producer stores it.
function heldSegmentResponse() {
  let respond: (bytes: number) => void = () => {}
  const response = new Promise<HttpResponse<ArrayBuffer>>((resolve) => {
    respond = (bytes) => resolve(new HttpResponse(new ArrayBuffer(bytes)))
  })
  server.use(http.get(SEGMENT_URL, () => response))
  onTestFinished(() => respond(0))
  return { respond }
}

// The forward buffer of a video that plays at normal speed through `bufferedSeconds` of media.
function playingVideo(bufferedSeconds: number) {
  let bufferedUntilMs = performance.now() + bufferedSeconds * 1000
  return {
    buffers: {
      get mainForwardBufferInfo() {
        return forwardBuffer(Math.max(0, bufferedUntilMs - performance.now()) / 1000)
      },
      audioForwardBufferInfo: null,
    },
    seekForward(seconds: number) {
      bufferedUntilMs -= seconds * 1000
    },
  }
}

// Loads a media segment as hls.js's fragment loader does, over hls.js's own network loader.
function loadSegmentOverNetwork(buffers: ForwardBuffers) {
  const config = hlsConfigWith(
    hlsPlaybackConfig({
      ...SPARED_RENDITIONS_UNHEARD,
      player: playerWith(buffers),
      videoPreference: SDR_ONLY,
      retryPeriod: unheardRetryPeriod(),
    }),
    {
      Loader: XhrLoader,
    },
  )
  const SegmentLoader = config.fLoader
  assert(SegmentLoader)
  const loader = new SegmentLoader(config)
  const outcomes: SegmentOutcome[] = []
  const startedAt = performance.now()
  const settle = (outcome: SegmentOutcome['outcome'], stats: LoaderStats) =>
    outcomes.push({
      outcome,
      afterMs: performance.now() - startedAt,
      requestAborted: stats.aborted,
    })
  loader.load({ ...segmentContext(), url: SEGMENT_URL }, segmentLoadConfiguration(), {
    onSuccess: (_response, stats) => settle('loaded', stats),
    onError: (_response, _context, _details, stats) => settle('failed', stats),
    onTimeout: (stats) => settle('timedOut', stats),
    onAbort: (stats) => settle('aborted', stats),
  })
  return { loader, outcomes }
}

// Loads a 3 MB media segment as hls.js's fragment loader does, and hands its load timing to hls.js's
// bandwidth estimator as hls.js does once the segment has loaded and once it is buffered.
async function estimatesAfterSegment({
  config,
  firstByteAfterMs,
}: {
  config: (player: () => Hls) => Partial<HlsConfig>
  firstByteAfterMs: number
}) {
  const segment = heldSegmentResponse()
  const hls: Hls = new Hls(config(() => hls))
  const frag = new Fragment(PlaylistLevelType.MAIN, SEGMENT_URL)
  frag.sn = 1
  frag.level = 0
  frag.duration = 6
  // hls.js ends the sample of a segment of 100 kb/s or more where its parsing ends.
  frag.bitrate = 4_000_000
  const SegmentLoader = hls.config.fLoader ?? hls.config.loader
  const loader = new SegmentLoader(hls.config)
  frag.stats = loader.stats
  const loaded = new Promise<LoaderStats>((resolve, reject) => {
    loader.load({ ...segmentContext(), url: SEGMENT_URL }, segmentLoadConfiguration(), {
      onSuccess: (_response, stats) => resolve(stats),
      onError: () => reject(new Error('The segment failed')),
      onTimeout: () => reject(new Error('The segment timed out')),
    })
  })
  await vi.advanceTimersByTimeAsync(firstByteAfterMs)
  segment.respond(3_000_000)
  const stats = await loaded
  hls.trigger(Events.FRAG_LOADED, {
    frag,
    part: null,
    payload: new ArrayBuffer(0),
    networkDetails: null,
  })
  // The test server sends the whole body at once, so the transfer and parsing take 300 ms together.
  stats.parsing.start = stats.loading.end
  stats.parsing.end = stats.loading.end + 300
  hls.trigger(Events.FRAG_BUFFERED, { frag, part: null, stats, id: PlaylistLevelType.MAIN })
  const estimates = { bandwidthBps: hls.bandwidthEstimate, timeToFirstByteMs: hls.ttfbEstimate }
  hls.destroy()
  return estimates
}

// What the player gives hls.js, with 30 s buffered: hls.js has no media to buffer in a test.
function playbackConfigWith30SecondsBuffered(player: () => Hls): Partial<HlsConfig> {
  return hlsPlaybackConfig({
    ...SPARED_RENDITIONS_UNHEARD,
    player: () => ({
      mainForwardBufferInfo: forwardBuffer(30),
      audioForwardBufferInfo: null,
      ttfbEstimate: player().ttfbEstimate,
    }),
    videoPreference: SDR_ONLY,
    retryPeriod: unheardRetryPeriod(),
  })
}

const STREAM = 'https://streamarr.test/api/stream/sess-1'

// A media playlist with the one six-second `segment`.
function playlistOf(segment: string): string {
  return [
    '#EXTM3U',
    '#EXT-X-TARGETDURATION:6',
    '#EXT-X-PLAYLIST-TYPE:VOD',
    '#EXTINF:6.0,',
    segment,
    '#EXT-X-ENDLIST',
    '',
  ].join('\n')
}

// One variant and two subtitle renditions, as the server lists them. jsdom has no MediaSource, so
// the variant names no codecs, which hls.js would otherwise find unsupported.
function serveTheStream() {
  server.use(
    http.get(`${STREAM}/multivariant.m3u8`, () =>
      HttpResponse.text(
        [
          '#EXTM3U',
          '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",URI="subtitles/0/stream.m3u8"',
          '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="French",LANGUAGE="fr",URI="subtitles/1/stream.m3u8"',
          '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,SUBTITLES="subs"',
          'stream.m3u8',
          '',
        ].join('\n'),
      ),
    ),
    http.get(`${STREAM}/stream.m3u8`, () => HttpResponse.text(playlistOf('segment0.m4s'))),
  )
}

// hls.js with the player's settings once it has asked for the variant's playlist, and what it reports:
// every fatal error, and every subtitle rendition that the settings keep playback going without.
async function listedStream(retryPeriod = unheardRetryPeriod()) {
  const failedRenditions: number[] = []
  const fatalErrors: string[] = []
  const hls: Hls = new Hls({
    ...hlsPlaybackConfig({
      player: () => hls,
      videoPreference: SDR_ONLY,
      onSubtitleRenditionFailed: (rendition) => failedRenditions.push(rendition),
      retryPeriod,
    }),
    // Without media, hls.js loads only once asked.
    autoStartLoad: false,
  })
  onTestFinished(() => hls.destroy())
  hls.on(Events.ERROR, (_event, data) => {
    if (data.fatal) fatalErrors.push(data.details)
  })
  hls.loadSource(`${STREAM}/multivariant.m3u8`)
  await vi.waitFor(() => expect(hls.levels).toHaveLength(1))
  hls.startLoad(0)
  return { hls, failedRenditions, fatalErrors }
}

// The same once it has loaded that playlist.
async function loadedStream(retryPeriod = unheardRetryPeriod()) {
  serveTheStream()
  const stream = await listedStream(retryPeriod)
  await vi.waitFor(() => expect(stream.hls.levels[0]?.details).toBeDefined())
  return stream
}

const FAILED_ANSWERS = {
  'a connection error': () => HttpResponse.error(),
  'HTTP 502': () => new HttpResponse(null, { status: 502 }),
  'an empty HTTP 503': () => new HttpResponse(null, { status: 503 }),
  'HTTP 500': () => new HttpResponse(null, { status: 500 }),
  'HTTP 404': () => new HttpResponse(null, { status: 404 }),
}

type FailedAnswer = keyof typeof FAILED_ANSWERS

// The stream as the server lists it, with `variants` variants of one segment each. The server
// answers each request for `failing` with `answer` until `answersAgainAtMs` have passed.
function serveAFailingStream({
  variants,
  failing,
  answer,
  answersAgainAtMs = Infinity,
}: {
  variants: number
  failing: string
  answer: FailedAnswer
  answersAgainAtMs?: number
}) {
  const answersAgainAt = Date.now() + answersAgainAtMs
  const requests: string[] = []
  const multivariant = ['#EXTM3U']
  for (let variant = 0; variant < variants; variant++) {
    multivariant.push(
      `#EXT-X-STREAM-INF:BANDWIDTH=${(variant + 1) * 1_000_000},RESOLUTION=1280x720`,
      `${variant}/stream.m3u8`,
    )
  }
  const answerFor = (path: string, body: () => Response) => {
    requests.push(path)
    if (path === failing && Date.now() < answersAgainAt) return FAILED_ANSWERS[answer]()
    return body()
  }
  server.use(
    http.get(`${STREAM}/multivariant.m3u8`, () =>
      answerFor('multivariant.m3u8', () => HttpResponse.text(multivariant.join('\n'))),
    ),
    http.get(`${STREAM}/:variant/stream.m3u8`, ({ params }) =>
      answerFor(`${String(params.variant)}/stream.m3u8`, () =>
        HttpResponse.text(playlistOf('segment0.m4s')),
      ),
    ),
    http.get(`${STREAM}/:variant/segment0.m4s`, ({ params }) =>
      answerFor(
        `${String(params.variant)}/segment0.m4s`,
        () => new HttpResponse(new ArrayBuffer(1_000)),
      ),
    ),
  )
  return requests
}

// hls.js with the player's settings loading the stream, which fetches the first segment before
// media attaches, and every network failure and fatal error it reports.
function loadingTheStream(retryPeriod = unheardRetryPeriod()) {
  const fatalErrors: string[] = []
  const networkFailures: string[] = []
  const hls: Hls = new Hls({
    ...hlsPlaybackConfig({
      ...SPARED_RENDITIONS_UNHEARD,
      player: () => hls,
      videoPreference: SDR_ONLY,
      retryPeriod,
    }),
    startFragPrefetch: true,
  })
  onTestFinished(() => hls.destroy())
  hls.on(Events.ERROR, (_event, data) => {
    if (data.type === Hls.ErrorTypes.NETWORK_ERROR) networkFailures.push(data.details)
    if (data.fatal) fatalErrors.push(data.details)
  })
  hls.loadSource(`${STREAM}/multivariant.m3u8`)
  return { fatalErrors, networkFailures }
}

// A segment that failed to load with the status `code`, as hls.js reports it.
function failedSegment(type: PlaylistLevelType, code: number): ErrorData {
  const frag = new Fragment(type, `${STREAM}/segment0`)
  frag.sn = 0
  frag.level = 0
  return {
    type: Hls.ErrorTypes.NETWORK_ERROR,
    details: Hls.ErrorDetails.FRAG_LOAD_ERROR,
    fatal: false,
    frag,
    response: { url: frag.url, code, text: '' },
    error: new Error(`HTTP Error ${code}`),
  }
}

// The media playlist that hls.js, with the player's settings, asks for first.
async function firstMediaPlaylistOf(
  variants: readonly ListedVariant[],
  videoPreference: VideoSelectionOption,
): Promise<string | undefined> {
  const { mediaPlaylists } = await loadLadder(variants, (player) =>
    hlsPlaybackConfig({
      ...SPARED_RENDITIONS_UNHEARD,
      player,
      videoPreference,
      retryPeriod: unheardRetryPeriod(),
    }),
  )
  return mediaPlaylists[0]
}

// hls.js's bandwidth estimate before and after it measures a 1.125 MB media segment of the variant
// that it starts on. The first byte arrives after 100 ms and the last after 1 s, so hls.js, which
// leaves out the time to the first byte, measures 10 Mb/s.
async function estimatesBeforeAndAfterASegment(
  variants: readonly ListedVariant[],
  config: (player: () => Hls) => Partial<HlsConfig>,
) {
  const { hls } = await loadLadder(variants, config)
  const beforeSegmentBps = hls.bandwidthEstimate
  const frag = new Fragment(PlaylistLevelType.MAIN, LADDER_URL)
  frag.sn = 0
  frag.level = hls.loadLevel
  frag.duration = 6
  const { stats } = frag
  stats.loaded = 1_125_000
  stats.loading = { start: 0, first: 100, end: 1_000 }
  hls.trigger(Events.FRAG_LOADED, {
    frag,
    part: null,
    payload: new ArrayBuffer(0),
    networkDetails: null,
  })
  hls.trigger(Events.FRAG_BUFFERED, { frag, part: null, stats, id: PlaylistLevelType.MAIN })
  return { beforeSegmentBps, afterSegmentBps: hls.bandwidthEstimate }
}

describe('hlsPlaybackConfig', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('shouldWaitForAStartingVariantsFirstSegmentWhenTheForwardBufferOutlastsTheWait', () => {
    expect(
      firstByteWaitsMs({ mainForwardBufferInfo: forwardBuffer(30), audioForwardBufferInfo: null }),
    ).toEqual([20_000])
  })

  it('shouldKeepTheDefaultWaitInReserveWhenTheForwardBufferIsShorterThanBoth', () => {
    expect(
      firstByteWaitsMs({ mainForwardBufferInfo: forwardBuffer(25), audioForwardBufferInfo: null }),
    ).toEqual([15_000])
  })

  it.each([
    {
      buffered: 'short',
      buffers: { mainForwardBufferInfo: forwardBuffer(12), audioForwardBufferInfo: null },
    },
    {
      buffered: 'empty',
      buffers: { mainForwardBufferInfo: forwardBuffer(0), audioForwardBufferInfo: null },
    },
    { buffered: 'unknown', buffers: { mainForwardBufferInfo: null, audioForwardBufferInfo: null } },
  ])('shouldWaitTheDefaultTimeWhenTheForwardBufferIs$buffered', ({ buffers }) => {
    expect(firstByteWaitsMs(buffers)).toEqual([10_000])
  })

  it('shouldWaitOnlyAsLongAsTheAudioBufferAllowsWhenAudioRunsOutFirst', () => {
    expect(
      firstByteWaitsMs({
        mainForwardBufferInfo: forwardBuffer(30),
        audioForwardBufferInfo: forwardBuffer(22),
      }),
    ).toEqual([12_000])
  })

  it('shouldKeepTheRestOfTheSegmentPolicyWhenItExtendsTheWait', () => {
    const { network } = loadSegment({
      mainForwardBufferInfo: forwardBuffer(30),
      audioForwardBufferInfo: null,
    })

    expect(network.loads.map(({ context, config }) => ({ context, config }))).toEqual([
      {
        context: segmentContext(),
        config: {
          ...segmentLoadConfiguration(),
          loadPolicy: { ...segmentLoadConfiguration().loadPolicy, maxTimeToFirstByteMs: 20_000 },
        },
      },
    ])
  })

  it('shouldReadTheForwardBufferWhenEachSegmentStartsLoading', () => {
    const buffers: ForwardBuffers = { mainForwardBufferInfo: null, audioForwardBufferInfo: null }
    const network = fakeNetworkLoader()
    const config = hlsConfigWith(
      hlsPlaybackConfig({
        ...SPARED_RENDITIONS_UNHEARD,
        player: playerWith(buffers),
        videoPreference: SDR_ONLY,
        retryPeriod: unheardRetryPeriod(),
      }),
      network,
    )
    const SegmentLoader = config.fLoader
    assert(SegmentLoader)
    const loader = new SegmentLoader(config)

    buffers.mainForwardBufferInfo = forwardBuffer(30)
    loader.load(segmentContext(), segmentLoadConfiguration(), segmentCallbacks())

    expect(network.loads.map(({ config }) => config.loadPolicy.maxTimeToFirstByteMs)).toEqual([
      20_000,
    ])
  })

  it('shouldReportTheNetworkLoadersProgressWhenHlsReadsTheSegmentLoader', () => {
    const { loader, network } = loadSegment({
      mainForwardBufferInfo: forwardBuffer(30),
      audioForwardBufferInfo: null,
    })
    const [networkLoader] = network.loaders
    assert(networkLoader)

    expect(loader.stats).toBe(networkLoader.stats)
    expect(loader.context).toBe(networkLoader.context)
  })

  it('shouldStopTheNetworkRequestWhenHlsAbortsOrDestroysTheSegmentLoader', () => {
    const { loader, network } = loadSegment({
      mainForwardBufferInfo: forwardBuffer(30),
      audioForwardBufferInfo: null,
    })
    const [networkLoader] = network.loaders
    assert(networkLoader)

    loader.abort()
    loader.destroy()

    expect(networkLoader.stats.aborted).toBe(true)
    expect(networkLoader.destroyed).toBe(true)
  })

  it('shouldLetHlsChooseAFailedVariantAgainWhenAMinuteHasPassed', () => {
    const config = hlsPlaybackConfig({
      ...SPARED_RENDITIONS_UNHEARD,
      player: playerWith({ mainForwardBufferInfo: null, audioForwardBufferInfo: null }),
      videoPreference: SDR_ONLY,
      retryPeriod: unheardRetryPeriod(),
    })

    expect(config.errorPenaltyExpireMs).toBe(60_000)
  })

  it('shouldHandTheParsedSubtitleCuesToThePlayerInsteadOfAddingTracksToTheElement', () => {
    const config = hlsPlaybackConfig({
      ...SPARED_RENDITIONS_UNHEARD,
      player: playerWith({ mainForwardBufferInfo: null, audioForwardBufferInfo: null }),
      videoPreference: SDR_ONLY,
      retryPeriod: unheardRetryPeriod(),
    })

    expect(config.renderTextTracksNatively).toBe(false)
  })

  it('shouldTimeOutWhenTheBufferRunsOutAfterASeekForwardInsideIt', async () => {
    heldSegmentResponse()
    const video = playingVideo(30)
    const { outcomes } = loadSegmentOverNetwork(video.buffers)

    await vi.advanceTimersByTimeAsync(1_000)
    video.seekForward(20)
    await vi.advanceTimersByTimeAsync(9_000)

    expect(outcomes).toEqual([{ outcome: 'timedOut', afterMs: 10_000, requestAborted: true }])
  })

  it('shouldKeepTheDefaultWaitInReserveWhenASeekForwardShortensTheBuffer', async () => {
    heldSegmentResponse()
    const video = playingVideo(30)
    const { outcomes } = loadSegmentOverNetwork(video.buffers)

    await vi.advanceTimersByTimeAsync(1_000)
    video.seekForward(4)
    await vi.advanceTimersByTimeAsync(14_999)
    const beforeTheBufferReachesTheDefaultWait = [...outcomes]
    await vi.advanceTimersByTimeAsync(1)

    expect(beforeTheBufferReachesTheDefaultWait).toEqual([])
    expect(outcomes).toEqual([{ outcome: 'timedOut', afterMs: 16_000, requestAborted: true }])
  })

  it('shouldWaitTheExtendedTimeWhenPlaybackConsumesTheBuffer', async () => {
    heldSegmentResponse()
    const { outcomes } = loadSegmentOverNetwork(playingVideo(30).buffers)

    await vi.advanceTimersByTimeAsync(20_000)

    expect(outcomes).toEqual([{ outcome: 'timedOut', afterMs: 20_000, requestAborted: true }])
  })

  it('shouldKeepLoadingTheSegmentWhenTheBufferRunsLowAfterItsFirstByte', async () => {
    const segment = heldSegmentResponse()
    const video = playingVideo(30)
    const { outcomes } = loadSegmentOverNetwork(video.buffers)

    await vi.advanceTimersByTimeAsync(15_000)
    segment.respond(1_000)
    await vi.advanceTimersByTimeAsync(0)
    video.seekForward(15)
    await vi.advanceTimersByTimeAsync(10_000)

    expect(outcomes).toEqual([{ outcome: 'loaded', afterMs: 15_000, requestAborted: false }])
  })

  it('shouldReportAnAbortWhenHlsAbortsTheSegmentLoaderWhileItWaits', async () => {
    heldSegmentResponse()
    const video = playingVideo(30)
    const { loader, outcomes } = loadSegmentOverNetwork(video.buffers)

    await vi.advanceTimersByTimeAsync(5_000)
    loader.abort()
    video.seekForward(25)
    await vi.advanceTimersByTimeAsync(20_000)

    expect(outcomes).toEqual([{ outcome: 'aborted', afterMs: 5_000, requestAborted: true }])
  })

  it('shouldLeaveAStartingVariantsWaitOutOfTheBandwidthEstimateWhenItsSegmentArrives', async () => {
    const afterStartingVariantWait = await estimatesAfterSegment({
      config: playbackConfigWith30SecondsBuffered,
      firstByteAfterMs: 15_000,
    })
    const afterPromptFirstByte = await estimatesAfterSegment({
      config: playbackConfigWith30SecondsBuffered,
      firstByteAfterMs: 100,
    })

    expect(afterStartingVariantWait).toEqual(afterPromptFirstByte)
  })

  it('shouldEstimateBandwidthAsHlsDoesWhenTheFirstByteArrivesWithinTheDefaultWait', async () => {
    const withPlaybackConfig = await estimatesAfterSegment({
      config: playbackConfigWith30SecondsBuffered,
      firstByteAfterMs: 5_000,
    })
    const withHlsDefaults = await estimatesAfterSegment({
      config: () => ({}),
      firstByteAfterMs: 5_000,
    })

    expect(withPlaybackConfig).toEqual(withHlsDefaults)
  })

  it('shouldStartOnTheFirstListedVariantWhenItPeaksAbove5MbpsOverTheVariantsBeneathIt', async () => {
    expect(await firstMediaPlaylistOf(COPY_LADDER, SDR_ONLY)).toBe('stream.m3u8')
  })

  it('shouldStartOnTheTopVariantInTheAllowedRangeWhenTheFirstListedVariantIsOutsideIt', async () => {
    const pqCopyAboveSdrEncodes: ListedVariant[] = [
      { ...COPY_LADDER[0], range: 'PQ' },
      { playlist: '1080p/stream.m3u8', bandwidth: 6_153_600, height: 1080, range: 'SDR' },
      ...COPY_LADDER.slice(1),
    ]

    expect(await firstMediaPlaylistOf(pqCopyAboveSdrEncodes, SDR_ONLY)).toBe('1080p/stream.m3u8')
  })

  it('shouldEstimateFromTheMeasuredSegmentWhenOneLoadsAfterStartingFromTheFirstListedVariant', async () => {
    const withPlaybackConfig = await estimatesBeforeAndAfterASegment(COPY_LADDER, (player) =>
      hlsPlaybackConfig({
        ...SPARED_RENDITIONS_UNHEARD,
        player,
        videoPreference: SDR_ONLY,
        retryPeriod: unheardRetryPeriod(),
      }),
    )
    const withHlsDefaults = await estimatesBeforeAndAfterASegment(COPY_LADDER, () => ({}))

    expect(withPlaybackConfig.beforeSegmentBps).toBe(20_000_000)
    expect(withHlsDefaults.beforeSegmentBps).toBe(5_000_000)
    expect(withPlaybackConfig.afterSegmentBps).toBeCloseTo(10_000_000, 0)
    expect(withPlaybackConfig.afterSegmentBps).toBe(withHlsDefaults.afterSegmentBps)
  })

  describe('when a restarting server cannot answer a stream request', () => {
    const RESTART_ANSWERS: FailedAnswer[] = ['a connection error', 'HTTP 502', 'an empty HTTP 503']
    const REQUESTS = [
      { request: 'the first segment', path: '0/segment0.m4s', failure: 'fragLoadError' },
      { request: 'the variant playlist', path: '0/stream.m3u8', failure: 'levelLoadError' },
      {
        request: 'the multivariant playlist',
        path: 'multivariant.m3u8',
        failure: 'manifestLoadError',
      },
    ]

    // A retry period whose start and end the test hears.
    function heardRetryPeriod() {
      const onStarted = vi.fn()
      const onOutlasted = vi.fn()
      return { period: createRetryPeriod({ onStarted, onOutlasted }), onStarted, onOutlasted }
    }

    it.each(
      REQUESTS.flatMap((request) => RESTART_ANSWERS.map((answer) => ({ ...request, answer }))),
    )(
      'shouldRetryUntilTheRetryPeriodEndsWhenTheServerAnswers($answer, $request)',
      async ({ path, answer, failure }) => {
        const requests = serveAFailingStream({ variants: 1, failing: path, answer })
        const { period, onStarted, onOutlasted } = heardRetryPeriod()
        const { fatalErrors } = loadingTheStream(period)
        const tries = () => requests.filter((requested) => requested === path).length

        await vi.waitFor(() => expect(requests).toContain(path))
        expect(onStarted).toHaveBeenCalledOnce()
        await vi.advanceTimersByTimeAsync(45_000)
        const triesIn45Seconds = tries()
        await vi.advanceTimersByTimeAsync(14_900)
        expect(tries()).toBeGreaterThan(triesIn45Seconds)
        expect(onOutlasted).not.toHaveBeenCalled()
        expect(fatalErrors).toEqual([])
        await vi.advanceTimersByTimeAsync(100)
        expect(onOutlasted).toHaveBeenCalledOnce()
        await vi.advanceTimersByTimeAsync(10_000)

        expect(fatalErrors).toEqual([failure])
      },
    )

    it.each(RESTART_ANSWERS)(
      'shouldParseTheSegmentWhenTheServerAnswersAgainWithinTheRetryPeriod(%s)',
      async (answer) => {
        const path = '0/segment0.m4s'
        const requests = serveAFailingStream({
          variants: 1,
          failing: path,
          answer,
          answersAgainAtMs: 50_000,
        })
        const { fatalErrors, networkFailures } = loadingTheStream()

        await vi.waitFor(() => expect(requests).toContain(path))
        await vi.advanceTimersByTimeAsync(70_000)

        expect(networkFailures.length).toBeGreaterThan(0)
        expect(new Set(networkFailures)).toEqual(new Set([Hls.ErrorDetails.FRAG_LOAD_ERROR]))
        // The test server's bytes hold no media, which hls.js finds only once it has loaded them.
        expect(fatalErrors).toEqual([Hls.ErrorDetails.FRAG_PARSING_ERROR])
      },
    )

    it.each(RESTART_ANSWERS)(
      'shouldKeepToTheVariantThroughoutTheRetryPeriod(%s)',
      async (answer) => {
        const requests = serveAFailingStream({ variants: 2, failing: '0/segment0.m4s', answer })
        loadingTheStream()

        await vi.waitFor(() => expect(requests).toContain('0/segment0.m4s'))
        await vi.advanceTimersByTimeAsync(59_900)
        expect(requests).not.toContain('1/segment0.m4s')
        await vi.advanceTimersByTimeAsync(10_000)

        expect(requests).toContain('1/segment0.m4s')
      },
    )

    it.each([
      { answer: 'HTTP 500', triesOfTheFirstVariant: 7 },
      { answer: 'HTTP 404', triesOfTheFirstVariant: 1 },
    ] satisfies { answer: FailedAnswer; triesOfTheFirstVariant: number }[])(
      'shouldTryAnotherVariantsSegmentAfterHlsRetries($answer, tries=$triesOfTheFirstVariant)',
      async ({ answer, triesOfTheFirstVariant }) => {
        const requests = serveAFailingStream({ variants: 2, failing: '0/segment0.m4s', answer })
        loadingTheStream()

        await vi.waitFor(() => expect(requests).toContain('0/segment0.m4s'))
        await vi.advanceTimersByTimeAsync(70_000)

        const segments = requests.filter((requested) => requested.endsWith('segment0.m4s'))
        expect(segments.indexOf('1/segment0.m4s')).toBe(triesOfTheFirstVariant)
      },
    )
  })

  describe('when the viewer picks subtitles after Off', () => {
    // The French rendition, whose first segment the server refuses `refusals` times; the video's never arrives.
    function serveFrench({ refusals = 0 } = {}) {
      const french = { requests: 0 }
      server.use(
        http.get(`${STREAM}/segment0.m4s`, () => delay('infinite')),
        http.get(`${STREAM}/subtitles/:rendition/stream.m3u8`, () =>
          HttpResponse.text(playlistOf('segment0.vtt')),
        ),
        http.get(`${STREAM}/subtitles/1/segment0.vtt`, () => {
          french.requests += 1
          return french.requests <= refusals
            ? new HttpResponse(null, { status: 503 })
            : HttpResponse.text('WEBVTT\n\n')
        }),
      )
      return french
    }

    function pickFrenchAfterOff(hls: Hls) {
      // jsdom plays no video, and until one has started hls.js takes a requested segment as watched.
      vi.spyOn(hls, 'hasEnoughToStart', 'get').mockReturnValue(true)
      hls.trigger(Events.MEDIA_ATTACHED, { media: document.createElement('video') })
      hls.subtitleTrack = 0
      hls.subtitleTrack = -1
      hls.subtitleTrack = 1
    }

    it('shouldAskForARefusedSegmentAgainWhenTheVideoPlays', async () => {
      const { hls, failedRenditions } = await loadedStream()
      const french = serveFrench({ refusals: 1 })

      pickFrenchAfterOff(hls)

      await vi.waitFor(() => expect(french.requests).toBe(2), { timeout: 4_000 })
      expect(failedRenditions).toEqual([])
    })

    it('shouldLoadThemWhenTheirPlaylistArrivesBeforeTheVideos', async () => {
      serveTheStream()
      const french = serveFrench()
      const videoPlaylist = deferred()
      server.use(
        http.get(`${STREAM}/stream.m3u8`, async () => {
          await videoPlaylist.promise
          return HttpResponse.text(playlistOf('segment0.m4s'))
        }),
      )
      const { hls } = await listedStream()
      const loaded: number[] = []
      hls.on(Events.SUBTITLE_TRACK_LOADED, (_event, { id }) => loaded.push(id))

      pickFrenchAfterOff(hls)
      await vi.waitFor(() => expect(loaded).toEqual([1]))
      await vi.advanceTimersByTimeAsync(0)
      videoPlaylist.resolve()

      await vi.waitFor(() => expect(french.requests).toBe(1), { timeout: 4_000 })
    })
  })

  describe('when hls.js gives up on a subtitle rendition', () => {
    it('shouldKeepPlayingAndNameTheRenditionOnceHlsStopsRetryingItsPlaylist', async () => {
      const requests: string[] = []
      server.use(
        http.get(`${STREAM}/subtitles/0/stream.m3u8`, ({ request }) => {
          requests.push(request.url)
          return new HttpResponse(null, { status: 404 })
        }),
      )
      const { hls, failedRenditions, fatalErrors } = await loadedStream()

      hls.subtitleTrack = 0

      await vi.waitFor(() => expect(requests).toHaveLength(1))
      expect(failedRenditions).toEqual([])
      await vi.advanceTimersByTimeAsync(10_000)
      expect(requests).toHaveLength(3)
      expect(failedRenditions).toEqual([0])
      expect(fatalErrors).toEqual([])
    })

    it('shouldKeepPlayingAndNameTheRenditionWhenHlsGivesUpOnASubtitleSegment', async () => {
      const { hls, failedRenditions, fatalErrors } = await loadedStream()

      hls.trigger(Events.ERROR, failedSegment(PlaylistLevelType.SUBTITLE, 404))

      expect(failedRenditions).toEqual([0])
      expect(fatalErrors).toEqual([])
    })

    it('shouldNameNoRenditionWhileHlsRetriesASubtitleSegment', async () => {
      const { hls, failedRenditions, fatalErrors } = await loadedStream()

      hls.trigger(Events.ERROR, failedSegment(PlaylistLevelType.SUBTITLE, 500))

      expect(failedRenditions).toEqual([])
      expect(fatalErrors).toEqual([])
    })

    it.each([
      { during: 'no restart', retryPeriod: unheardRetryPeriod },
      { during: 'a restart', retryPeriod: restartingRetryPeriod },
    ])(
      'shouldNameTheRenditionOnceHlsStopsRetryingASubtitleSegmentThatAnswers503($during)',
      async ({ retryPeriod }) => {
        const { hls, failedRenditions, fatalErrors } = await loadedStream(retryPeriod())

        for (let tries = 1; tries < 7; tries++) {
          hls.trigger(Events.ERROR, failedSegment(PlaylistLevelType.SUBTITLE, 503))
        }
        expect(failedRenditions).toEqual([])
        hls.trigger(Events.ERROR, failedSegment(PlaylistLevelType.SUBTITLE, 503))

        expect(failedRenditions).toEqual([0])
        expect(fatalErrors).toEqual([])
      },
    )

    it('shouldStillFailPlaybackWhenHlsGivesUpOnAVideoSegment', async () => {
      const { hls, failedRenditions, fatalErrors } = await loadedStream()

      hls.trigger(Events.ERROR, failedSegment(PlaylistLevelType.MAIN, 404))

      expect(fatalErrors).toEqual([Hls.ErrorDetails.FRAG_LOAD_ERROR])
      expect(failedRenditions).toEqual([])
    })
  })
})
