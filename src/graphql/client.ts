import {
  ApolloClient,
  ApolloLink,
  HttpLink,
  InMemoryCache,
  type DefaultContext,
  type FieldFunctionOptions,
  type FieldReadFunction,
  type Reference,
} from '@apollo/client'
import { ErrorLink } from '@apollo/client/link/error'
import { Kind, OperationTypeNode } from 'graphql'
import { from, map, mergeMap, Observable, type Subscription, throwError } from 'rxjs'
import { CSRF_HEADER, csrfHeaders, isCsrfRejection, waitForAnotherCsrfToken } from '../auth/csrf'
import generatedIntrospection from './generated/possibleTypes.json'
import type { ShareCodeStatus } from './generated/graphql'
import { decideAuthRoute, extractAuthContext } from './errorRouting'
import { liveListLink } from './liveList'
import { notificationsField } from '../notifications/notificationList'

export type AuthRoute = '/login' | '/select-profile'

declare module '@apollo/client' {
  interface DefaultContext {
    /**
     * Posts the operation to `/graphql?ps=<id>`, which the gateway routes to the server instance
     * that serves the playback session's streams.
     */
    playbackSessionId?: string
  }
}

class ResponseSentBeforeStoreResetError extends Error {
  constructor() {
    super('The response belongs to the identity that was active before the store reset.')
    this.name = 'ResponseSentBeforeStoreResetError'
  }
}

// Every store reset follows an identity change. Apollo cancels in-flight queries on a reset but
// still writes an in-flight mutation's result, which would put the earlier identity's entities
// into the next identity's cache.
class ResetCountingCache extends InMemoryCache {
  resets = 0

  override reset(options?: Parameters<InMemoryCache['reset']>[0]) {
    this.resets += 1
    return super.reset(options)
  }
}

// A removal event evicts a title that other lists still reference; such an edge has no title.
const readableNode: FieldReadFunction<Reference | null> = (node, { canRead }) =>
  canRead(node) ? node : null

// Removing a series evicts it while its seasons and episodes stay; they are not readable either.
function isReadableTitle(
  title: Reference,
  { canRead, readField }: Pick<FieldFunctionOptions, 'canRead' | 'readField'>,
): boolean {
  if (!canRead(title)) return false
  const parent = { Episode: 'season', Season: 'series' }[String(readField('__typename', title))]
  if (!parent) return true
  const reference = readField<Reference>(parent, title)
  return !!reference && isReadableTitle(reference, { canRead, readField })
}

const readableWatchingNode: FieldReadFunction<Reference | null> = (node, options) =>
  node && isReadableTitle(node, options) ? node : null

// The media outlives its item, so an evicted movie or series hides the media that opens it.
const readableRecentlyAddedNode: FieldReadFunction<Reference | null> = (node, options) => {
  if (!node || !options.canRead(node)) return null
  const item = options.readField<Reference | null>('item', node)
  return item && !isReadableTitle(item, options) ? null : node
}

/**
 * A share code's status only goes forward, so a read from before can't undo it. A use, a withdrawal
 * and an invalidation are final. The server works out an expiry as it reads, so they can follow it.
 */
function laterStatus(known: ShareCodeStatus | undefined, read: ShareCodeStatus): ShareCodeStatus {
  if (known === undefined || known === 'LIVE') return read
  return known === 'EXPIRED' && read !== 'LIVE' ? read : known
}

function discardResponsesSentBeforeStoreReset(cache: ResetCountingCache) {
  return new ApolloLink((operation, forward) => {
    const resetsWhenSent = cache.resets
    return forward(operation).pipe(
      map((result) => {
        if (cache.resets !== resetsWhenSent) throw new ResponseSentBeforeStoreResetError()
        return result
      }),
    )
  })
}

export class OperationOfEarlierIdentityError extends Error {
  constructor() {
    super('The operation belongs to the identity that was active before the identity switch.')
    this.name = 'OperationOfEarlierIdentityError'
  }
}

/** One Household or Profile switch, from its request until its answer. */
export interface IdentitySwitch {
  /**
   * The server switched the identity, or may have: operations of the earlier identity are refused
   * from now on, and the store reset that follows opens the gate to the new one.
   */
  succeeded: () => void
  /** The identity did not change, so the operations held since the switch began go out now. */
  failed: () => void
  /** False once another identity, from a sign-in, a sign-out or another switch, has replaced it. */
  isCurrent: () => boolean
  /** True once a sign-in or a sign-out has replaced it, so that its answer is nobody's any more. */
  isOutdated: () => boolean
}

interface HeldOperation {
  send: () => void
  refuse: () => void
}

const IDENTITY_GENERATION = 'identityGeneration'

