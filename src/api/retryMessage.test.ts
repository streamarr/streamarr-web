import { describe, expect, it } from 'vitest'
import { AuthApiError } from './http'
import { retryMessage } from './retryMessage'

describe('retryMessage', () => {
  it.each([
    { seconds: 1, wait: '1 second' },
    { seconds: 59, wait: '59 seconds' },
    { seconds: 60, wait: '1 minute' },
    { seconds: 61, wait: '2 minutes' },
    { seconds: 900, wait: '15 minutes' },
    { seconds: 3541, wait: '1 hour' },
    { seconds: 3600, wait: '1 hour' },
    { seconds: 5400, wait: '1 hour 30 minutes' },
    { seconds: 86_341, wait: '1 day' },
    { seconds: 86_400, wait: '1 day' },
    { seconds: 86_401, wait: '1 day 1 hour' },
    { seconds: 93_600, wait: '1 day 2 hours' },
  ])('shouldRoundTheWaitUpWhenRetryAfterIsGiven($seconds, $wait)', ({ seconds, wait }) => {
    const throttled = new AuthApiError(429, 'TOO_MANY_ATTEMPTS', seconds)

    expect(retryMessage(throttled)).toBe(`Too many attempts. Try again in ${wait}.`)
  })

  it('shouldLeaveTheWordsToTheServerWhenTheAnswerIsNotAThrottle', () => {
    expect(retryMessage(new AuthApiError(503, 'RESOURCE_BUSY', 30))).toBeNull()
  })
})
