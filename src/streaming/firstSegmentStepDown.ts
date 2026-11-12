import Hls, { type Fragment, type Level, PlaylistLevelType } from 'hls.js'

// hls.js reports no progress of a segment that it loads whole. Its own abandon check reads the
// segment's load stats, which its loader updates as bytes arrive, this often.
const LOAD_CHECK_MS = 100

interface FirstSegmentStepDownOptions {
  hls: Hls
  video: Pick<HTMLMediaElement, 'readyState'>
  /** How long playback has left to start before the startup limit. */
  startupRemainingMs: () => number
  /** How long the first segment may receive no byte before playback starts on the lowest variant. */
  silenceLimitMs: number
}

interface Watch {
  timer: ReturnType<typeof setInterval>
  frag: Fragment
  loaded: number
  lastByteAt: number
}

/**
 * While the element has no data, which keeps hls.js's own abandon check from acting, moves hls.js to
 * the lowest variant once the first media segment cannot arrive before the startup limit, or
 * receives no byte for `silenceLimitMs`. From there hls.js adapts as usual.
 */
export function stepDownFromASlowFirstSegment({
  hls,
  video,
  startupRemainingMs,
  silenceLimitMs,
}: FirstSegmentStepDownOptions) {
  let watch: Watch | undefined

  function startWatching(frag: Fragment) {
    stopWatching()
    if (video.readyState !== HTMLMediaElement.HAVE_NOTHING) return
    if (lowestVariantBeneath(hls.levels, frag.level) === undefined) return
    const { stats } = frag
    const started: Watch = {
      timer: setInterval(() => check(started), LOAD_CHECK_MS),
      frag,
      loaded: stats.loaded,
      lastByteAt: stats.loading.start,
    }
    watch = started
  }

  function stopWatching() {
    clearInterval(watch?.timer)
    watch = undefined
  }

  function check(current: Watch) {
    const { stats } = current.frag
    if (stats.aborted || stats.loading.end > 0) {
      stopWatching()
      return
    }
    const now = performance.now()
    if (stats.loaded > current.loaded) {
      current.loaded = stats.loaded
      current.lastByteAt = now
    }
    if (now - current.lastByteAt < silenceLimitMs && arrivesInTime(current.frag, now)) return
    const lowest = lowestVariantBeneath(hls.levels, current.frag.level)
    if (lowest === undefined) {
      stopWatching()
      return
    }
    // hls.js aborts the segment once it holds the lowest variant's playlist. An abort before that
    // leaves hls.js waiting on the segment. When that playlist fails, the segment can load on, so
    // each check asks again; hls.js ignores a request for the variant that it is switching to.
    hls.nextLoadLevel = lowest
  }

  function arrivesInTime(frag: Fragment, now: number): boolean {
    const { loaded, loading } = frag.stats
    // A transfer starts below the link's rate, so bytes arrive for half the segment's duration first,
    // as long as hls.js's own abandon rule waits. The wait for the first byte does not count: the
    // server holds a starting variant's first segment until it is stored.
    if (loaded === 0 || now - loading.first < (frag.duration * 1000) / 2) return true
    const bytesPerMs = loaded / (now - loading.first)
    return (segmentBytes(frag, hls.levels) - loaded) / bytesPerMs <= startupRemainingMs()
  }

  hls.on(Hls.Events.FRAG_LOADING, (_event, { frag }) => {
    if (frag.type === PlaylistLevelType.MAIN && frag.sn !== 'initSegment') startWatching(frag)
  })
  hls.on(Hls.Events.DESTROYING, stopWatching)
}

// hls.js switches only between variants with the same codecs and video range, and not to a variant
// that failed while its penalty lasts. The player's penalty outlasts the startup limit.
function lowestVariantBeneath(levels: readonly Level[], index: number): number | undefined {
  const loading = levels[index]
  const lowest = levels
    .filter(
      ({ codecSet, videoRange, loadError }) =>
        codecSet === loading.codecSet && videoRange === loading.videoRange && loadError === 0,
    )
    .reduce((low, level) => (level.bitrate < low.bitrate ? level : low), loading)
  return lowest === loading ? undefined : levels.indexOf(lowest)
}

// The response's length when the server sent one; otherwise what hls.js's own abandon rule expects.
function segmentBytes(frag: Fragment, levels: readonly Level[]): number {
  if (frag.stats.total > 0) return frag.stats.total
  return (frag.duration * (frag.bitrate || levels[frag.level].averageBitrate)) / 8
}
