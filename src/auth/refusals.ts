import { AuthApiError } from '../api/http'

// EXPIRED_TOKEN is here because a page sees it only when the renewal worker could not act on it.
const ENDED_SESSION_CODES = new Set(['AUTHENTICATION_REQUIRED', 'EXPIRED_TOKEN', 'INVALID_TOKEN'])

/** Whether the server refused an auth request because the session has ended. */
export function isSessionRefusal(error: unknown): boolean {
  return (
    error instanceof AuthApiError &&
    error.status === 401 &&
    error.code !== null &&
    ENDED_SESSION_CODES.has(error.code)
  )
}

/** The server's sentence for a refused auth request when it sent one, otherwise the screen's own. */
export function refusalMessage(error: unknown, fallback: string): string {
  if (!(error instanceof AuthApiError)) {
    return fallback
  }
  return error.serverMessage ?? fallback
}
