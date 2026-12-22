import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createChangeQueue } from './changeQueue'

describe('createChangeQueue', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('shouldDropTheChangesThatStillWaitWhenItStops', () => {
    const apply = vi.fn()
    const queue = createChangeQueue<string>({ apply, loadedTitles: () => 100 })
    queue.enqueue('first')
    vi.advanceTimersByTime(0)
    queue.enqueue('second')

    queue.stop()
    vi.runAllTimers()

    expect(apply.mock.calls).toEqual([[['first']]])
  })
})
