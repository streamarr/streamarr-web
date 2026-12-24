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
import type { LiveShelves, NotedChanges } from './liveShelves'
import { hasShelf } from './recentlyAdded'
import { joinPages, storePage, writeShelf, type StoredShelf } from './storedShelf'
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
  /** What it no longer answers for: a section it answered, or a shelf that was refused since. */
  settled: Set<string>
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
function nextPageSize(shown: RecentlyAdded | null | undefined, read: StoredShelf) {
  if (!read.pageInfo.hasNextPage || !read.pageInfo.endCursor) return 0
  const reached = read.edges.at(-1)?.orderKey ?? ''
  const left = shown?.edges?.filter((edge) => edge && edge.orderKey > reached).length ?? 0
  // While nothing that was shown has come, the number of arrivals ahead of it is unknown.
  const onlyArrivals = left > 0 && left === shown?.edges?.length
  return Math.min(onlyArrivals ? read.edges.length : left, LARGEST_PAGE)
}

function createRecovery(client: ApolloClient, live: LiveShelves | null, changed: () => void) {
  const { cache } = client
  const problems = new Map<string, Problem>()
  const pending = new Map<string, Attempt>()
  const current = () => cache.readQuery({ ...home, returnPartialData: true })
  const shownLibrary = (libraryId: string) =>
    current()?.libraries?.find(({ id }) => id === libraryId)

  /** A section that fails keeps its last success in the cache, unless the server refused it. */
  function apply<T>(
    settled: Set<string>,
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
    settled.add(key)
    changed()
    if (incoming != null) {
      problems.delete(key)
      return write(incoming)
    }
    if (!problem.forbidden && stored != null) return
    if (problem.forbidden || !problems.get(key)?.forbidden) problems.set(key, problem)
    write(null)
  }

  function applyWatching(
    settled: Set<string>,
    data: Pick<HomeQuery, 'continueWatching'> | undefined,
    error: unknown,
  ) {
    const problem = problemAt(error, watching)
    const incoming = data?.continueWatching
    // A field error can null every title of a shelf whose connection still arrives.
    const lost = problem.failed && !incoming?.edges?.some((edge) => edge?.node)
    apply(settled, watching, {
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

  /**
   * Applies a page of a shelf after the pages before it. A shelf that grew changes once its last
   * title has come. Until then this returns the pages so far, and only their titles are stored.
   */
  function applyPage(
    settled: Set<string>,
    { libraryId, shelf, problem }: ShelfAnswer,
    before?: StoredShelf,
    changes?: NotedChanges,
  ): StoredShelf | undefined {
    const library = shownLibrary(libraryId)
    if (!library || settled.has(libraryId)) return undefined
    const shown = library.recentlyAdded
    return cache.batch({
      update() {
        const page = shelf && storePage(cache, shelf, { failed: problem.failed, shown })
        const incoming = page && before ? joinPages(before, page) : page
        if (incoming && nextPageSize(shown, incoming) > 0) return incoming
        apply(settled, libraryId, {
          incoming,
          stored: shown,
          problem,
          write(stored) {
            writeShelf(cache, libraryId, stored)
            changes?.applyAgain()
          },
        })
        return undefined
      },
    })
  }

  /** Applies the list and each shelf. Returns the shelves that wait for more pages. */
  function applyLibraries(
    settled: Set<string>,
    data: Pick<HomeQuery, 'libraries'> | undefined,
    error: unknown,
  ) {
    const stored = current()?.libraries
    const problem = problemAt(error, list)
    apply(settled, list, {
      incoming: data?.libraries,
      stored,
      problem,
      write(libraries) {
        if (!libraries) forgetShelves(stored ?? [])
        cache.writeQuery({ query: HomeLibraryNamesDocument, data: { libraries } })
      },
    })
    // A Library added by subscription has a name but no shelf until the first read succeeds.
    const unanswered = (stored ?? []).map(({ id }) => ({ libraryId: id, shelf: null, problem }))
    return (shelvesIn(data, error) ?? unanswered).flatMap((answer) => {
      const pages = applyPage(settled, answer)
      return pages ? [{ libraryId: answer.libraryId, pages }] : []
    })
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

  async function load(key: string, signal: AbortSignal, settled: Set<string>) {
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
    // The pages so far predate every change that comes while the read waits for the others.
    async function readTheRest(libraryId: string, pages: StoredShelf) {
      const changes = live?.noteChanges(libraryId)
      try {
        return await readPagesAfter(libraryId, pages, changes)
      } finally {
        changes?.forget()
      }
    }
    /** Returns whether every page came whole. */
    async function readPagesAfter(
      libraryId: string,
      pages: StoredShelf,
      changes?: NotedChanges,
    ): Promise<boolean> {
      const first = nextPageSize(shownLibrary(libraryId)?.recentlyAdded, pages)
      const after = pages.pageInfo.endCursor!
      const { data, error } = await read(RecentlyAddedPageDocument, { libraryId, first, after })
      if (signal.aborted) return false
      const problem = problemAt(error, 'library', 'recentlyAdded')
      const page = { libraryId, shelf: data?.library.recentlyAdded, problem }
      const more = applyPage(settled, page, pages, changes)
      return (!more || (await readPagesAfter(libraryId, more, changes))) && !problem.failed
    }
    const loaded = loadedShelves()
    if (key === full) {
      // Subscribing first leaves no change between the subscription and the read.
      live?.follow(loaded)
      live?.readBegan()
      const { data, error } = await read(HomeDocument, variables)
      if (signal.aborted) return
      const growing = cache.batch({
        update() {
          applyWatching(settled, data, error)
          return applyLibraries(settled, data, error)
        },
      })
      settled.add(full)
      const rest = Promise.all(growing.map(({ libraryId, pages }) => readTheRest(libraryId, pages)))
      const [whole] = await Promise.all([rest, followNewShelves(loaded)])
      if (!signal.aborted && !error && whole.every(Boolean)) live?.readSucceeded()
      return
    }
    if (key === watching) {
      const { data, error } = await read(ContinueWatchingDocument, variables)
      if (signal.aborted) return
      applyWatching(settled, data, error)
      return
    }
    if (key === list) {
      const { data, error } = await read(HomeLibrariesDocument, {})
      if (signal.aborted) return
      cache.batch({ update: () => applyLibraries(settled, data, error) })
      await followNewShelves(loaded)
      return
    }
    const { data, error } = await read(RecentlyAddedDocument, { libraryId: key })
    if (signal.aborted) return
    const problem = problemAt(error, 'library', 'recentlyAdded')
    applyPage(settled, { libraryId: key, shelf: data?.library.recentlyAdded, problem })
    await followNewShelves(loaded)
  }

  function cancel() {
    for (const attempt of pending.values()) attempt.controller.abort()
    pending.clear()
  }
  function attemptFor(key: string) {
    const attempts = [pending.get(full), pending.get(key)]
    return attempts.find((attempt) => attempt && !attempt.settled.has(key))
  }
  // An answer that the server owed before it refused a shelf cannot bring that shelf back.
  function refuse(libraryId: string, error: unknown) {
    problems.set(libraryId, problemAt(error))
    pending.get(libraryId)?.controller.abort()
    pending.delete(libraryId)
    for (const attempt of pending.values()) attempt.settled.add(libraryId)
    changed()
  }
  function start(key: string) {
    const existing = attemptFor(key)
    if (existing) return existing.done
    if (key === full) cancel()
    const controller = new AbortController()
    const settled = new Set<string>()
    // Strict Mode can retire the visit in the same turn that opened it.
    const done = Promise.resolve()
      .then(() => {
        if (!controller.signal.aborted) return load(key, controller.signal, settled)
      })
      .finally(() => {
        if (controller.signal.aborted) return
        pending.delete(key)
        changed()
      })
    pending.set(key, { controller, done, settled })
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
    // A refresh joins a read of all of Home that waits for its answer, and replaces any other one.
    pending: () => attemptFor(full) !== undefined,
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
