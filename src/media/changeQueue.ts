const LIST_WRITE_MS_PER_TITLE = 0.5
const MAX_LIST_WRITE_INTERVAL_MS = 1000

/**
 * Applies the live changes of one list together. A list write costs time, and an entry in Apollo's
 * read caches, in proportion to the loaded titles, so the interval between writes grows with them.
 */
export function createChangeQueue<TChange>({
  apply,
  loadedTitles,
}: {
  apply: (changes: readonly TChange[]) => void
  loadedTitles: () => number
}) {
  const pending: TChange[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  let appliedAt = -Infinity

  function applyPending() {
    timer = undefined
    appliedAt = Date.now()
    apply(pending.splice(0))
  }

  return {
    enqueue(change: TChange) {
      pending.push(change)
      const interval = Math.min(
        MAX_LIST_WRITE_INTERVAL_MS,
        loadedTitles() * LIST_WRITE_MS_PER_TITLE,
      )
      timer ??= setTimeout(applyPending, Math.max(0, appliedAt + interval - Date.now()))
    },
    stop() {
      clearTimeout(timer)
    },
  }
}
