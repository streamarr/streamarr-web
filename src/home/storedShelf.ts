import type { ApolloCache, Reference } from '@apollo/client'
import {
  RecentlyAddedMediaFieldsFragmentDoc,
  RecentlyAddedShelfFragmentDoc,
  type RecentlyAddedMediaFieldsFragment,
  type RecentlyAddedPageFieldsFragment,
} from '../graphql/generated/graphql'
import type { LoadedWindow } from '../media/loadedWindow'
import { writeEntity } from '../media/writeEntity'

/** A shelf as the cache stores it. It refers to its titles, so storing it changes none of them. */
export type StoredShelf = LoadedWindow & {
  edges: (NonNullable<LoadedWindow['edges'][number]> & { __typename: 'RecentlyAddedEdge' })[]
}

export function writeTitle(cache: ApolloCache, data: RecentlyAddedMediaFieldsFragment) {
  return writeEntity(cache, {
    fragment: RecentlyAddedMediaFieldsFragmentDoc,
    fragmentName: 'RecentlyAddedMediaFields',
    data,
  })
}

/**
 * Stores the titles of a page and refers to them. In a page that failed in part, a title that is
 * lost keeps the one last shown at its cursor. Returns null when that leaves no title.
 */
export function storePage(
  cache: ApolloCache,
  page: RecentlyAddedPageFieldsFragment,
  { failed, shown }: { failed: boolean; shown?: RecentlyAddedPageFieldsFragment | null },
): StoredShelf | null {
  const known = new Map(shown?.edges?.map((edge) => [edge?.cursor, edge?.node]))
  const titleAt = (cursor: string, node?: RecentlyAddedMediaFieldsFragment | null) => {
    if (node && (node.target || !failed)) return writeTitle(cache, node) ?? null
    const last = failed && known.get(cursor)
    return last ? referenceTo(cache, last) : null
  }
  const edges = (page.edges ?? [])
    .filter((edge) => edge !== null)
    .map(({ cursor, orderKey, node }) => ({
      __typename: 'RecentlyAddedEdge' as const,
      cursor,
      orderKey,
      node: titleAt(cursor, node),
    }))
  return failed && !edges.some(({ node }) => node) ? null : { ...page, edges }
}

export function writeShelf(cache: ApolloCache, libraryId: string, shelf: StoredShelf | null) {
  const library = { __typename: 'Library' as const, id: libraryId }
  // Only a write can add the field to a new Library, and only a change can place references in it.
  writeEntity(cache, {
    fragment: RecentlyAddedShelfFragmentDoc,
    fragmentName: 'RecentlyAddedShelf',
    data: { ...library, recentlyAdded: shelf && { ...shelf, edges: [] } },
  })
  if (!shelf) return
  cache.modify<{ recentlyAdded: StoredShelf | null }>({
    id: cache.identify(library),
    fields: { recentlyAdded: () => shelf },
  })
}

function referenceTo(cache: ApolloCache, { id }: { id: string }): Reference {
  return { __ref: cache.identify({ __typename: 'RecentlyAddedMedia', id })! }
}
