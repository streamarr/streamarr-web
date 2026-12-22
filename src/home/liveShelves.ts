import type { ApolloCache, ApolloClient, Reference, StoreObject } from '@apollo/client'
import {
  LibraryItemRemovedDocument,
  RecentlyAddedMediaChangedDocument,
  RecentlyAddedMediaFieldsFragmentDoc,
  type LibraryItemRemovedSubscription,
  type RecentlyAddedMediaChangedSubscription,
} from '../graphql/generated/graphql'
import { listenForChanges } from '../graphql/listenForChanges'
import { createChangeQueue } from '../media/changeQueue'
import {
  expandBounds,
  placeInWindow,
  withoutEntity,
  type LoadedWindow,
  type WindowBounds,
} from '../media/loadedWindow'
import { isTitlePage } from '../media/useProfileScope'
import { writeEntity } from '../media/writeEntity'

type MediaChange = NonNullable<RecentlyAddedMediaChangedSubscription['change']>
type Deletion = NonNullable<LibraryItemRemovedSubscription['change']>
type ShelfChange = { at: 'changed'; change: MediaChange } | { at: 'deleted'; change: Deletion }
type StoredShelf = LoadedWindow & {
  edges: (NonNullable<LoadedWindow['edges'][number]> & { __typename: 'RecentlyAddedEdge' })[]
}

export type LiveShelves = ReturnType<typeof createLiveShelves>

/**
 * Keeps the Recently added shelves in the cache current from Home through the titles opened from
 * it. Another page lets them go, and Home reads again on the next visit.
 */
export function createLiveShelves({ client }: { client: ApolloClient }) {
  const shelves = new Map<string, () => void>()
  let live = false

  function release() {
    live = false
    for (const stop of shelves.values()) stop()
    shelves.clear()
  }

  return {
    /** Starts a visit to Home. False when the shelves missed the changes since the last one. */
    resume() {
      const keptUp = live
      live = true
      return keptUp
    },
    /** Subscribes to each of these Libraries once, and lets go of every other one. */
    follow(libraryIds: readonly string[]) {
      for (const [libraryId, stop] of shelves) {
        if (libraryIds.includes(libraryId)) continue
        stop()
        shelves.delete(libraryId)
      }
      for (const libraryId of libraryIds) {
        if (!shelves.has(libraryId)) shelves.set(libraryId, keepShelfCurrent(client, libraryId))
      }
    },
    leaveUnlessWithin(pathname: string) {
      if (pathname !== '/' && !isTitlePage(pathname)) release()
    },
    dispose: release,
  }
}

function keepShelfCurrent(client: ApolloClient, libraryId: string): () => void {
  const { cache } = client
  const bounds: WindowBounds = { first: null, last: null }
  let loadedTitles = 0
  const queue = createChangeQueue<ShelfChange>({
    apply(changes) {
      cache.batch({
        update(batch) {
          const loaded = placeChanges(batch, changes)
          for (const change of changes) {
            if (change.at === 'deleted') forgetTitle(batch, change.change)
            else if (loaded) writeMedia(batch, change.change)
          }
        },
      })
    },
    loadedTitles: () => loadedTitles,
  })

  // A shelf that is not loaded has no order to place a change in. Its next read brings the change.
  function placeChanges(batch: ApolloCache, changes: readonly ShelfChange[]): boolean {
    let loaded = false
    batch.modify<{ recentlyAdded: StoredShelf | null }>({
      id: batch.identify({ __typename: 'Library', id: libraryId }),
      fields: {
        recentlyAdded(stored, { isReference, toReference }) {
          if (!stored || isReference(stored) || !stored.edges) return stored
          loaded = true
          expandBounds(bounds, stored)
          const shelf = changes.reduce(
            (current, change) => placeChange(current, change, bounds, toReference),
            stored,
          )
          loadedTitles = shelf.edges.length
          return shelf
        },
      },
    })
    return loaded
  }

  const listener = { variables: { libraryId }, onRefused: () => {}, onCompleted: () => {} }
  const stops = [
    listenForChanges(client, {
      ...listener,
      query: RecentlyAddedMediaChangedDocument,
      apply: ({ change }) => {
        if (change?.libraryId === libraryId) queue.enqueue({ at: 'changed', change })
      },
    }),
    listenForChanges(client, {
      ...listener,
      query: LibraryItemRemovedDocument,
      apply: ({ change }) => {
        if (change?.libraryId === libraryId) queue.enqueue({ at: 'deleted', change })
      },
    }),
  ]
  return () => {
    queue.stop()
    for (const stop of stops) stop()
  }
}

function placeChange(
  shelf: StoredShelf,
  { at, change }: ShelfChange,
  bounds: WindowBounds,
  toReference: (item: StoreObject) => Reference | undefined,
): StoredShelf {
  const node = toReference({ __typename: 'RecentlyAddedMedia', id: change.itemId })
  if (!node) return shelf
  if (at === 'deleted' || (change.edge === null && change.media === null))
    return withoutEntity(shelf, node.__ref)
  // An edge without its node, or media without its edge, says nothing about membership.
  if (!change.edge?.node) return shelf
  const { cursor, orderKey } = change.edge
  return placeInWindow(shelf, { __typename: 'RecentlyAddedEdge', cursor, orderKey, node }, bounds)
}

function writeMedia(cache: ApolloCache, { edge }: MediaChange) {
  if (!edge?.node) return
  writeEntity(cache, {
    fragment: RecentlyAddedMediaFieldsFragmentDoc,
    fragmentName: 'RecentlyAddedMediaFields',
    data: edge.node,
  })
}

// The media and its movie or series share one id, so one receipt removes both.
function forgetTitle(cache: ApolloCache, { itemId, kind }: Deletion) {
  for (const __typename of ['RecentlyAddedMedia', kind === 'MOVIE' ? 'Movie' : 'Series'])
    cache.evict({ id: cache.identify({ __typename, id: itemId }) })
}
