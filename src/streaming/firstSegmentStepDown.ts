import Hls, { type Fragment, type Level, PlaylistLevelType } from 'hls.js'

// hls.js reports no progress of a segment that it loads whole. Its own abandon check reads the
// segment's load stats, which its loader updates as bytes arrive, this often.
const LOAD_CHECK_MS = 100

interface FirstSegmentStepDownOptions {
  hls: Hls
  video: Pick<HTMLMediaElement, 'readyState'>
  /** How long playback has left to start before the player gives up on this start. */
  startupRemainingMs: () => number
}

/**
 * While the element has no data, which keeps hls.js's own abandon check from acting, moves hls.js to
 * the lowest variant once the first media segment's bytes show that it cannot arrive before the
 * startup limit. A segment without a byte keeps waiting, since the server may hold it.
 */
export function stepDownFromASlowFirstSegment({
  hls,
  video,
  startupRemainingMs,
}: FirstSegmentStepDownOptions) {
  let timer: ReturnType<typeof setInterval> | undefined

  function startWatching(frag: Fragment) {
    stopWatching()
    if (video.readyState !== HTMLMediaElement.HAVE_NOTHING) return
    // hls.js can remove a variant while the segment loads, and then an index can name another one.
    const variant = hls.levels[frag.level]
    if (lowestVariantBeneath(hls.levels, variant) === undefined) return
    timer = setInterval(() => check(frag, variant), LOAD_CHECK_MS)
  }

  function stopWatching() {
    clearInterval(timer)
    timer = undefined
  }

  function check(frag: Fragment, variant: Level) {
    // hls.js takes the loader away once the request has ended: arrived, failed, timed out or aborted.
    // When it asks for the segment again, it reports that, and the watch starts anew.
    if (!frag.loader) {
      stopWatching()
      return
    }
    if (arrivesInTime(frag, variant, performance.now())) return
    const lowest = lowestVariantBeneath(hls.levels, variant)
    if (lowest === undefined) {
      stopWatching()
      return
    }
    // hls.js loads the lowest variant's playlist and then aborts the segment. When that playlist
    // fails, the segment can load on, so each check asks again.
    hls.nextLoadLevel = lowest
    // hls.js loads no playlist that it holds, and then aborts nothing. Asking for the automatic level
    // again aborts the segment and goes back to the start position.
    if (hls.levels[lowest].details) hls.currentLevel = -1
  }

  function arrivesInTime(frag: Fragment, variant: Level, now: number): boolean {
    const { loaded, loading } = frag.stats
    // A transfer starts below the link's rate, so bytes arrive for half the segment's duration first,
    // as long as hls.js's own abandon rule waits. The wait for the first byte does not count: the
    // server holds a starting variant's first segment until it is stored.
    if (loaded === 0 || now - loading.first < (frag.duration * 1000) / 2) return true
    const bytesPerMs = loaded / (now - loading.first)
    return (segmentBytes(frag, variant) - loaded) / bytesPerMs <= startupRemainingMs()
  }

  hls.on(Hls.Events.FRAG_LOADING, (_event, { frag }) => {
    if (frag.type === PlaylistLevelType.MAIN && frag.sn !== 'initSegment') startWatching(frag)
  })
}

// hls.js switches only between variants with the same codecs and video range, and not to a variant
// that failed while its penalty lasts. The player's penalty outlasts the startup limit.
function lowestVariantBeneath(levels: readonly Level[], loading: Level): number | undefined {
  const lowest = levels
    .filter(
      ({ codecSet, videoRange, loadError }) =>
        codecSet === loading.codecSet && videoRange === loading.videoRange && loadError === 0,
    )
    .reduce((low, level) => (level.bitrate < low.bitrate ? level : low), loading)
  return lowest === loading ? undefined : levels.indexOf(lowest)
}

// The response's length when the server sent one; otherwise what hls.js's own abandon rule expects.
function segmentBytes(frag: Fragment, variant: Level): number {
  if (frag.stats.total > 0) return frag.stats.total
  return (frag.duration * (frag.bitrate || variant.averageBitrate)) / 8
}
