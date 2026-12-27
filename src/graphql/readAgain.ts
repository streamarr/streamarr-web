import type {
  ApolloClient,
  DocumentNode,
  ObservableQuery,
  OperationVariables,
} from '@apollo/client'
import { isForbidden } from './errorRouting'

interface Revalidation {
  refresh: () => Promise<unknown>
  pending: () => boolean
}
const recovery = new WeakMap<object, Revalidation>()

/** A cache-only view whose network reads must handle partial results before Apollo writes them. */
export function registerRevalidation<T, V extends OperationVariables>(
  query: ObservableQuery<T, V>,
  handler: Revalidation,
) {
  recovery.set(query, handler)
  return () => {
    recovery.delete(query)
  }
}

// A read beside a query leaves the query's own status alone, so the reads in flight are counted
// here for callers that must wait for them.
const readsInFlight = new WeakMap<object, { count: number }>()

function readsOf(query: object): { count: number } {
  let reads = readsInFlight.get(query)
  if (!reads) {
    reads = { count: 0 }
    readsInFlight.set(query, reads)
  }
  return reads
}

/**
 * Reads every active query again and settles once every read has. A failed read leaves each screen
 * on its last result, but a query that already failed, or whose answer is forbidden, reads again
 * through its own refetch so that its screen shows the error.
 */
export function readActiveQueriesAgain(client: ApolloClient): Promise<unknown> {
  return readEachAgain(client, client.getObservableQueries('active'))
}

/**
 * Reads the active queries of `documents` again after a change, as `readActiveQueriesAgain` does.
 * The answer to a read already in flight can be from before the change, and a new read would join
 * it, so a query that is reading settles first and then, if still active, reads again.
 */
export function readQueriesAgain(
  client: ApolloClient,
  documents: DocumentNode[],
): Promise<unknown> {
  const isActive = (query: ObservableQuery) => client.getObservableQueries('active').has(query)
  const queries = [...client.getObservableQueries(documents)].filter(isActive)
  return Promise.allSettled(
    queries.map(async (query) => {
      if (isReading(query)) await readAgain(client, query).catch(() => undefined)
      if (isActive(query)) await readAgain(client, query)
    }),
  )
}

function readEachAgain(client: ApolloClient, queries: Set<ObservableQuery>): Promise<unknown> {
  return Promise.allSettled([...queries].map((query) => readAgain(client, query)))
}

// Whether `readActiveQueriesAgain` or `readQueriesAgain` is reading `query` now.
function isReadingAgain(query: object): boolean {
  return readsOf(query).count > 0
}

/** Whether `query` has a read in flight, its own or one beside it. A refetch would join that read. */
export function isReading<TData, TVariables extends OperationVariables>(
  query: ObservableQuery<TData, TVariables>,
): boolean {
  return (
    query.getCurrentResult().loading || isReadingAgain(query) || !!recovery.get(query)?.pending()
  )
}

/**
 * Notes the active queries with a read in flight, and returns a read again of those that are still
 * active by then.
 */
export function laterReadOfThoseReading(client: ApolloClient): () => Promise<unknown> {
  const noted = new Set([...client.getObservableQueries('active')].filter(isReading))
  return () => {
    const active = [...client.getObservableQueries('active')]
    return readEachAgain(client, new Set(active.filter((query) => noted.has(query))))
  }
}

/**
 * Refetches `query` with a read sent after every read of it now in flight. The answer to a read in
 * flight can be from before a change the caller has just made, and a refetch would join that read,
 * so this refetch waits for its answer and then reads again.
 */
export async function refetchAfterReadsInFlight<TData, TVariables extends OperationVariables>(
  query: ObservableQuery<TData, TVariables>,
): Promise<ApolloClient.QueryResult<TData>> {
  if (isReading(query)) await query.refetch().catch(() => undefined)
  return query.refetch()
}

async function readAgain(client: ApolloClient, query: ObservableQuery): Promise<unknown> {
  const reads = readsOf(query)
  reads.count += 1
  try {
    return await readKeepingTheLastResult(client, query)
  } finally {
    reads.count -= 1
  }
}

async function readKeepingTheLastResult(
  client: ApolloClient,
  query: ObservableQuery,
): Promise<unknown> {
  if (query.options.fetchPolicy === 'cache-only') return recovery.get(query)?.refresh()
  // A screen that already shows its failure has nothing to keep, and an answer equal to the
  // cache would never reach it through the cache.
  if (query.getCurrentResult().error) return query.refetch()
  try {
    return await client.query({
      query: query.query,
      variables: query.variables,
      // A live list's context takes this read through the changes that arrive on its way.
      context: query.options.context,
      fetchPolicy: 'network-only',
    })
  } catch (error) {
    if (isForbidden(error)) return query.refetch()
    throw error
  }
}
