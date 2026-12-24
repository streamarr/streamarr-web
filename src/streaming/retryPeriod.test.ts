import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRetryPeriod, type RetryPeriod } from './retryPeriod'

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

    period.failed()
    expect(period.retries()).toBe(true)
    for (let second = 1; second < 60; second++) {
      vi.advanceTimersByTime(1_000)
      period.failed()
      expect(period.retries()).toBe(true)
    }
    expect(onOutlasted).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1_000)

    expect(onOutlasted).toHaveBeenCalledOnce()
    expect(period.retries()).toBe(false)
  })

  it('shouldStartOnlyAtTheFirstFailureOfAPeriod', () => {
    const { period, onStarted } = retryPeriod()

    period.failed()
    period.failed()

    expect(onStarted).toHaveBeenCalledOnce()
  })

  it('shouldNotStartWhenAskedOnlyWhetherARequestMayRetry', () => {
    const { period, onStarted, onOutlasted } = retryPeriod()

    expect(period.retries()).toBe(true)
    vi.advanceTimersByTime(120_000)

    expect(onStarted).not.toHaveBeenCalled()
    expect(onOutlasted).not.toHaveBeenCalled()
    expect(period.retries()).toBe(true)
  })

  it('shouldStartAFullPeriodAtTheFirstFailureAfterTheStreamDeliveredMedia', () => {
    const { period, onStarted, onOutlasted } = retryPeriod()
    period.failed()
    vi.advanceTimersByTime(50_000)

    period.delivered()
    vi.advanceTimersByTime(20_000)
    expect(onOutlasted).not.toHaveBeenCalled()
    period.failed()
    vi.advanceTimersByTime(59_999)
    expect(onOutlasted).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)

    expect(onOutlasted).toHaveBeenCalledOnce()
    expect(onStarted).toHaveBeenCalledTimes(2)
  })

  it('shouldRetryForAFullPeriodAgainWhenTheStreamDeliversMediaAfterAPeriodEnded', () => {
    const { period, onStarted, onOutlasted } = retryPeriod()
    period.failed()
    vi.advanceTimersByTime(60_000)
    expect(period.retries()).toBe(false)

    period.delivered()
    expect(period.retries()).toBe(true)
    period.failed()
    vi.advanceTimersByTime(59_999)
    expect(period.retries()).toBe(true)
    expect(onOutlasted).toHaveBeenCalledOnce()
    vi.advanceTimersByTime(1)

    expect(onOutlasted).toHaveBeenCalledTimes(2)
    expect(onStarted).toHaveBeenCalledTimes(2)
    expect(period.retries()).toBe(false)
  })

  it('shouldBeActiveFromAFailureUntilTheStreamDeliversMedia', () => {
    const { period } = retryPeriod()
    expect(period.active()).toBe(false)

    period.failed()
    expect(period.active()).toBe(true)
    period.delivered()

    expect(period.active()).toBe(false)
  })

  it('shouldCountWhatIsLeftFromTheFirstFailureOfAPeriod', () => {
    const { period } = retryPeriod()
    expect(period.remainingMs()).toBe(Number.POSITIVE_INFINITY)

    period.failed()
    vi.advanceTimersByTime(15_000)
    period.failed()
    expect(period.remainingMs()).toBe(45_000)
    period.delivered()

    expect(period.remainingMs()).toBe(Number.POSITIVE_INFINITY)
  })

  it('shouldLeaveNoTimeOnceThePeriodEndedUntilTheStreamDeliversMedia', () => {
    const { period } = retryPeriod()
    period.failed()

    vi.advanceTimersByTime(60_000)
    expect(period.remainingMs()).toBe(0)
    vi.advanceTimersByTime(5_000)
    expect(period.remainingMs()).toBe(0)
    period.delivered()

    expect(period.remainingMs()).toBe(Number.POSITIVE_INFINITY)
  })

  it.each([
    { end: 'the period ends', endIt: () => vi.advanceTimersByTime(60_000) },
    { end: 'it stops', endIt: (period: RetryPeriod) => period.stop() },
  ])('shouldBeInactiveOnce($end)', ({ endIt }) => {
    const { period } = retryPeriod()
    period.failed()

    endIt(period)

    expect(period.active()).toBe(false)
  })

  it('shouldNeverOutlastOnceStopped', () => {
    const { period, onOutlasted } = retryPeriod()
    period.failed()

    period.stop()
    vi.advanceTimersByTime(120_000)

    expect(onOutlasted).not.toHaveBeenCalled()
  })
})
