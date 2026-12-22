import type { ApolloClient, TypedDocumentNode, OperationVariables } from '@apollo/client'
import { CombinedGraphQLErrors } from '@apollo/client/errors'
import { useApolloClient, useQuery } from '@apollo/client/react'
import { useLayoutEffect, useReducer, useState } from 'react'
import { isForbidden } from '../graphql/errorRouting'
import {
  ContinueWatchingDocument,
  HomeDocument,
  HomeLibrariesDocument,
  HomeLibraryNamesDocument,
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
import { storePage, writeShelf } from './storedShelf'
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

/** The shelf of one Library as the server answered it, with what went wrong for it. */
interface ShelfAnswer {
  libraryId: string
  shelf: RecentlyAdded | null | undefined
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

function shelvesIn(data: Pick<HomeQuery, 'libraries'> | undefined, error: unknown) {
  return data?.libraries?.map(({ id, recentlyAdded }, index): ShelfAnswer => ({
    libraryId: id,
    shelf: recentlyAdded,
    problem: problemAt(error, list, index, 'recentlyAdded'),
  }))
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
  const shownShelf = (libraryId: string) =>
    current()?.libraries?.find(({ id }) => id === libraryId)?.recentlyAdded

  /** A section that fails keeps its last success in the cache, unless the server refused it. */
  function apply<T>(
    key: string,
    {
      incoming,
      stored,
      problem,
      write,
    }: {
      incoming: T | null | undefined
      stored: unknown
      problem: Problem
      write: (answer: T | null) => void
    },
  ) {
    if (incoming != null) {
      problems.delete(key)
      return write(incoming)
    }
    if (!problem.forbidden && stored != null) return
    if (problem.forbidden || !problems.get(key)?.forbidden) problems.set(key, problem)
    write(null)
  }

  function applyWatching(data: Pick<HomeQuery, 'continueWatching'> | undefined, error: unknown) {
    const problem = problemAt(error, watching)
    const incoming = data?.continueWatching
    // A field error can null every title of a shelf whose connection still arrives.
    const lost = problem.failed && !incoming?.edges?.some((edge) => edge?.node)
    apply(watching, {
      incoming: lost ? null : incoming,
      stored: current()?.continueWatching,
      problem,
      write: (continueWatching) =>
        cache.writeQuery({
          query: ContinueWatchingDocument,
          variables,
          data: { continueWatching },
        }),
    })
  }

  function applyShelf({ libraryId, shelf, problem }: ShelfAnswer) {
    const shown = shownShelf(libraryId)
    apply(libraryId, {
      incoming: shelf && storePage(cache, shelf, { failed: problem.failed, shown }),
      stored: shown,
      problem,
      write: (stored) => writeShelf(cache, libraryId, stored),
    })
  }

  function applyLibraries(
    data: Pick<HomeQuery, 'libraries'> | undefined,
    {
      error,
      shelves,
      refused,
    }: { error: unknown; shelves: ShelfAnswer[] | undefined; refused: ReadonlySet<string> },
  ) {
    const stored = current()?.libraries
    const problem = problemAt(error, list)
    apply(list, {
      incoming: data?.libraries,
      stored,
      problem,
      write(libraries) {
        if (!libraries) forgetShelves(stored ?? [])
        cache.writeQuery({ query: HomeLibraryNamesDocument, data: { libraries } })
      },
    })
    // A Library added by subscription has a name but no shelf until the first read succeeds.
    const unanswered = current()?.libraries?.map(({ id }) => ({
      libraryId: id,
      shelf: null,
      problem,
    }))
    for (const answer of shelves ?? unanswered ?? [])
      if (!refused.has(answer.libraryId)) applyShelf(answer)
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
      { libraryId, shelf, problem }: ShelfAnswer,
      earlier: HomeQuery | undefined,
    ): Promise<ShelfAnswer> {
      const first = shelf ? nextPageSize(shownShelf(libraryId), shelf) : 0
      if (!shelf?.pageInfo.endCursor || first === 0) return { libraryId, shelf, problem }
      const { data, error } = await read(
        RecentlyAddedPageDocument,
        { libraryId, first, after: shelf.pageInfo.endCursor },
        earlier,
      )
      const page = data?.library.recentlyAdded
      const pageProblem = problemAt(error, 'library', 'recentlyAdded')
      return readToTheLastShown(
        {
          libraryId,
          shelf: page ? joinPages(shelf, page) : null,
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
      const firstPages = shelvesIn(data, error)
      const shelves =
        firstPages &&
        (await Promise.all(firstPages.map((answer) => readToTheLastShown(answer, data))))
      if (signal.aborted) return
      cache.batch({
        update() {
          applyWatching(data, error)
          applyLibraries(data, { error, shelves, refused })
        },
      })
      if (!error && !shelves?.some(({ problem }) => problem.failed)) live?.readSucceeded()
      await followNewShelves(loaded)
      return
    }
    if (key === watching) {
      const { data, error } = await read(ContinueWatchingDocument, variables)
      if (signal.aborted) return
      applyWatching(data, error)
      return
    }
    if (key === list) {
      const { data, error } = await read(HomeLibrariesDocument, {})
      if (signal.aborted) return
      const shelves = shelvesIn(data, error)
      cache.batch({ update: () => applyLibraries(data, { error, shelves, refused }) })
      await followNewShelves(loaded)
      return
    }
    const { data, error } = await read(RecentlyAddedDocument, { libraryId: key })
    if (signal.aborted || !current()?.libraries?.some((lib) => lib.id === key)) return
    const problem = problemAt(error, 'library', 'recentlyAdded')
    applyShelf({ libraryId: key, shelf: data?.library.recentlyAdded, problem })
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
