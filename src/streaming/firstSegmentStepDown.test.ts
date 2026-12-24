import Hls, { Events, Fragment, PlaylistLevelType, type VideoSelectionOption } from 'hls.js'
import { HttpResponse, http } from 'msw'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { deferred } from '../test/deferred'
import {
  COPY_LADDER,
  LADDER_URL,
  type ListedVariant,
  loadLadder,
  type SegmentRequest,
} from '../test/hlsLadder'
import { server } from '../test/server'
import { stepDownFromASlowFirstSegment } from './firstSegmentStepDown'
import { hlsPlaybackConfig } from './hlsPlaybackConfig'
import { createRetryPeriod } from './retryPeriod'

// The 20 Mb/s copy's six-second first segment.
const COPY_SEGMENT_BYTES = 15_000_000
// How often hls.js looks for something to load.
const HLS_TICK_MS = 100
// How often the test link delivers bytes.
const DELIVERY_MS = 50
// A delivery that shows the copy's first segment cannot arrive in time: at 2 Mb/s it needs 60 s.
const TOO_SLOW = { bitsPerSecond: 2_000_000, forMs: 3_100 }
// The body of an HTTP error, which names no length.
const AN_ERROR_PAGE = { bitsPerSecond: 20_000, forMs: DELIVERY_MS, contentLength: 0 }

const SDR_ONLY: VideoSelectionOption = { preferHDR: false, allowedVideoRanges: ['SDR'] }
const PREFERRING_PQ: VideoSelectionOption = { preferHDR: true, allowedVideoRanges: ['SDR', 'PQ'] }

const PQ_COPY_ABOVE_SDR_ENCODES: readonly ListedVariant[] = [
  { ...COPY_LADDER[0], range: 'PQ' },
  ...COPY_LADDER.slice(1),
]
const HEVC_COPY_ABOVE_H264_ENCODES: readonly ListedVariant[] = [
  { ...COPY_LADDER[0], codecs: 'hvc1.1.6.L123.B0,mp4a.40.2' },
  ...COPY_LADDER.slice(1),
]

const COPY_BESIDE_A_4K_VARIANT: readonly ListedVariant[] = [
  ...COPY_LADDER,
  {
    playlist: '2160p/stream.m3u8',
    bandwidth: 40_000_000,
    height: 2160,
    range: 'SDR',
    codecs: 'hvc1.1.6.L153.B0,mp4a.40.2',
  },
]
// The server's default encodes, the variant nearest 2 Mb/s listed first (ADR 0066).
const ENCODE_LADDER: readonly ListedVariant[] = [
  { playlist: '480p/stream.m3u8', bandwidth: 1_953_600, height: 480, range: 'SDR' },
  { playlist: '1080p/stream.m3u8', bandwidth: 6_153_600, height: 1080, range: 'SDR' },
  ...COPY_LADDER.slice(1),
]

interface Start {
  ladder?: readonly ListedVariant[]
  videoPreference?: VideoSelectionOption
  /** The element's readyState when the segment starts loading. */
  readyState?: number
  /** How much of the startup limit is left when the segment starts loading. */
  startupLeftMs?: number
}

// hls.js with the player's settings and the step down, attached to an element that has no data, once
// it asks for the first segment of the ladder's first-listed variant.
async function startPlayer({
  ladder = COPY_LADDER,
  videoPreference = SDR_ONLY,
  readyState = HTMLMediaElement.HAVE_NOTHING,
  startupLeftMs = 28_000,
}: Start = {}) {
  const video = document.createElement('video')
  Object.defineProperty(video, 'readyState', { value: readyState })
  let startupEndsAt = Number.POSITIVE_INFINITY
  const { hls, mediaPlaylists, segments } = await loadLadder(
    ladder,
    (player) =>
      hlsPlaybackConfig({
        player,
        videoPreference,
        onSubtitleRenditionFailed: () => undefined,
        retryPeriod: createRetryPeriod({
          onStarted: () => undefined,
          onOutlasted: () => undefined,
        }),
      }),
    (player) => {
      stepDownFromASlowFirstSegment({
        hls: player,
        video,
        startupRemainingMs: () => startupEndsAt - performance.now(),
      })
      player.attachMedia(video)
    },
  )
  await vi.waitFor(() => expect(segments).toHaveLength(2))
  startupEndsAt = performance.now() + startupLeftMs
  const [initializationSegment, firstSegment] = segments
  return { hls, mediaPlaylists, segments, initializationSegment, firstSegment }
}

