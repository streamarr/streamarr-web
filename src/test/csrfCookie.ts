import { HttpResponse } from 'msw'
import { onTestFinished } from 'vitest'
import { CSRF_REJECTION_CODE } from '../auth/csrf'

/** Sets the CSRF cookie as the server's answer does. It is gone again once the test has finished. */
export function issueCsrfToken(token: string) {
  document.cookie = `__Host-XSRF-TOKEN=${token}; Secure; Path=/`
  onTestFinished(() => {
    document.cookie = '__Host-XSRF-TOKEN=; Max-Age=0; Secure; Path=/'
  })
}

/**
 * The server's answer to a request that does not echo the browser's CSRF token. The same answer sets
 * a token for the page to read.
 */
export function refuseCsrfToken() {
  issueCsrfToken(crypto.randomUUID())
  return csrfRefusal()
}

/**
 * The same refusal, but the page can read the token that it sets only from its third look on.
 * WebKit can show a page a new cookie well after the answer that set it.
 */
export function refuseCsrfTokenLate(token: string) {
  const earlier = document.cookie
  let looks = 0
  Object.defineProperty(document, 'cookie', {
    configurable: true,
    get: () => {
      looks += 1
      if (looks < 3) return earlier
      showCookies()
      issueCsrfToken(token)
      return document.cookie
    },
  })
  onTestFinished(showCookies)
  return csrfRefusal()
}

function showCookies() {
  Reflect.deleteProperty(document, 'cookie')
}

function csrfRefusal() {
  return HttpResponse.json(
    { code: CSRF_REJECTION_CODE, message: 'The CSRF token is missing or invalid.' },
    { status: 403 },
  )
}
