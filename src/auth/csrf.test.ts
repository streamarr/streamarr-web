import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { issueCsrfToken } from '../test/csrfCookie'
import { isCsrfRejection, readCsrfCookie, waitForAnotherCsrfToken } from './csrf'

function setDocumentCookies(cookies: string): void {
  Object.defineProperty(document, 'cookie', {
    configurable: true,
    value: cookies,
  })
}

describe('csrf cookie reader', () => {
  afterEach(() => {
    Reflect.deleteProperty(document, 'cookie')
  })

  it('shouldExerciseProductionCookieRulesFromAnHttpsOrigin', () => {
    expect(window.location.protocol).toBe('https:')
  })

  it('shouldReadHostBoundCsrfCookie', () => {
    setDocumentCookies('__Host-XSRF-TOKEN=host-token')

    expect(readCsrfCookie()).toBe('host-token')
  })

  it('shouldPreferHostBoundCsrfCookieWhenBothNamesExist', () => {
    setDocumentCookies('XSRF-TOKEN=development-token; __Host-XSRF-TOKEN=host-token')

    expect(readCsrfCookie()).toBe('host-token')
  })

  it('shouldReadUnprefixedCsrfCookieAsDevelopmentFallback', () => {
    setDocumentCookies('XSRF-TOKEN=development-token')

    expect(readCsrfCookie()).toBe('development-token')
  })

  it('shouldIgnoreMalformedEncodedCookieValue', () => {
    setDocumentCookies('__Host-XSRF-TOKEN=%not-encoded')

    expect(readCsrfCookie()).toBeNull()
  })
})

describe('csrf rejection classifier', () => {
  it('shouldRecognizeCsrfRejectionWhenStatusAndCodeMatch', () => {
    expect(isCsrfRejection(403, 'CSRF_TOKEN_REQUIRED')).toBe(true)
  })

  it('shouldNotRecognizeCsrfRejectionWhenCodeDiffers', () => {
    expect(isCsrfRejection(403, 'FORBIDDEN')).toBe(false)
  })

  it('shouldNotRecognizeCsrfRejectionWhenStatusDiffers', () => {
    expect(isCsrfRejection(401, 'CSRF_TOKEN_REQUIRED')).toBe(false)
  })
})

describe('the wait for another csrf token', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  function waitFrom(refused: string | null) {
    const settled = vi.fn()
    void waitForAnotherCsrfToken(refused).then(settled)
    return settled
  }

  it.each([
    ['ThePageSentNoneAndCanReadOneNow', null],
    ['ThePageCanAlreadyReadTheOneThatReplacedIt', 'stale-token'],
  ])('shouldNotWaitWhen%s', async (_case, refused) => {
    issueCsrfToken('fresh-token')

    const settled = waitFrom(refused)
    await vi.advanceTimersByTimeAsync(0)

    expect(settled).toHaveBeenCalledOnce()
  })

  it('shouldWaitUntilThePageCanReadACookieThatComesLate', async () => {
    const settled = waitFrom(null)
    await vi.advanceTimersByTimeAsync(300)
    expect(settled).not.toHaveBeenCalled()

    issueCsrfToken('fresh-token')
    await vi.advanceTimersByTimeAsync(20)

    expect(settled).toHaveBeenCalledOnce()
  })

  it('shouldWaitUntilTheRefusedTokenIsReplaced', async () => {
    issueCsrfToken('stale-token')
    const settled = waitFrom('stale-token')
    await vi.advanceTimersByTimeAsync(300)
    expect(settled).not.toHaveBeenCalled()

    issueCsrfToken('fresh-token')
    await vi.advanceTimersByTimeAsync(20)

    expect(settled).toHaveBeenCalledOnce()
  })

  it.each([
    ['NoCookieComes', null],
    ['TheRefusedTokenStays', 'stale-token'],
  ])('shouldGiveUpAfterASecondWhen%s', async (_case, readable) => {
    if (readable) issueCsrfToken(readable)
    const settled = waitFrom(readable)
    await vi.advanceTimersByTimeAsync(980)
    expect(settled).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(40)

    expect(settled).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })
})
