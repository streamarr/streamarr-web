import type { ApolloClient, TypedDocumentNode, OperationVariables } from '@apollo/client'
import { CombinedGraphQLErrors } from '@apollo/client/errors'
import { useApolloClient, useQuery } from '@apollo/client/react'
import { useLayoutEffect, useReducer, useState } from 'react'
import { isForbidden } from '../graphql/errorRouting'
import {
  ContinueWatchingDocument,
  HomeDocument,
  HomeLibrariesDocument,
  RecentlyAddedDocument,
  type HomeQuery,
  type RecentlyAddedShelfFragment,
} from '../graphql/generated/graphql'
import { registerRevalidation } from '../graphql/readAgain'
import { serverSentence } from '../graphql/requestErrors'
import { keepWatchState } from './keepWatchState'
import { useLiveShelves } from './LiveShelvesProvider'
import type { LiveShelves } from './liveShelves'
import { hasShelf } from './recentlyAdded'
import { CONTINUE_WATCHING_LIMIT, showContinueWatching } from '../media/watchStateLists'

const READ_DEADLINE_MS = 15_000
const variables = { continueWatchingFirst: CONTINUE_WATCHING_LIMIT }
const home = { query: HomeDocument, variables }
const watching = 'continueWatching'
const list = 'libraries'
const full = 'home'
export interface SectionFailure {
  key: string
  message: string
  pending: boolean
}

type RecentlyAdded = NonNullable<RecentlyAddedShelfFragment['recentlyAdded']>
type Problem = { message: string; forbidden: boolean; failed: boolean }

interface Attempt {
  controller: AbortController
  done: Promise<void>
  /** The Libraries whose shelf the server refused after it was asked for this answer. */
  refused: Set<string>
}

function problemAt(error: unknown, ...path: (string | number)[]): Problem {
  if (!CombinedGraphQLErrors.is(error))
    return { message: '', forbidden: isForbidden(error), failed: error != null }
  const errors = error.errors.filter(
    ({ path: actual }) =>
      !actual || actual.slice(0, path.length).every((part, i) => path[i] === part),
  )
  return {
    message: errors.map(serverSentence).find(Boolean) ?? '',
    forbidden: errors.some((entry) => entry.extensions?.code === 'FORBIDDEN'),
    failed: errors.length > 0,
  }
}

// A title that failed keeps what the same place in the order last showed, or has no title.
function withLastKnownTitles(
  incoming: RecentlyAdded | null | undefined,
  previous: RecentlyAdded | null | undefined,
) {
  if (!incoming) return incoming
  const known = new Map(previous?.edges?.map((edge) => [edge?.cursor, edge?.node]))
  return {
    ...incoming,
    edges:
      incoming.edges?.map((edge) => {
        if (!edge || edge.node?.target) return edge
        return { ...edge, node: known.get(edge.cursor) ?? null }
      }) ?? null,
  }
}

