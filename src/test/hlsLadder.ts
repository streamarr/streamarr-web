import Hls, {
  type HlsConfig,
  type Loader,
  type LoaderCallbacks,
  type LoaderConfiguration,
  type LoaderContext,
  LoadStats,
  type VideoRange,
} from 'hls.js'
import { HttpResponse, http } from 'msw'
import { expect, onTestFinished, vi } from 'vitest'
import { server } from './server'

export const LADDER_URL = 'https://streamarr.test/api/stream/ladder/'

export interface ListedVariant {
  /** The variant's media playlist, relative to the multivariant playlist. */
  playlist: string
  bandwidth: number
  height: number
  range: VideoRange
  /** The variant's CODECS; H.264 and AAC unless named. */
  codecs?: string
}

// A copy of a 1080p source that peaks at 20 Mb/s, listed first as the server lists a copy in Auto
// (streamarr/streamarr-server#759), above its 720p and 360p H.264 encodes: each encode's tier video
// bitrate plus 128 kb/s of audio, and 20% over that for its peak.
export const COPY_LADDER: readonly ListedVariant[] = [
  { playlist: 'stream.m3u8', bandwidth: 20_000_000, height: 1080, range: 'SDR' },
  { playlist: '720p/stream.m3u8', bandwidth: 3_753_600, height: 720, range: 'SDR' },
  { playlist: '360p/stream.m3u8', bandwidth: 1_113_600, height: 360, range: 'SDR' },
]

function multivariantOf(variants: readonly ListedVariant[]): string {
  return [
    '#EXTM3U',
    ...variants.flatMap(
      ({ playlist, bandwidth, height, range, codecs = 'avc1.640028,mp4a.40.2' }) => [
        `#EXT-X-STREAM-INF:BANDWIDTH=${bandwidth},RESOLUTION=${Math.round((height * 16) / 9)}x${height},CODECS="${codecs}",VIDEO-RANGE=${range}`,
        playlist,
      ],
    ),
    '',
  ].join('\n')
}

const ONE_SEGMENT_MEDIA_PLAYLIST = [
  '#EXTM3U',
  '#EXT-X-TARGETDURATION:6',
  '#EXT-X-PLAYLIST-TYPE:VOD',
  '#EXT-X-MAP:URI="init.mp4"',
  '#EXTINF:6.0,',
  'segment0.m4s',
  '#EXT-X-ENDLIST',
  '',
].join('\n')

/** A segment that hls.js asks for, as its network loader reports it. The test answers it. */
export class SegmentRequest implements Loader<LoaderContext> {
  context: LoaderContext | null = null
  readonly stats = new LoadStats()
  private callbacks: LoaderCallbacks<LoaderContext> | null = null

  /** The segment's path, relative to the multivariant playlist. */
  get path(): string {
    return this.asked().context.url.slice(LADDER_URL.length)
  }

  load(
    context: LoaderContext,
    _config: LoaderConfiguration,
    callbacks: LoaderCallbacks<LoaderContext>,
  ) {
    this.context = context
    this.callbacks = callbacks
    this.stats.loading.start = performance.now()
  }

  /** The whole segment has arrived. hls.js reads none of it before the initialization segment. */
  arrive() {
    const { context, callbacks } = this.asked()
    this.stats.loading.end = performance.now()
    callbacks.onSuccess(
      { url: context.url, data: new ArrayBuffer(0), code: 200 },
      this.stats,
      context,
      null,
    )
  }

  /** The server answers with an HTTP error. */
  fail(status: number) {
    const { context, callbacks } = this.asked()
    callbacks.onError({ code: status, text: '' }, context, null, this.stats)
  }

  /** No byte has arrived within hls.js's limit for the first one. */
  timeOut() {
    const { context, callbacks } = this.asked()
    callbacks.onTimeout(this.stats, context, null)
  }

  abort() {
    const { context, callbacks } = this.asked()
    this.stats.aborted = true
    callbacks.onAbort?.(this.stats, context, null)
  }

  destroy() {}

  private asked() {
    if (!this.context || !this.callbacks) throw new Error('hls.js has asked for no segment yet')
    return { context: this.context, callbacks: this.callbacks }
  }
}

// Opens once hls.js listens for it. No segment is read, so none is buffered.
class EmptyMediaSource extends EventTarget {
  static isTypeSupported = () => true
  readonly readyState = 'open'

  constructor() {
    super()
    queueMicrotask(() => this.dispatchEvent(new Event('sourceopen')))
  }
}

// Loads a multivariant playlist that lists `variants` into hls.js with `config`, and records each
// media playlist and segment that hls.js asks for. hls.js asks for segments only when `prepare`,
// which runs before the load, attaches an element.
export async function loadLadder(
  variants: readonly ListedVariant[],
  config: (player: () => Hls) => Partial<HlsConfig>,
  prepare: (hls: Hls) => void = () => {},
) {
  vi.stubGlobal('MediaSource', EmptyMediaSource)
  const mediaPlaylists: string[] = []
  const segments: SegmentRequest[] = []
  server.use(
    http.get(`${LADDER_URL}multivariant.m3u8`, () => HttpResponse.text(multivariantOf(variants))),
    http.get(`${LADDER_URL}*`, ({ request }) => {
      mediaPlaylists.push(request.url.slice(LADDER_URL.length))
      return HttpResponse.text(ONE_SEGMENT_MEDIA_PLAYLIST)
    }),
  )
  const hls: Hls = new Hls({
    ...config(() => hls),
    pLoader: Hls.DefaultConfig.loader as HlsConfig['pLoader'],
    loader: class extends SegmentRequest {
      constructor() {
        super()
        segments.push(this)
      }
    },
  })
  onTestFinished(() => hls.destroy())
  prepare(hls)
  hls.loadSource(`${LADDER_URL}multivariant.m3u8`)
  await vi.waitFor(() => expect(mediaPlaylists).not.toHaveLength(0))
  return { hls, mediaPlaylists, segments }
}
