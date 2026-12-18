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
  /** The stream delivered media, which ends the period. */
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
  let outlasted = false
  return {
    failed() {
      if (outlasted || timer !== undefined) return
      timer = setTimeout(() => {
        outlasted = true
        onOutlasted()
      }, RETRY_PERIOD_MS)
      onStarted()
    },
    retries: () => !outlasted,
    delivered() {
      clearTimeout(timer)
      timer = undefined
    },
    stop() {
      clearTimeout(timer)
    },
  }
}
