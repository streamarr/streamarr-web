// While a server instance restarts, a stream request fails with a connection error, HTTP 502 or an
// empty HTTP 503 until the stream session starts again, which takes about a minute.
export const RETRY_PERIOD_MS = 60_000
const RESTART_STATUSES: ReadonlySet<number | undefined> = new Set([0, 502, 503])

/** Whether a stream request failed as it does while a server instance restarts; 0 for no answer. */
export function failsDuringRestart(status: number | undefined): boolean {
  return RESTART_STATUSES.has(status)
}

/** How long a stream retries requests that fail as they do while a server instance restarts. */
export interface RetryPeriod {
  /** Such a request failed; the first failure since media arrived starts the period. */
  failed: () => void
  /** Whether such a request may retry: until a period ends without an answer. */
  retries: () => boolean
  /** Whether a period runs: from its first failure until media arrives or the period ends. */
  active: () => boolean
  /** What is left of the period: nothing from its end until media arrives. Unlimited without one. */
  remainingMs: () => number
  /** The stream delivered media, which ends the period and lets a later failure start another. */
  delivered: () => void
  stop: () => void
}

export function createRetryPeriod({
  onStarted,
  onOutlasted,
}: {
  onStarted: () => void
  /** The server instance did not answer again within the period. */
  onOutlasted: () => void
}): RetryPeriod {
  let timer: ReturnType<typeof setTimeout> | undefined
  let endsAt = Number.POSITIVE_INFINITY
  let outlasted = false
  return {
    failed() {
      if (outlasted || timer !== undefined) return
      timer = setTimeout(() => {
        timer = undefined
        outlasted = true
        onOutlasted()
      }, RETRY_PERIOD_MS)
      endsAt = performance.now() + RETRY_PERIOD_MS
      onStarted()
    },
    retries: () => !outlasted,
    active: () => timer !== undefined,
    remainingMs: () => Math.max(0, endsAt - performance.now()),
    delivered() {
      clearTimeout(timer)
      timer = undefined
      endsAt = Number.POSITIVE_INFINITY
      outlasted = false
    },
    stop() {
      clearTimeout(timer)
      timer = undefined
    },
  }
}
