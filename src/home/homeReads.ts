import type { ApolloClient, OperationVariables, TypedDocumentNode } from '@apollo/client'
import { useApolloClient } from '@apollo/client/react'
import { useSyncExternalStore } from 'react'
import { isForbidden } from '../graphql/errorRouting'
import {
  LibrariesDocument,
  RecentlyAddedDocument,
  type LibrariesQuery,
} from '../graphql/generated/graphql'
import { requestFailureMessage } from '../graphql/requestErrors'
import { continueWatchingQuery, showContinueWatching } from '../media/watchStateLists'

type Library = LibrariesQuery['libraries'][number]
type Listener = () => void
type Read = () => Promise<'updated' | 'failed' | 'cancelled'>
type Outcome = 'unread' | 'authorized' | { kind: 'refused' | 'failed'; message: string }
const MAX_SHELF_READS = 4

// Bound the fan-out for large servers, including retries and subscription-driven additions.
function shelfQueue() {
  const waiting: Listener[] = []
  let active = 0
  async function acquire() {
    if (active >= MAX_SHELF_READS) return new Promise<void>((resolve) => waiting.push(resolve))
    active++
  }
  function release() {
    const next = waiting.shift()
    if (next) return next()
    active--
  }
  return async (work: Read) => {
    await acquire()
    try {
      return await work()
    } finally {
      release()
    }
  }
}

export interface Failure {
  message: string
  pending: boolean
  retry: () => Promise<unknown>
}

interface ReadOptions<T, V extends OperationVariables> {
  client: ApolloClient
  query: TypedDocumentNode<T, V>
  variables: V
  changed: Listener
  schedule?: (work: Read) => ReturnType<Read>
}

// The cache owns the result, including empty connections. Only attempts and failures live here.
function createRead<T, V extends OperationVariables>({
  client,
  query,
  variables,
  changed,
  schedule,
}: ReadOptions<T, V>) {
  const key = { query, variables }
  let current: { controller: AbortController; done: ReturnType<Read> } | undefined
  let outcome: Outcome = 'unread'
  let stop: Listener | undefined
  const data = () => (outcome === 'authorized' ? client.cache.readQuery(key) : null)

  function failed(error: unknown) {
    const message = requestFailureMessage(error, '')
    if (isForbidden(error)) return { kind: 'refused', message } as const
    if (data() || (typeof outcome === 'object' && outcome.kind === 'refused')) return outcome
    return { kind: 'failed', message } as const
  }

  async function run(signal: AbortSignal): ReturnType<Read> {
    if (signal.aborted) return 'cancelled'
    try {
      // Apollo would otherwise normalize a cancelled attempt before we can check its identity.
      const result = await client.query({
        ...key,
        fetchPolicy: 'no-cache',
        context: { queryDeduplication: false, fetchOptions: { signal } },
      })
      if (signal.aborted) return 'cancelled'
      if (!result.data) throw new Error('Missing query result')
      outcome = 'authorized'
      client.cache.writeQuery({ ...key, data: result.data })
      return 'updated'
    } catch (error) {
      if (signal.aborted) return 'cancelled'
      outcome = failed(error)
      return 'failed'
    }
  }

  function read(): ReturnType<Read> {
    if (current) return current.done
    const controller = new AbortController()
    const start = () => run(controller.signal)
    const done = (schedule ? schedule(start) : Promise.resolve().then(start)).finally(() => {
      if (controller.signal.aborted) return
      current = undefined
      changed()
    })
    current = { controller, done }
    if (typeof outcome === 'object') changed()
    return done
  }

  function watch() {
    stop ??= client.cache.watch({
      ...key,
      optimistic: true,
      callback: (diff) => {
        if (!diff.complete && outcome === 'authorized' && !current) void read()
        changed()
      },
    })
  }

  function cancel() {
    stop?.()
    stop = undefined
    current?.controller.abort()
    current = undefined
  }

  return {
    data,
    read,
    watch,
    cancel,
    failure: () =>
      typeof outcome === 'object'
        ? { message: outcome.message, retry: read, pending: !!current }
        : undefined,
    pending: () => !!current,
  }
}

