import type { ApolloClient } from '@apollo/client'
import { decideAuthRoute, extractAuthContext, isExpiredToken } from '../graphql/errorRouting'
import { MeDocument } from '../graphql/generated/graphql'

// Only the server can say whether live session cookies exist (they are httpOnly); this caches
// its one answer for the route guards and lets the auth flows overwrite it when they know better.

export type SessionAnswer = 'authenticated' | 'anonymous'

export interface SessionStore {
  /** Resolve the session state, probing the server once if it has never answered. */
  ensure(): Promise<SessionAnswer>
  /** The cached answer only — never probes; null until the server has answered once. */
  peek(): SessionAnswer | null
  markAuthenticated(): void
  markAnonymous(): void
  /** Whether the sign-in has expired for good: this browser can't renew it, so the person must. */
  isExpired: () => boolean
  /** Calls the listener each time `isExpired` changes, until the returned function runs. */
  onExpiryChange: (listener: () => void) => () => void
  /** Call as a request goes out, to report what its answer says about the sign-in. */
  followRequest(): FollowedRequest
}

/** A request whose answer counts only while the store has learned nothing newer since it was sent. */
export interface FollowedRequest {
  isCurrent(): boolean
  /** The server accepted the sign-in. */
  markAccepted(): void
  /** The server refused the sign-in as expired, and this browser can't renew it. */
  markExpired(): void
}

/** The server could not say whether a session exists; the rejected probe is the `cause`. */
export class SessionUnconfirmedError extends Error {
  constructor(cause: unknown) {
    super("Couldn't confirm you're signed in.", { cause })
    this.name = 'SessionUnconfirmedError'
  }
}

export function createSessionStore(probe: () => Promise<SessionAnswer>): SessionStore {
  let known: SessionAnswer | null = null
  let inFlight: Promise<SessionAnswer> | null = null
  let expired = false
  let generation = 0
  const expiryListeners = new Set<() => void>()

  const learn = (nowExpired: boolean): void => {
    generation += 1
    if (nowExpired === expired) return
    expired = nowExpired
    for (const listener of expiryListeners) listener()
  }

  return {
    ensure() {
      if (known) {
        return Promise.resolve(known)
      }
      // An indeterminate probe (rejection) leaves nothing cached, so the next ensure retries.
      inFlight ??= probe()
        .then((answer) => (known = answer))
        .finally(() => {
          inFlight = null
        })
      return inFlight
    },
    peek() {
      return known
    },
    markAuthenticated() {
      known = 'authenticated'
      learn(false)
    },
    markAnonymous() {
      known = 'anonymous'
      learn(false)
    },
    isExpired() {
      return expired
    },
    onExpiryChange(listener) {
      expiryListeners.add(listener)
      return () => expiryListeners.delete(listener)
    },
    followRequest() {
      const sentIn = generation
      const isCurrent = () => sentIn === generation
      return {
        isCurrent,
        markAccepted() {
          if (expired && isCurrent()) learn(false)
        },
        markExpired() {
          // A page that the person is leaving can still send a request after its session ended.
          if (known === 'authenticated' && isCurrent()) learn(true)
        },
      }
    },
  }
}

/**
 * Opts out of the error link's routing: a 401 here is the answer "anonymous", not an eviction,
 * and the calling guard owns the navigation. Anything unclassifiable rejects — an outage is not
 * a verdict.
 */
export function probeSession(client: ApolloClient): Promise<SessionAnswer> {
  return client
    .query({ query: MeDocument, context: { skipAuthRouting: true } })
    .then(() => 'authenticated', answerFromRejection)
}

function answerFromRejection(error: unknown): SessionAnswer {
  // Escaped every renewal layer: on arrival that is "anonymous".
  if (isExpiredToken(error)) {
    return 'anonymous'
  }
  const route = decideAuthRoute(extractAuthContext(error))
  if (route === '/login') {
    return 'anonymous'
  }
  // A real session missing only a scope upgrade.
  if (route === '/select-profile') {
    return 'authenticated'
  }
  throw error
}
