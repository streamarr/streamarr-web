interface EventSource {
  addEventListener(type: string, listener: () => void): void
  removeEventListener(type: string, listener: () => void): void
}

interface RevalidationDependencies {
  refetchActive: () => Promise<unknown>
  /** Whether any active query has a read in flight. */
  isReading: () => boolean
  /**
   * Notes which active queries have a read in flight, and returns a refetch of only those. Without
   * it, every active query reads again.
   */
  laterReadOfThoseReading?: () => () => Promise<unknown>
  onMissedChanges: (listener: () => void) => () => void
  window: EventSource
  document: EventSource & { readonly visibilityState: DocumentVisibilityState }
}

/**
 * Refetches the active queries after live changes may have been missed: a late subscribe, a change
 * missing a failed field's data, a reconnect, or a return from the background. Overlapping triggers
 * share one refetch, but a subscribe during a read earns one more. Returns the uninstaller.
 */
export function installRevalidation({
  refetchActive,
  isReading,
  laterReadOfThoseReading,
  onMissedChanges,
  window,
  document,
}: RevalidationDependencies): () => void {
  let inFlight: Promise<void> | null = null
  let reading = refetchActive
  let following: (() => Promise<unknown>) | null = null
  let hidden = document.visibilityState === 'hidden'

  // Silent: a failed refetch surfaces through the queries that ran it.
  const read = (refetch: () => Promise<unknown>): void => {
    reading = refetch
    inFlight = refetch()
      .then(
        () => {},
        () => {},
      )
      .finally(() => {
        inFlight = null
        if (!following) return
        const next = following
        following = null
        read(next)
      })
  }

  const revalidate = (): void => {
    if (!inFlight) read(refetchActive)
    // A refetch of only some queries leaves the others for the next one.
    else if (reading !== refetchActive) following = refetchActive
  }

  // A read that began before the socket subscribed, or before a change arrived without its data,
  // can miss that change. A refetch now would share that read, so one more follows it.
  const onChangesMissed = (): void => {
    if (inFlight) following = refetchActive
    else if (isReading()) following = laterReadOfThoseReading?.() ?? refetchActive
    revalidate()
  }

  const onVisibilityChange = (): void => {
    const returning = hidden && document.visibilityState === 'visible'
    hidden = document.visibilityState === 'hidden'
    if (returning) revalidate()
  }

  const stopMissedChanges = onMissedChanges(onChangesMissed)
  window.addEventListener('online', revalidate)
  document.addEventListener('visibilitychange', onVisibilityChange)
  return () => {
    readAgainAfterInFlight = false
    stopMissedChanges()
    window.removeEventListener('online', revalidate)
    document.removeEventListener('visibilitychange', onVisibilityChange)
  }
}
