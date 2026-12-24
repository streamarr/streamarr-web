import type { ApolloCache } from '@apollo/client'
import {
  ContinueWatchingDocument,
  type ContinueWatchingEdgeFieldsFragment,
  type WatchStateChangedSubscription,
} from '../graphql/generated/graphql'
import { definedEdges, placeOrderedEdge, withoutNode } from './edges'
import { evictWatchDependentConnections } from './watchedState'

type ContinueWatchingPlacement = NonNullable<
  NonNullable<
    NonNullable<WatchStateChangedSubscription['watchStateChanged']>['continueWatching']
  >[number]
>
type ShelfEdge = ContinueWatchingEdgeFieldsFragment & {
  node: NonNullable<ContinueWatchingEdgeFieldsFragment['node']>
}
interface LiveLists {
  continueWatching: number
}

/** How many Continue Watching entries Home reads. */
export const CONTINUE_WATCHING_LIMIT = 12
const liveListsByCache = new WeakMap<ApolloCache, LiveLists>()

function liveListsFor(cache: ApolloCache): LiveLists {
  let lists = liveListsByCache.get(cache)
  if (!lists) {
    lists = { continueWatching: 0 }
    liveListsByCache.set(cache, lists)
  }
  return lists
}

/** Keeps Home's Continue Watching current while the caller shows it. Returns the release. */
export function showContinueWatching(cache: ApolloCache): () => void {
  const lists = liveListsFor(cache)
  lists.continueWatching += 1
  return () => {
    lists.continueWatching -= 1
  }
}

/** Drops Home's cached Continue Watching unless a caller shows it, so Home reads it again. */
export function evictHiddenContinueWatching(cache: ApolloCache) {
  if (liveListsFor(cache).continueWatching > 0) return
  cache.evict({ fieldName: 'continueWatching' })
}

/** Updates Continue Watching; library content subscriptions own library membership. */
export function applyWatchStateToLists(
  cache: ApolloCache,
  placements: readonly ContinueWatchingPlacement[],
) {
  applyToContinueWatching(cache, liveListsFor(cache), placements)
  evictWatchDependentConnections(cache)
}

function applyToContinueWatching(
  cache: ApolloCache,
  lists: LiveLists,
  placements: readonly ContinueWatchingPlacement[],
) {
  if (placements.length === 0) return
  if (lists.continueWatching === 0) {
    cache.evict({ fieldName: 'continueWatching' })
    return
  }
  const variables = { continueWatchingFirst: CONTINUE_WATCHING_LIMIT }
  cache.updateQuery({ query: ContinueWatchingDocument, variables }, (data) => {
    if (!data?.continueWatching) return undefined
    let edges: ShelfEdge[] = []
    for (const edge of definedEdges(data.continueWatching.edges)) {
      edges = placeOrderedEdge(edges, edge)
    }
    for (const placement of placements) {
      if (placement.__typename === 'RemovedFromList') edges = withoutNode(edges, placement.nodeId)
      // An edge whose node failed to read leaves the shelf as it is.
      if (placement.__typename === 'ContinueWatchingEdge' && placement.node)
        edges = placeOrderedEdge(edges, { ...placement, node: placement.node })
    }
    return {
      ...data,
      continueWatching: {
        ...data.continueWatching,
        edges: edges.slice(0, CONTINUE_WATCHING_LIMIT),
      },
    }
  })
}
