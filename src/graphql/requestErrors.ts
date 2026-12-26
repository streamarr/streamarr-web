import { CombinedGraphQLErrors, ServerError } from '@apollo/client/errors'
import type { GraphQLFormattedError } from 'graphql'
import { waitSentence } from '../api/retryMessage'

// ADR 0026: a coded data-fetcher error carries a sanitized sentence meant for people. INTERNAL is
// the server's placeholder for a failure it will not describe, and uncoded errors come from
// graphql-java itself; neither is shown.
const UNDESCRIBED_CODE = 'INTERNAL'
const INVALID_INPUT_CODE = 'INVALID_INPUT'

/** The server's sentence for a failed request when it sent one, otherwise the screen's own. */
export function requestFailureMessage(error: unknown, fallback: string): string {
  return serverFailureSentence(error) ?? fallback
}

/** Why a change was not made, or may not have been: only the server's own words say that it wasn't. */
export interface Refusal {
  words: string
  byServer: boolean
}

/** The refusal that a request which failed stands for, in the screen's words when the server sent none. */
export function refusalOfFailure(error: unknown, fallback: string): Refusal {
  const words = serverFailureSentence(error)
  return { words: words ?? fallback, byServer: words !== null }
}

// A proxy answers so when it lost the server, or the server's answer.
const ANSWERS_OF_A_PROXY = new Set([502, 504])

/** Whether the server's own answer never came, so that nobody here knows what it did. */
export function isAnswerLost(error: unknown): boolean {
  if (ServerError.is(error)) return ANSWERS_OF_A_PROXY.has(error.statusCode)
  return !CombinedGraphQLErrors.is(error)
}

/** The server's sentence for a failed request, or null when it sent none. */
export function serverFailureSentence(error: unknown): string | null {
  if (!CombinedGraphQLErrors.is(error)) {
    return null
  }
  return error.errors.map(serverSentence).find((sentence) => sentence !== null) ?? null
}

export function serverSentence(error: GraphQLFormattedError): string | null {
  const code = error.extensions?.code
  if (typeof code !== 'string' || code === UNDESCRIBED_CODE) {
    return null
  }
  // A throttled request's own sentence says only "later".
  const wait = error.extensions?.retryAfterSeconds
  if (typeof wait === 'number' && wait > 0) return waitSentence(wait)
  return error.message.trim() || null
}

/** Whether the server refused the arguments of `rootField`, such as an id it cannot parse. */
export function hasInvalidInputAt(error: unknown, rootField: string): boolean {
  if (!CombinedGraphQLErrors.is(error)) {
    return false
  }
  return error.errors.some(
    (entry) => entry.extensions?.code === INVALID_INPUT_CODE && entry.path?.[0] === rootField,
  )
}

/** Whether the server answered the request with an error of `code`. */
export function hasErrorCode(error: unknown, code: string): boolean {
  return (
    CombinedGraphQLErrors.is(error) && error.errors.some((entry) => entry.extensions?.code === code)
  )
}