interface Transfer {
  bitsPerSecond: number
  forMs: number
  /** The length that the response names; 0 when it names none. */
  contentLength?: number
}

// Delivers the segment's bytes as a link of `bitsPerSecond` does, for `forMs`, as hls.js's loader
// reports them.
async function deliver(
  { stats }: SegmentRequest,
  { bitsPerSecond, forMs, contentLength = COPY_SEGMENT_BYTES }: Transfer,
) {
  for (let delivered = 0; delivered < forMs; delivered += DELIVERY_MS) {
    await vi.advanceTimersByTimeAsync(DELIVERY_MS)
    stats.loading.first ||= performance.now()
    stats.total = contentLength
    stats.loaded += (bitsPerSecond / 8) * (DELIVERY_MS / 1000)
  }
}

// The height of the variant whose segments hls.js loads.
function loadingHeight(hls: Hls): number | undefined {
  return hls.levels[hls.loadLevel]?.height
}

describe('stepDownFromASlowFirstSegment', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('shouldStartOnTheLowestVariantWhenTheFirstSegmentsBytesShowItCannotArriveWithinTheStartupLimit', async () => {
    const { hls, mediaPlaylists, firstSegment } = await startPlayer()

    await deliver(firstSegment, TOO_SLOW)

    expect(loadingHeight(hls)).toBe(360)
    await vi.waitFor(() => expect(mediaPlaylists).toEqual(['stream.m3u8', '360p/stream.m3u8']))
  })

  it('shouldKeepTheFirstListedVariantWhenItsFirstSegmentArrivesWithinTheStartupLimit', async () => {
    const { hls, mediaPlaylists, firstSegment } = await startPlayer()

    // At 10 Mb/s the copy's segment needs 12 s.
    await deliver(firstSegment, { bitsPerSecond: 10_000_000, forMs: 12_000 })
    firstSegment.arrive()
    await vi.advanceTimersByTimeAsync(15_000)

    expect(loadingHeight(hls)).toBe(1080)
    expect(mediaPlaylists).toEqual(['stream.m3u8'])
  })

  it('shouldStartOnTheLowestVariantWhenLessOfTheStartupLimitIsLeftThanTheFirstSegmentNeeds', async () => {
    const { hls, firstSegment } = await startPlayer({ startupLeftMs: 10_000 })

    await deliver(firstSegment, { bitsPerSecond: 10_000_000, forMs: 3_100 })

    expect(loadingHeight(hls)).toBe(360)
  })

  // The server holds a first segment that it has not stored yet, so silence tells nothing of the link.
  it('shouldKeepTheFirstListedVariantWhileNoByteOfItsFirstSegmentArrives', async () => {
    const { hls, mediaPlaylists } = await startPlayer()

    await vi.advanceTimersByTimeAsync(27_000)

    expect(loadingHeight(hls)).toBe(1080)
    expect(mediaPlaylists).toEqual(['stream.m3u8'])
  })

  it('shouldStartOnTheLowestVariantWhenTheFirstSegmentsBytesStopUntilTheRestCannotArriveInTime', async () => {
    const { hls, firstSegment } = await startPlayer()

    // A quarter of the segment arrives in 3 s, and then nothing. Once 4 s more have passed, the
    // other three quarters need 21 s at the rate since the first byte, and 21 s are left.
    await deliver(firstSegment, { bitsPerSecond: 10_000_000, forMs: 3_000 })
    await vi.advanceTimersByTimeAsync(3_800)
    const whileTheRestCouldArrive = loadingHeight(hls)
    await vi.advanceTimersByTimeAsync(400)

    expect(whileTheRestCouldArrive).toBe(1080)
    expect(loadingHeight(hls)).toBe(360)
  })

  // The server holds a starting variant's first segment until it has stored it, so the segment's
  // first byte can come seconds after its request.
  it.each([
    { firstByteAfter: 'NoWait', waitMs: 0 },
    { firstByteAfter: 'TheServersHold', waitMs: 4_000 },
  ])(
    'shouldJudgeTheFirstSegmentsRateOnlyOnceHalfItsDurationHasPassedSinceItsFirstByteWhenThatComesAfter$firstByteAfter',
    async ({ waitMs }) => {
      const { hls, firstSegment } = await startPlayer()

      await vi.advanceTimersByTimeAsync(waitMs)
      // Its first second alone would take 240 s for the whole segment; the rest arrives in 3 s more.
      await deliver(firstSegment, { bitsPerSecond: 500_000, forMs: 1_000 })
      await deliver(firstSegment, { bitsPerSecond: 40_000_000, forMs: 3_000 })
      firstSegment.arrive()

      expect(loadingHeight(hls)).toBe(1080)
    },
  )

  // At the copy's bitrate six seconds are 15 MB, which need 60 s at 2 Mb/s, and 5 MB need 20 s.
  it.each([
    { length: 'TheLengthThatTheResponseNames', contentLength: 5_000_000, height: 1080 },
    { length: 'TheVariantsBitrateWithoutThatLength', contentLength: 0, height: 360 },
  ])('shouldProjectFrom$length', async ({ contentLength, height }) => {
    const { hls, firstSegment } = await startPlayer()

    await deliver(firstSegment, { ...TOO_SLOW, contentLength })

    expect(loadingHeight(hls)).toBe(height)
  })

  // hls.js asks for the failed playlist again after 1 s and 2 s more, then goes back to the copy and
  // keeps the lowest variant out of its choices. It asks for the copy's first segment no second time.
  it('shouldStartOnTheLowestVariantLeftWhenTheLowestVariantFailsWhileTheFirstSegmentKeepsLoading', async () => {
    const { hls, mediaPlaylists, firstSegment } = await startPlayer()
    server.use(
      http.get(`${LADDER_URL}360p/stream.m3u8`, () => {
        mediaPlaylists.push('360p/stream.m3u8')
        return new HttpResponse(null, { status: 500 })
      }),
    )

    // The step down comes at about 3 s and its last failure 3 s later; the bytes go on arriving.
    await deliver(firstSegment, { bitsPerSecond: 2_000_000, forMs: 8_000 })

    expect(loadingHeight(hls)).toBe(720)
    expect(mediaPlaylists).toEqual([
      'stream.m3u8',
      '360p/stream.m3u8',
      '360p/stream.m3u8',
      '360p/stream.m3u8',
      '720p/stream.m3u8',
    ])
  })

  // Once 360p has failed, hls.js moves up to 1080p. The lowest variant left is then the first-listed
  // one, whose playlist hls.js holds.
  it('shouldGoBackToTheFirstListedVariantWhenHlsMovedUpFromAFailedLowerOneToASlowSegment', async () => {
    const { hls, mediaPlaylists, segments, initializationSegment } = await startPlayer({
      ladder: ENCODE_LADDER,
    })
    initializationSegment.arrive()
    server.use(
      http.get(`${LADDER_URL}360p/stream.m3u8`, () => new HttpResponse(null, { status: 500 })),
    )
    // 360p fails for the last time 3 s after the step down, which comes at about 3 s.
    await deliver(segments[1], { bitsPerSecond: 200_000, forMs: 6_500, contentLength: 0 })
    const [, , initializationOf1080p, segmentOf1080p] = segments
    initializationOf1080p.arrive()

    await deliver(segmentOf1080p, { bitsPerSecond: 200_000, forMs: 3_300, contentLength: 0 })

    expect(segments.map(({ path }) => path)).toEqual([
      '480p/init.mp4',
      '480p/segment0.m4s',
      '1080p/init.mp4',
      '1080p/segment0.m4s',
      '480p/segment0.m4s',
    ])
    expect(segmentOf1080p.stats.aborted).toBe(true)
    expect(mediaPlaylists).toEqual(['480p/stream.m3u8', '1080p/stream.m3u8'])
    expect(hls.autoLevelEnabled).toBe(true)
  })

  // As on a stream with one variant, the first segment keeps loading.
  it('shouldKeepLoadingTheFirstSegmentWhenEveryLowerVariantFails', async () => {
    const { hls, mediaPlaylists, firstSegment } = await startPlayer()
    server.use(
      http.get(`${LADDER_URL}:variant/stream.m3u8`, ({ params }) => {
        mediaPlaylists.push(`${String(params.variant)}/stream.m3u8`)
        return new HttpResponse(null, { status: 500 })
      }),
    )

    await deliver(firstSegment, { bitsPerSecond: 2_000_000, forMs: 12_000 })

    expect(loadingHeight(hls)).toBe(1080)
    expect(mediaPlaylists).toEqual([
      'stream.m3u8',
      '360p/stream.m3u8',
      '360p/stream.m3u8',
      '360p/stream.m3u8',
      '720p/stream.m3u8',
      '720p/stream.m3u8',
      '720p/stream.m3u8',
    ])
  })

  it.each([
    { sharing: 'VideoRange', ladder: PQ_COPY_ABOVE_SDR_ENCODES, videoPreference: PREFERRING_PQ },
    { sharing: 'Codecs', ladder: HEVC_COPY_ABOVE_H264_ENCODES, videoPreference: SDR_ONLY },
  ])(
    'shouldKeepLoadingTheFirstSegmentWhenNoLowerVariantSharesIts$sharing',
    async ({ ladder, videoPreference }) => {
      const { hls, mediaPlaylists, firstSegment } = await startPlayer({ ladder, videoPreference })

      await deliver(firstSegment, TOO_SLOW)

      expect(mediaPlaylists).toEqual(['stream.m3u8'])
      expect(loadingHeight(hls)).toBe(1080)
    },
  )

  // hls.js removes a variant once the browser says that it cannot decode it. The other variants move
  // up in its list, and the removed variant's segment loads on until hls.js loads another.
  it.each([
    { removedIndexNames: 'NoVariant', ladder: COPY_LADDER },
    { removedIndexNames: 'AnotherVariant', ladder: COPY_BESIDE_A_4K_VARIANT },
  ])(
    'shouldStillStepDownToTheLowestVariantLeftWhenHlsRemovesTheLoadingVariantAndItsIndexNames$removedIndexNames',
    async ({ ladder }) => {
      const { hls, firstSegment } = await startPlayer({ ladder })
      const answered = deferred()
      server.use(
        http.get(`${LADDER_URL}360p/stream.m3u8`, async () => {
          await answered.promise
          return new HttpResponse(null, { status: 500 })
        }),
      )
      const copy = hls.loadLevel
      await deliver(firstSegment, TOO_SLOW)

      hls.removeLevel(copy)
      answered.resolve()
      // 360p fails for the last time after 3 s.
      await deliver(firstSegment, { ...TOO_SLOW, forMs: 3_500 })

      expect(loadingHeight(hls)).toBe(720)
    },
  )

  it('shouldWatchTheVariantThatHlsLoadsInPlaceOfARemovedOne', async () => {
    const { hls, segments, initializationSegment, firstSegment } = await startPlayer()
    initializationSegment.arrive()
    const answered = deferred()
    server.use(
      http.get(`${LADDER_URL}720p/stream.m3u8`, async () => {
        await answered.promise
        return undefined
      }),
    )
    await deliver(firstSegment, { bitsPerSecond: 10_000_000, forMs: 3_500, contentLength: 0 })

    hls.removeLevel(hls.loadLevel)
    await vi.advanceTimersByTimeAsync(500)
    answered.resolve()
    await vi.waitFor(() => expect(segments.length).toBeGreaterThan(2))
    const replacement = segments.at(-1)!
    await deliver(replacement, { bitsPerSecond: 200_000, forMs: 3_300, contentLength: 0 })

    expect(replacement.path).toBe('720p/segment0.m4s')
    expect(loadingHeight(hls)).toBe(360)
  })

  // hls.js gives the segments of a playlist the index that the variant had when it asked for the
  // playlist. Once hls.js has removed 360p, that index names the copy.
  it('shouldStayOnTheLowestVariantLeftWhenHlsRemovedALowerOneWhileItsPlaylistLoaded', async () => {
    const { hls, segments, initializationSegment, firstSegment } = await startPlayer()
    initializationSegment.arrive()
    const answered = deferred()
    server.use(
      http.get(`${LADDER_URL}360p/stream.m3u8`, () => new HttpResponse(null, { status: 500 })),
      http.get(`${LADDER_URL}720p/stream.m3u8`, async () => {
        await answered.promise
        return undefined
      }),
    )
    // 360p fails for the last time 3 s after the step down, which comes at about 3 s.
    await deliver(firstSegment, { ...TOO_SLOW, forMs: 8_000 })
    // hls.js must not look for something else to load between the removal and the playlist.
    const loaded = new Promise((resolve) => hls.once(Events.LEVEL_LOADED, resolve))
    hls.removeLevel(0)
    answered.resolve()
    await loaded
    await vi.waitFor(() => expect(segments).toHaveLength(4))
    const [, , initializationOf720p, segmentOf720p] = segments
    initializationOf720p.arrive()

    // The segment needs 15 s at 1.5 Mb/s, and 20 s are left.
    await deliver(segmentOf720p, { bitsPerSecond: 1_500_000, forMs: 5_000, contentLength: 0 })

    expect(segmentOf720p.path).toBe('720p/segment0.m4s')
    expect(segments).toHaveLength(4)
  })

  it('shouldLeaveASegmentAloneWhenTheElementHasDataAlready', async () => {
    const { hls, firstSegment } = await startPlayer({ readyState: HTMLMediaElement.HAVE_METADATA })

    await deliver(firstSegment, TOO_SLOW)

    expect(loadingHeight(hls)).toBe(1080)
  })

  it('shouldLeaveTheFirstSegmentAloneOnceHlsAbortsItsLoad', async () => {
    const { hls, firstSegment } = await startPlayer()

    hls.stopLoad()
    await deliver(firstSegment, TOO_SLOW)

    expect(loadingHeight(hls)).toBe(1080)
  })

  // As after a seek before the element has data: hls.js aborts the load and loads another segment.
  it('shouldWatchTheSegmentThatHlsLoadsInPlaceOfAnAbortedOne', async () => {
    const { hls, segments, initializationSegment } = await startPlayer()
    initializationSegment.arrive()
    await vi.advanceTimersByTimeAsync(1_000)

    hls.stopLoad()
    hls.startLoad()
    await vi.waitFor(() => expect(segments).toHaveLength(3))
    await deliver(segments[2], TOO_SLOW)

    expect(segments[2].path).toBe('segment0.m4s')
    expect(loadingHeight(hls)).toBe(360)
  })

  // A server that is away fails as 503 does.
  it.each([500, 503])(
    'shouldKeepTheFirstListedVariantWhileHlsWaitsToAskAgainForItsFailedFirstSegmentAfterHttp%s',
    async (status) => {
      const { hls, mediaPlaylists, segments, initializationSegment } = await startPlayer()
      initializationSegment.arrive()

      // hls.js waits longer after each failure.
      for (const waitMs of [1_000, 2_000, 4_000]) {
        const request = segments.at(-1)!
        await deliver(request, AN_ERROR_PAGE)
        request.fail(status)
        await vi.advanceTimersByTimeAsync(waitMs + HLS_TICK_MS)
      }

      expect(loadingHeight(hls)).toBe(1080)
      expect(mediaPlaylists).toEqual(['stream.m3u8'])
      expect(segments.map(({ path }) => path)).toEqual([
        'init.mp4',
        'segment0.m4s',
        'segment0.m4s',
        'segment0.m4s',
        'segment0.m4s',
      ])
    },
  )

  it.each([
    { failure: 'Fails', end: (request: SegmentRequest) => request.fail(500) },
    { failure: 'TimesOut', end: (request: SegmentRequest) => request.timeOut() },
  ])(
    'shouldJudgeTheNextRequestForTheFirstSegmentOnItsOwnTransferWhenTheFirstRequest$failure',
    async ({ end }) => {
      const { hls, segments, initializationSegment, firstSegment } = await startPlayer()
      initializationSegment.arrive()
      await deliver(firstSegment, { ...TOO_SLOW, forMs: 2_000 })
      end(firstSegment)
      await vi.advanceTimersByTimeAsync(1_000 + HLS_TICK_MS)

      expect(segments).toHaveLength(3)
      await deliver(segments[2], { ...TOO_SLOW, forMs: 2_900 })
      const beforeHalfItsDuration = loadingHeight(hls)
      await deliver(segments[2], { ...TOO_SLOW, forMs: 300 })

      expect(beforeHalfItsDuration).toBe(1080)
      expect(loadingHeight(hls)).toBe(360)
    },
  )

  // An audio rendition's segment carries the audio track's index where a media segment carries its
  // variant's. Every variant's initialization segment is as small, so the lowest's comes no sooner.
  it.each([
    { event: 'AudioSegmentStartsLoading', type: PlaylistLevelType.AUDIO, sn: 0 },
    {
      event: 'InitializationSegmentStartsLoading',
      type: PlaylistLevelType.MAIN,
      sn: 'initSegment',
    },
  ] as const)('shouldKeepWatchingTheFirstSegmentWhenAn$event', async ({ type, sn }) => {
    const { hls, firstSegment } = await startPlayer()
    const other = new Fragment(type, `${LADDER_URL}other.m4s`)
    other.sn = sn
    other.level = 0

    hls.trigger(Events.FRAG_LOADING, { frag: other, targetBufferTime: 0 })
    await deliver(firstSegment, TOO_SLOW)

    expect(loadingHeight(hls)).toBe(360)
  })

  it.each([
    { end: 'Arrived', settle: (request: SegmentRequest) => request.arrive() },
    { end: 'Failed', settle: (request: SegmentRequest) => request.fail(500) },
  ])('shouldStopWatchingOnceTheFirstSegmentHas$end', async ({ settle }) => {
    const { firstSegment } = await startPlayer()
    // One is the watch; hls.js's own abandon check runs on until hls.js reports the segment loaded.
    const timersWhileItLoads = vi.getTimerCount()

    settle(firstSegment)
    // hls.js asks again for a failed segment after 1 s.
    await vi.advanceTimersByTimeAsync(500)

    expect(vi.getTimerCount()).toBe(timersWhileItLoads - 1)
  })

  it('shouldStopWatchingWhenHlsIsDestroyed', async () => {
    const { hls } = await startPlayer()

    hls.destroy()
    await vi.advanceTimersByTimeAsync(1_000)

    expect(vi.getTimerCount()).toBe(0)
  })
})
