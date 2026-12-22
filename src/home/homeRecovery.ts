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
  RecentlyAddedPageDocument,
  type HomeQuery,
  type RecentlyAddedPageFieldsFragment,
} from '../graphql/generated/graphql'
import { registerRevalidation } from '../graphql/readAgain'
import { serverSentence } from '../graphql/requestErrors'
import { keepWatchState } from './keepWatchState'
import { useLiveShelves } from './LiveShelvesProvider'
import type { LiveShelves } from './liveShelves'
import { hasShelf } from './recentlyAdded'
import { definedEdges } from '../media/edges'
import { CONTINUE_WATCHING_LIMIT, showContinueWatching } from '../media/watchStateLists'

const READ_DEADLINE_MS = 15_000
const LARGEST_PAGE = 100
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

type RecentlyAdded = RecentlyAddedPageFieldsFragment
type Problem = { message: string; forbidden: boolean; failed: boolean }

/** A Library as the server answered it, with what went wrong for its shelf. */
interface LibraryAnswer {
  library: NonNullable<HomeQuery['libraries']>[number]
  problem: Problem
}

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

function answersIn(data: Pick<HomeQuery, 'libraries'> | undefined, error: unknown) {
  return data?.libraries?.map((library, index): LibraryAnswer => {
    return { library, problem: problemAt(error, list, index, 'recentlyAdded') }
  })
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

/** How many titles to ask for next. None once the read holds the last one that was shown. */
function nextPageSize(shown: RecentlyAdded | null | undefined, read: RecentlyAdded) {
  if (!read.pageInfo.hasNextPage) return 0
  const reached = read.edges?.at(-1)?.orderKey ?? ''
  const left = shown?.edges?.filter((edge) => edge && edge.orderKey > reached).length ?? 0
  // While nothing that was shown has come, the number of arrivals ahead of it is unknown.
  const onlyArrivals = left > 0 && left === shown?.edges?.length
  return Math.min(onlyArrivals ? (read.edges?.length ?? left) : left, LARGEST_PAGE)
}

// A title that moved between the two reads can come with both.
function joinPages(shelf: RecentlyAdded, page: RecentlyAdded): RecentlyAdded {
  const { hasNextPage, endCursor } = page.pageInfo
  const held = new Set(definedEdges(shelf.edges).map(({ node }) => node.id))
  const added = page.edges?.filter((edge) => !edge?.node || !held.has(edge.node.id))
  return {
    ...shelf,
    edges: [...(shelf.edges ?? []), ...(added ?? [])],
    pageInfo: { ...shelf.pageInfo, hasNextPage, endCursor },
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
    answers: LibraryAnswer[] | undefined,
    error: unknown,
    previous: HomeQuery['libraries'] | undefined,
    refused: ReadonlySet<string>,
  ) {
    const problem = problemAt(error, list)
    const answered = answers?.map(({ library }) => library)
    const next = resolve(list, answered, previous, problem)
    if (!next && previous && problem.forbidden) forgetShelves(previous)
    // A Library added by subscription has a name but no shelf until the first read succeeds.
    if (!answers)
      return (
        next?.map((library) => ({ ...library, recentlyAdded: library.recentlyAdded ?? null })) ??
        null
      )
    const byId = new Map(previous?.map((library) => [library.id, library.recentlyAdded]))
    return answers.map(({ library, problem: shelfProblem }) => ({
      ...library,
      recentlyAdded: refused.has(library.id)
        ? (byId.get(library.id) ?? null)
        : resolveRecentlyAdded(
            library.id,
            library.recentlyAdded,
            byId.get(library.id),
            shelfProblem,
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
    async function read<T, V extends OperationVariables>(
      query: TypedDocumentNode<T, V>,
      args: V,
      earlier?: HomeQuery,
    ) {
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
      return { data: keepWatchState(cache, { data, error, earlier }), error }
    }
    // A shelf that grew shows more than its first page. A read that ends earlier would drop the rest.
    async function readToTheLastShown(
      { library, problem }: LibraryAnswer,
      earlier: HomeQuery | undefined,
    ): Promise<LibraryAnswer> {
      const shelf = library.recentlyAdded
      const shown = current()?.libraries?.find(({ id }) => id === library.id)?.recentlyAdded
      const first = shelf ? nextPageSize(shown, shelf) : 0
      if (!shelf?.pageInfo.endCursor || first === 0) return { library, problem }
      const { data, error } = await read(
        RecentlyAddedPageDocument,
        { libraryId: library.id, first, after: shelf.pageInfo.endCursor },
        earlier,
      )
      const page = data?.library.recentlyAdded
      const pageProblem = problemAt(error, 'library', 'recentlyAdded')
      return readToTheLastShown(
        {
          library: { ...library, recentlyAdded: page ? joinPages(shelf, page) : null },
          problem: pageProblem.failed ? pageProblem : problem,
        },
        earlier,
      )
    }
    const loaded = loadedShelves()
    if (key === full) {
      // Subscribing first leaves no change between the subscription and the read.
      live?.follow(loaded)
      live?.readBegan()
      const { data, error } = await read(HomeDocument, variables)
      const firstPages = answersIn(data, error)
      const answers =
        firstPages &&
        (await Promise.all(firstPages.map((answer) => readToTheLastShown(answer, data))))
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
          libraries: libraries(answers, error, previous?.libraries, refused),
        },
      })
      if (!error && !answers?.some(({ problem }) => problem.failed)) live?.readSucceeded()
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
        data: { libraries: libraries(answersIn(data, error), error, null, refused) },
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
