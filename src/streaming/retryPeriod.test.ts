import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRetryPeriod } from './retryPeriod'

describe('createRetryPeriod', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  function retryPeriod() {
    const onStarted = vi.fn()
    const onOutlasted = vi.fn()
    return { period: createRetryPeriod({ onStarted, onOutlasted }), onStarted, onOutlasted }
  }

  it('shouldRetryForSixtySecondsFromTheFirstFailureWhateverTheNumberOfFailures', () => {
    const { period, onOutlasted } = retryPeriod()

    expect(period.retries()).toBe(true)
    for (let second = 1; second < 60; second++) {
      vi.advanceTimersByTime(1_000)
      expect(period.retries()).toBe(true)
    }
    expect(onOutlasted).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1_000)

    expect(onOutlasted).toHaveBeenCalledOnce()
    expect(period.retries()).toBe(false)
  })

  it('shouldStartOnlyAtTheFirstFailureOfAPeriod', () => {
    const { period, onStarted } = retryPeriod()

    period.retries()
    period.retries()

    expect(onStarted).toHaveBeenCalledOnce()
  })

  it('shouldStartAFullPeriodAtTheFirstFailureAfterTheStreamDeliveredMedia', () => {
    const { period, onStarted, onOutlasted } = retryPeriod()
    period.retries()
    vi.advanceTimersByTime(50_000)

    period.delivered()
    vi.advanceTimersByTime(20_000)
    expect(onOutlasted).not.toHaveBeenCalled()
    period.retries()
    vi.advanceTimersByTime(59_999)
    expect(onOutlasted).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)

    expect(onOutlasted).toHaveBeenCalledOnce()
    expect(onStarted).toHaveBeenCalledTimes(2)
  })

  it('shouldNeverOutlastOnceStopped', () => {
    const { period, onOutlasted } = retryPeriod()
    period.retries()

    period.stop()
    vi.advanceTimersByTime(120_000)

    expect(onOutlasted).not.toHaveBeenCalled()
  })
})