function createHomeReads(client: ApolloClient) {
  const viewers = new Set<Listener>()
  let visited = false
  const navigation = new Set<Listener>()
  let snapshot: ReturnType<typeof view> | undefined
  function changed() {
    snapshot = undefined
    viewers.forEach((listener) => listener())
  }

  const schedule = shelfQueue()
  const watching = createRead({ client, ...continueWatchingQuery, changed })
  const libraries = createRead({
    client,
    query: LibrariesDocument,
    variables: {},
    changed: listChanged,
  })
  const recent = (libraryId: string) =>
    createRead({
      client,
      query: RecentlyAddedDocument,
      variables: { libraryId },
      changed,
      schedule,
    })
  const shelves = new Map<string, ReturnType<typeof recent>>()
  const listed = () =>
    libraries
      .data()
      ?.libraries.filter((library) => library.type === 'MOVIE' || library.type === 'SERIES') ?? []

  function listChanged() {
    syncShelves()
    changed()
    navigation.forEach((listener) => listener())
  }

  function syncShelves() {
    const ordered = listed()
    const ids = new Set(ordered.map((library) => library.id))
    for (const [id, shelf] of shelves) {
      if (ids.has(id)) continue
      shelf.cancel()
      shelves.delete(id)
    }
    if (!viewers.size) return
    for (const { id } of ordered) {
      if (shelves.has(id)) continue
      const shelf = recent(id)
      shelves.set(id, shelf)
      shelf.watch()
      void shelf.read()
    }
  }

  async function refreshLibraries() {
    const result = await libraries.read()
    if (!viewers.size || result === 'cancelled' || !libraries.data()) return
    const targets = Array.from(shelves.values()).filter(
      (shelf) => result === 'updated' || !shelf.data(),
    )
    await Promise.all(targets.map((shelf) => shelf.read()))
  }

  function readAgain() {
    return Promise.all([refreshLibraries(), viewers.size && watching.read()])
  }

  function subscribeNavigation(listener: Listener) {
    navigation.add(listener)
    libraries.watch()
    if (!libraries.data() && !viewers.size) void libraries.read()
    return () => {
      navigation.delete(listener)
      if (!navigation.size && !viewers.size) libraries.cancel()
    }
  }

  function subscribe(listener: Listener) {
    viewers.add(listener)
    const release = showContinueWatching(client.cache)
    libraries.watch()
    watching.watch()
    for (const shelf of shelves.values()) shelf.watch()
    if (!visited && libraries.data()) syncShelves()
    else void refreshLibraries()
    visited = true
    void watching.read()
    return () => {
      viewers.delete(listener)
      release()
      if (viewers.size) return
      snapshot = undefined
      watching.cancel()
      for (const shelf of shelves.values()) shelf.cancel()
      if (!navigation.size) libraries.cancel()
    }
  }

  function reset() {
    libraries.cancel()
    watching.cancel()
    for (const shelf of shelves.values()) shelf.cancel()
    shelves.clear()
    stores.delete(client)
    unregisterClear()
    unregisterReset()
    changed()
    navigation.forEach((listener) => listener())
    return Promise.resolve()
  }
  const unregisterClear = client.onClearStore(reset)
  const unregisterReset = client.onResetStore(reset)

  function rail(library: Library) {
    const shelf = shelves.get(library.id)
    const result = shelf?.data()
    return { library, items: result?.library.items, failure: shelf?.failure() }
  }

  function view() {
    const failure = libraries.failure()
    return {
      libraries: libraries.data(),
      listFailure: failure && { ...failure, retry: refreshLibraries },
      watching: watching.data(),
      watchingFailure: watching.failure(),
      rails: listed().map(rail),
    }
  }

  return {
    snapshot: () => (snapshot ??= view()),
    subscribe,
    subscribeNavigation,
    libraries,
    active: () => viewers.size + navigation.size > 0,
    reading: () =>
      libraries.pending() ||
      watching.pending() ||
      Array.from(shelves.values()).some((shelf) => shelf.pending()),
    readAgain,
  }
}

const stores = new WeakMap<ApolloClient, ReturnType<typeof createHomeReads>>()

function useReads() {
  const client = useApolloClient()
  let store = stores.get(client)
  if (!store) {
    store = createHomeReads(client)
    stores.set(client, store)
  }
  return store
}

export function useHomeLibraries() {
  const store = useReads()
  return useSyncExternalStore(store.subscribeNavigation, store.libraries.data)
}

export function useHomeReads() {
  const store = useReads()
  return useSyncExternalStore(store.subscribe, store.snapshot)
}

export function readHomeAgain(client: ApolloClient) {
  const store = stores.get(client)
  if (store?.active()) return store.readAgain()
}

export function isReadingHome(client: ApolloClient) {
  return stores.get(client)?.reading() ?? false
}