// The new identity's cookie lands with a switch's response, before the store resets, so an
// operation begun under the earlier identity could act as the new one. Sends wait out a switch:
// a failed one sends what it held, and a successful one refuses every send until the reset.
class IdentitySwitchGate {
  private generation = 0
  // A sign-in or sign-out outdates every switch begun before it.
  private epoch = 0
  private switchesUnderway = 0
  private awaitingReset = false
  private readonly held = new Set<HeldOperation>()

  readonly link = new ApolloLink((operation, forward) => {
    const began = operation.getContext()[IDENTITY_GENERATION] as number | undefined
    if (began === undefined) {
      operation.setContext({ [IDENTITY_GENERATION]: this.generation })
    }
    if (this.awaitingReset || (began !== undefined && began !== this.generation)) {
      return throwError(() => new OperationOfEarlierIdentityError())
    }
    if (this.switchesUnderway === 0) {
      return forward(operation)
    }
    return new Observable((observer) => {
      let sent: Subscription | undefined
      const entry: HeldOperation = {
        send: () => {
          sent = forward(operation).subscribe(observer)
        },
        refuse: () => observer.error(new OperationOfEarlierIdentityError()),
      }
      this.held.add(entry)
      return () => {
        this.held.delete(entry)
        sent?.unsubscribe()
      }
    })
  })

  begin(): IdentitySwitch {
    this.switchesUnderway += 1
    const epoch = this.epoch
    const generation = this.generation
    let settled = false
    const settle = (settleHeld: (entry: HeldOperation) => void) => {
      if (settled || epoch !== this.epoch) return
      settled = true
      this.switchesUnderway -= 1
      if (this.switchesUnderway > 0 && !this.awaitingReset) return
      const entries = [...this.held]
      this.held.clear()
      entries.forEach(settleHeld)
    }
    return {
      succeeded: () => {
        this.generation += 1
        this.awaitingReset = true
        settle((entry) => entry.refuse())
      },
      failed: () => settle((entry) => (this.awaitingReset ? entry.refuse() : entry.send())),
      isCurrent: () => epoch === this.epoch && generation === this.generation,
      isOutdated: () => epoch !== this.epoch,
    }
  }

  storeReset() {
    this.awaitingReset = false
  }

  // A sign-in or sign-out clears the store for another identity, whatever switch was underway.
  storeCleared() {
    this.epoch += 1
    this.generation += 1
    this.switchesUnderway = 0
    this.awaitingReset = false
    const entries = [...this.held]
    this.held.clear()
    entries.forEach((entry) => entry.refuse())
  }

  /** Whether the operation began under the identity that is current now. */
  isCurrent(operation: ApolloLink.Operation): boolean {
    return operation.getContext()[IDENTITY_GENERATION] === this.generation
  }

  bindToCurrent(): DefaultContext {
    return { [IDENTITY_GENERATION]: this.generation }
  }

  watchCurrent(): () => boolean {
    const generation = this.generation
    return () => generation === this.generation
  }
}

const gates = new WeakMap<ApolloClient, IdentitySwitchGate>()

function gateOf(client: ApolloClient): IdentitySwitchGate {
  const gate = gates.get(client)
  if (!gate) throw new Error('The client was not created by createApolloClient.')
  return gate
}

/**
 * Starts a Household or Profile switch on a client from createApolloClient: its operations wait
 * for the switch's answer, and after a successful switch none goes out until the store resets.
 */
export function beginIdentitySwitch(client: ApolloClient): IdentitySwitch {
  return gateOf(client).begin()
}

/**
 * Holds the operations of a client from createApolloClient until the returned function sends them.
 * One that nobody waits for any more by then, as when its page has closed, is never sent.
 */
export function holdOperations(client: ApolloClient): () => void {
  return gateOf(client).begin().failed
}

/**
 * The context for an operation on a client from createApolloClient that may act only as the
 * identity current now. Sent after a sign-in, a sign-out or a successful switch, the operation is
 * refused, so that work queued under one identity never goes out as the next.
 */
export function boundToCurrentIdentity(client: ApolloClient): DefaultContext {
  return gateOf(client).bindToCurrent()
}

/**
 * Answers, whenever it is asked, whether the identity current now is still the one of a client from
 * createApolloClient: no sign-in, sign-out or successful switch has replaced it since.
 */
export function watchCurrentIdentity(client: ApolloClient): () => boolean {
  return gateOf(client).watchCurrent()
}

const CSRF_RETRY_ATTEMPTED = 'csrfRetryAttempted'

