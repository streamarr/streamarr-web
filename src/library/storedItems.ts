import type { ApolloCache, InMemoryCache, Reference, StoreObject } from '@apollo/client'
import {
  MediaSummaryFieldsFragmentDoc,
  type LibraryPageQuery,
  type MediaSummaryFieldsFragment,
  type MediaFilter,
  type MediaSort,
} from '../graphql/generated/graphql'
import { writeEntity } from '../media/writeEntity'

type Items = NonNullable<LibraryPageQuery['library']['items']>
// Stored edges are embedded objects whose nodes are references to normalized items.
type StoredEdge = {
  __typename: 'MediaEdge'
  cursor: string
  orderKey: string
  node: Reference | null
}
export type StoredItems = Omit<Items, 'edges'> & { edges: (StoredEdge | null)[] }

/** Rewrites the stored titles of one library view, leaving every other sort and filter alone. */
export function modifyLoadedItems(
  cache: ApolloCache,
  {
    libraryId,
    sort,
    filter,
  }: { libraryId: string; sort?: MediaSort | null; filter?: MediaFilter | null },
  update: (
    items: StoredItems,
    toReference: (item: StoreObject) => Reference | undefined,
  ) => StoredItems,
) {
  // cache.modify cannot target one argument variant of a field (apollo-client#7129).
  const itemsField = (cache as InMemoryCache).policies.getStoreFieldName({
    typename: 'Library',
    fieldName: 'items',
    args: { sort, filter },
  })
  cache.modify<{ items: StoredItems | null }>({
    id: cache.identify({ __typename: 'Library', id: libraryId }),
    fields: {
      items(stored, { storeFieldName, isReference, toReference }) {
        if (!stored || storeFieldName !== itemsField || isReference(stored)) return stored
        return update(stored, toReference)
      },
    },
  })
}

/** Normalizes a page's titles and returns its edges as stored, each pointing at its title. */
export function storeEdges(cache: ApolloCache, edges: Items['edges']): StoredItems['edges'] {
  return (edges ?? []).map((edge) => {
    if (!edge) return null
    const node = edge.node ? (writeTitle(cache, edge.node) ?? null) : null
    return { __typename: 'MediaEdge', cursor: edge.cursor, orderKey: edge.orderKey, node }
  })
}

export function writeTitle(cache: ApolloCache, title: MediaSummaryFieldsFragment) {
  return writeEntity(cache, {
    fragment: MediaSummaryFieldsFragmentDoc,
    fragmentName: 'MediaSummaryFields',
    data: title,
  })
}

/** Writes a page's library fields, which every page carries alongside its titles. */
export function refreshLibrary(
  cache: ApolloCache,
  library: Omit<LibraryPageQuery['library'], 'items'>,
) {
  cache.modify({
    id: cache.identify({ __typename: 'Library', id: library.id }),
    fields: {
      name: () => library.name,
      itemCount: () => library.itemCount,
      alphabetIndex: () => library.alphabetIndex,
    },
  })
}