function createRecovery(client: ApolloClient, live: LiveShelves | null, changed: () => void) {
  const { cache } = client
  const problems = new Map<string, Problem>()
  const pending = new Map<string, Attempt>()
  const current = () => cache.readQuery({ ...home, returnPartialData: true })

  function resolve<T>(
    key: string,
    incoming: T | null | undefined,
    previous: T | null | undefined,
    problem: Problem,
  ): T | null {
    if (incoming != null) {
      problems.delete(key)
      return incoming
    }
    if (!problem.forbidden && previous != null) return previous
    if (problem.forbidden || !problems.get(key)?.forbidden) problems.set(key, problem)
    return null
  }

  // A field error can null every title of a shelf whose connection still arrives.
  function resolveShelf<T extends { edges?: ReadonlyArray<{ node?: unknown } | null> | null }>(
    key: string,
    incoming: T | null | undefined,
    previous: T | null | undefined,
    problem: Problem,
  ) {
    const lost = problem.failed && !incoming?.edges?.some((edge) => edge?.node)
    return resolve(key, lost ? null : incoming, previous, problem)
  }

  function resolveRecentlyAdded(
    key: string,
    incoming: RecentlyAdded | null | undefined,
    previous: RecentlyAdded | null | undefined,
    problem: Problem,
  ) {
    const usable = problem.failed ? withLastKnownTitles(incoming, previous) : incoming
    return resolveShelf(key, usable, previous, problem)
  }

  function forgetShelves(libraries: NonNullable<HomeQuery['libraries']>) {
    for (const library of libraries) {
      cache.evict({
        id: cache.identify(library),
        fieldName: 'recentlyAdded',
        broadcast: false,
      })
    }
  }

  function libraries(
    data: HomeQuery['libraries'] | undefined,
    error: unknown,
    previous: HomeQuery['libraries'] | undefined,
    refused: ReadonlySet<string>,
  ) {
    const problem = problemAt(error, list)
    const next = resolve(list, data, previous, problem)
    if (!next && previous && problem.forbidden) forgetShelves(previous)
    // A Library added by subscription has a name but no shelf until the first read succeeds.
    if (!data)
      return (
        next?.map((library) => ({ ...library, recentlyAdded: library.recentlyAdded ?? null })) ??
        null
      )
    const byId = new Map(previous?.map((library) => [library.id, library.recentlyAdded]))
    return data.map((library, index) => ({
      ...library,
      recentlyAdded: refused.has(library.id)
        ? (byId.get(library.id) ?? null)
        : resolveRecentlyAdded(
            library.id,
            library.recentlyAdded,
            byId.get(library.id),
            problemAt(error, list, index, 'recentlyAdded'),
          ),
    }))
  }

  // A shelf without its first read, or one the server refused, has nothing to keep current.
  function loadedShelves() {
    const loaded = current()?.libraries?.filter(
      (library) => hasShelf(library) && library.recentlyAdded,
    )
    return (loaded ?? []).map((library) => library.id)
  }

  // A shelf that a read brings subscribes after it, and may have missed a change in between.
  async function followNewShelves(followed: readonly string[]) {
    if (live?.follow(loadedShelves(), followed)) await live.readAgainOnceSubscribed()
  }

  async function load(key: string, signal: AbortSignal, refused: ReadonlySet<string>) {
    async function read<T, V extends OperationVariables>(query: TypedDocumentNode<T, V>, args: V) {
      const deadline = new AbortController()
      const timer = setTimeout(() => deadline.abort(), READ_DEADLINE_MS)
      const request = AbortSignal.any([signal, deadline.signal])
      const { data, error } = await client
        .query({
          query,
          variables: args,
          // With automatic writes, errorPolicy 'all' would replace successful lists with null
          // before we could distinguish a transient failure from lost access.
          fetchPolicy: 'no-cache',
          errorPolicy: 'all',
          context: { queryDeduplication: false, fetchOptions: { signal: request } },
        })
        .catch((error: unknown) => ({ data: undefined, error }))
        .finally(() => clearTimeout(timer))
      return { data: keepWatchState(cache, data, error), error }
    }
    const loaded = loadedShelves()
    if (key === full) {
      // Subscribing first leaves no change between the subscription and the read.
      live?.follow(loaded)
      live?.readBegan()
      const { data, error } = await read(HomeDocument, variables)
      if (signal.aborted) return
      const previous = current()
      cache.writeQuery({
        ...home,
        data: {
          continueWatching: resolveShelf(
            watching,
            data?.continueWatching,
            previous?.continueWatching,
            problemAt(error, watching),
          ),
          libraries: libraries(data?.libraries, error, previous?.libraries, refused),
        },
      })
      if (!error) live?.readSucceeded()
      await followNewShelves(loaded)
      return
    }
    if (key === watching) {
      const { data, error } = await read(ContinueWatchingDocument, variables)
      if (signal.aborted) return
      const continueWatching = resolveShelf(
        watching,
        data?.continueWatching,
        null,
        problemAt(error, watching),
      )
      cache.writeQuery({ query: ContinueWatchingDocument, variables, data: { continueWatching } })
      return
    }
    if (key === list) {
      const { data, error } = await read(HomeLibrariesDocument, {})
      if (signal.aborted) return
      cache.writeQuery({
        query: HomeLibrariesDocument,
        data: { libraries: libraries(data?.libraries, error, null, refused) },
      })
      await followNewShelves(loaded)
      return
    }
    const { data, error } = await read(RecentlyAddedDocument, { libraryId: key })
    if (signal.aborted || !current()?.libraries?.some((lib) => lib.id === key)) return
    const problem = problemAt(error, 'library', 'recentlyAdded')
    const shelf = resolveRecentlyAdded(key, data?.library?.recentlyAdded, null, problem)
    if (!shelf || !data) return
    cache.writeQuery({ query: RecentlyAddedDocument, variables: { libraryId: key }, data })
    await followNewShelves(loaded)
  }

  function cancel() {
    for (const attempt of pending.values()) attempt.controller.abort()
    pending.clear()
  }
  function attemptFor(key: string) {
    const whole = pending.get(full)
    return whole && !whole.refused.has(key) ? whole : pending.get(key)
  }
  // An answer that the server owed before it refused a shelf cannot bring that shelf back.
  function refuse(libraryId: string, error: unknown) {
    problems.set(libraryId, problemAt(error))
    pending.get(libraryId)?.controller.abort()
    pending.delete(libraryId)
    for (const attempt of pending.values()) attempt.refused.add(libraryId)
    changed()
  }
  function start(key: string) {
    const existing = attemptFor(key)
    if (existing) return existing.done
    if (key === full) cancel()
    const controller = new AbortController()
    const refused = new Set<string>()
    // Strict Mode can retire the visit in the same turn that opened it.
    const done = Promise.resolve()
      .then(() => {
        if (!controller.signal.aborted) return load(key, controller.signal, refused)
      })
      .finally(() => {
        if (controller.signal.aborted) return
        pending.delete(key)
        changed()
      })
    pending.set(key, { controller, done, refused })
    changed()
    return done
  }
  function retry(keys: string[]) {
    if (keys.includes(watching) && keys.includes(list)) return start(full)
    return Promise.all(keys.map(start))
  }
  const refresh = () => start(full)
  function reset() {
    cancel()
    problems.clear()
    changed()
    return Promise.resolve()
  }
  function subscribe(renew: () => void) {
    const release = showContinueWatching(cache)
    const leave = live?.visit(refuse)
    const stopClear = client.onClearStore(reset)
    const stopReset = client.onResetStore(() => {
      renew()
      return reset()
    })
    return () => {
      cancel()
      stopClear()
      stopReset()
      leave?.()
      release()
    }
  }
  function visit() {
    const keptUp = !live || live.isCurrent()
    const data = cache.readQuery(home)
    const complete =
      data?.continueWatching && data.libraries?.every((library) => library.recentlyAdded)
    if (!keptUp || !complete) void refresh()
  }
  return {
    visit,
    subscribe,
    refresh,
    // A refresh joins a read of all of Home, and replaces any other one.
    pending: () => pending.has(full),
    retry,
    failure: (key: string): SectionFailure => ({
      key,
      message: problems.get(key)?.message ?? '',
      pending: attemptFor(key) !== undefined,
    }),
  }
}

export function useHomeRecovery() {
  // Both the normalized cache and the pending requests change without changing their owner.
  'use no memo'
  const client = useApolloClient()
  const [, changed] = useReducer((n: number) => n + 1, 0)
  const live = useLiveShelves()
  const [recovery, setRecovery] = useState(() => createRecovery(client, live, changed))
  const { observable, dataState } = useQuery(HomeDocument, {
    variables,
    fetchPolicy: 'cache-only',
    returnPartialData: true,
  })
  useLayoutEffect(
    () => recovery.subscribe(() => setRecovery(createRecovery(client, live, changed))),
    [recovery, client, live],
  )
  useLayoutEffect(() => registerRevalidation(observable, recovery), [observable, recovery])
  const result = client.cache.readQuery({ ...home, returnPartialData: true })
  const missing = dataState === 'partial'
  useLayoutEffect(() => recovery.visit(), [recovery])
  useLayoutEffect(() => {
    if (missing) void recovery.refresh()
  }, [recovery, missing])
  return { data: result, retry: recovery.retry, failure: (key: string) => recovery.failure(key) }
}
