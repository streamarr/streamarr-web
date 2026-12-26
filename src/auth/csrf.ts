// Script-readable by design: the page echoes it and hands it to the service worker for its own
// refresh POSTs. Names match AuthCookies in streamarr-server; the unprefixed one is dev-only.

export function readCsrfCookie(): string | null {
  const value = readCookie('__Host-XSRF-TOKEN') ?? readCookie('XSRF-TOKEN')
  if (value === null) {
    return null
  }
  try {
    return decodeURIComponent(value)
  } catch {
    return null
  }
}

function readCookie(name: string): string | null {
  const prefix = `${name}=`
  const value = document.cookie
    .split('; ')
    .find((cookie) => cookie.startsWith(prefix))
    ?.slice(prefix.length)
  return value || null
}

export const CSRF_HEADER = 'X-XSRF-TOKEN'
export const CSRF_REJECTION_CODE = 'CSRF_TOKEN_REQUIRED'
export const CSRF_REJECTION_CAUSE = 'Your session security check failed.'
export const CSRF_REJECTION_MESSAGE = `${CSRF_REJECTION_CAUSE} Reload the page and try again.`

export function isCsrfRejection(
  status: number | undefined,
  code: string | null | undefined,
): boolean {
  return status === 403 && code === CSRF_REJECTION_CODE
}

/** Read per request: the server may replace the cookie. Empty until a token has been issued. */
export function csrfHeaders(): Record<string, string> {
  const token = readCsrfCookie()
  return token ? { [CSRF_HEADER]: token } : {}
}

const COOKIE_CHECK_INTERVAL_MS = 10
const COOKIE_DEADLINE_MS = 1_000

/**
 * Settles once the page can read another token than the one that the server refused, or after a
 * second without one. WebKit can show a page a new cookie well after the answer that set it.
 */
export async function waitForAnotherCsrfToken(refused: string | null): Promise<void> {
  const deadline = performance.now() + COOKIE_DEADLINE_MS
  while (!canReadAnotherToken(refused) && performance.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, COOKIE_CHECK_INTERVAL_MS))
  }
}

function canReadAnotherToken(refused: string | null): boolean {
  const token = readCsrfCookie()
  return token !== null && token !== refused
}

export function postCsrfTokenToServiceWorker(): void {
  const token = readCsrfCookie()
  if (token && navigator.serviceWorker?.controller) {
    navigator.serviceWorker.controller.postMessage({ type: 'csrf', token })
  }
}