// No auth link: cookies and the service worker own the session; the CSRF echo is the only header
// the client adds. Subscriptions take the WebSocket link when one is given; everything else posts,
// through the sign-in watch when one is given.
export function createApolloClient(
  onAuthRoute: (route: AuthRoute) => void,
  subscriptionLink?: ApolloLink,
  signInWatch?: ApolloLink,
): ApolloClient {
  const gate = new IdentitySwitchGate()
  const errorLink = new ErrorLink(({ error, operation, forward }) => {
    const context = extractAuthContext(error)
    if (
      isCsrfRejection(context.networkStatus, context.networkCode) &&
      operation.getContext()[CSRF_RETRY_ATTEMPTED] !== true
    ) {
      operation.setContext({ [CSRF_RETRY_ATTEMPTED]: true })
      const { headers } = operation.getContext() as { headers?: Record<string, string> }
      return from(waitForAnotherCsrfToken(headers?.[CSRF_HEADER] ?? null)).pipe(
        mergeMap(() => forward(operation)),
      )
    }

    // The session probe opts out of the navigation only; it still gets the CSRF retry.
    if (operation.getContext().skipAuthRouting) {
      return
    }

    // A change can wait so long for its answer that the person has signed in again by then.
    const route = decideAuthRoute(context)
    if (route && gate.isCurrent(operation)) {
      onAuthRoute(route)
    }
  })

  // Synchronous, so the header reads the cookie as the request goes out, and no switch can begin
  // between the gate admitting an operation and the HTTP link sending it.
  const csrfLink = new ApolloLink((operation, forward) => {
    operation.setContext(({ headers }) => ({
      headers: { ...(headers as Record<string, string> | undefined), ...csrfHeaders() },
    }))
    return forward(operation)
  })

  const httpLink = new HttpLink({
    uri: (operation) => {
      const { playbackSessionId } = operation.getContext()
      if (!playbackSessionId) return '/graphql'
      return `/graphql?${new URLSearchParams({ ps: playbackSessionId }).toString()}`
    },
    credentials: 'same-origin',
  })

  // Generated possibleTypes keep fragment matching correct across unions; a mismatch drops
  // fields silently.
  const cache = new ResetCountingCache({
    possibleTypes: generatedIntrospection.possibleTypes,
    typePolicies: {
      // Navigation can load names even when Home's list fails. A names-only response must
      // never supply Home's membership or replace its order while its shelves recover.
      Query: {
        fields: {
          libraries: {
            keyArgs: (_, { field }) =>
              field?.selectionSet?.selections.some(
                (selection) =>
                  selection.kind === Kind.FRAGMENT_SPREAD && selection.name.value === 'HomeLibrary',
              )
                ? 'libraries:home'
                : false,
          },
          notifications: notificationsField,
        },
      },
      ShareCode: { fields: { status: { merge: laterStatus } } },
      // One Me per session, which screens read in parts: each part adds to it, never replaces it.
      Me: { merge: true },
      Library: {
        fields: {
          alphabetIndex: { merge: false },
          // One loaded window per ordering and filter, however many titles each page asked for.
          items: { keyArgs: ['sort', 'filter'] },
          recentlyAdded: { keyArgs: false },
        },
      },
      MediaEdge: { fields: { node: { read: readableNode } } },
      RecentlyAddedEdge: { fields: { node: { read: readableRecentlyAddedNode } } },
      ContinueWatchingEdge: { fields: { node: { read: readableWatchingNode } } },
      // None of these types has an id, so each is stored inside its title. Merging keeps the fields
      // one query read when another query writes different ones.
      SelectedProfileState: { merge: true },
      WatchState: { merge: true },
      WatchProgress: { merge: true },
    },
  })

  // The gate comes first, and again before the CSRF link, which a CSRF retry re-enters to read the
  // new cookie. A retry that the gate held reads the cookie only when it is released.
  const httpChain = ApolloLink.from([
    gate.link,
    discardResponsesSentBeforeStoreReset(cache),
    errorLink,
    gate.link,
    csrfLink,
    liveListLink,
    signInWatch ? signInWatch.concat(httpLink) : httpLink,
  ])
  const link = subscriptionLink
    ? ApolloLink.split(
        ({ operationType }) => operationType === OperationTypeNode.SUBSCRIPTION,
        subscriptionLink,
        httpChain,
      )
    : httpChain

  const client = new ApolloClient({
    link,
    cache,
    // A refetch loading notification clears its error while retaining old data. Keep a refused
    // screen on its last result until the server answers; loading new variables still emits.
    defaultOptions: { watchQuery: { notifyOnNetworkStatusChange: false } },
  })
  // Reset callbacks run after the store empties and before the refetches go out.
  client.onResetStore(() => {
    gate.storeReset()
    return Promise.resolve()
  })
  client.onClearStore(() => {
    gate.storeCleared()
    return Promise.resolve()
  })
  gates.set(client, gate)
  return client
}
