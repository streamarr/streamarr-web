import type { ApolloCache, ApolloClient, Reference, StoreObject } from '@apollo/client'
import { isForbidden } from '../graphql/errorRouting'
import {
  LibraryItemRemovedDocument,
  RecentlyAddedMediaChangedDocument,
  RecentlyAddedMediaFieldsFragmentDoc,
  type LibraryItemRemovedSubscription,
  type RecentlyAddedMediaChangedSubscription,
} from '../graphql/generated/graphql'
import { listenForChanges } from '../graphql/listenForChanges'
import type { SubscriptionTransport } from '../graphql/subscriptionTransport'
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
type RefusalListener = (libraryId: string, error: unknown) => void

/**
 * Keeps the Recently added shelves in the cache current from Home through the titles opened from
 * it. Another page lets them go, and Home reads again on the next visit.
 */
export function createLiveShelves({
  client,
  subscriptions,
}: {
  client: ApolloClient
  subscriptions: Pick<SubscriptionTransport, 'reportMissedChangesOnceSubscribed'>
}) {
  const shelves = new Map<string, () => void>()
  // Whether the shelves hold every change since their last read. One that a shelf may have missed
  // leaves them behind until a read that began after it.
  let state: 'behind' | 'reading' | 'current' = 'behind'
  let home: RefusalListener | null = null
  // The refusals that arrived while a title was open, for Home to explain on return.
  const unexplained = new Map<string, unknown>()
  let keptOpen = true

  function release() {
    state = 'behind'
    for (const stop of shelves.values()) stop()
    shelves.clear()
  }

  function start(libraryId: string) {
    state = 'behind'
    const stop = keepShelfCurrent(client, libraryId, (error) => {
      stop()
      shelves.delete(libraryId)
      state = 'behind'
      if (!isForbidden(error)) return
      hideShelf(client.cache, libraryId)
      if (home) home(libraryId, error)
      else unexplained.set(libraryId, error)
    })
    shelves.set(libraryId, stop)
  }

  return {
    /** Starts a visit to Home, which lasts until the returned function runs. */
    visit(onRefused: RefusalListener) {
      home = onRefused
      for (const [libraryId, error] of unexplained) onRefused(libraryId, error)
      unexplained.clear()
      return () => {
        home = null
        if (!keptOpen) release()
      }
    },
    /**
     * Subscribes to each of these Libraries once, and lets go of every other one. A refused one
     * that a read already tried waits for the next read, so a full connection causes no loop.
     * Returns whether a subscription began.
     */
    follow(libraryIds: readonly string[], tried: readonly string[] = []) {
      for (const [libraryId, stop] of shelves) {
        if (libraryIds.includes(libraryId)) continue
        stop()
        shelves.delete(libraryId)
      }
      const added = libraryIds.filter((id) => !shelves.has(id) && !tried.includes(id))
      added.forEach(start)
      return added.length > 0
    },
    readBegan() {
      state = 'reading'
    },
    readSucceeded() {
      if (state === 'reading') state = 'current'
    },
    isCurrent: () => state === 'current',
    /** The next visit reads again. While Home shows, it reads again by itself. */
    changesMissed() {
      state = 'behind'
    },
    readAgainOnceSubscribed: () => subscriptions.reportMissedChangesOnceSubscribed(),
    // A navigation that the viewer cancels leaves Home on the screen.
    leaveUnlessWithin(pathname: string) {
      keptOpen = pathname === '/' || isTitlePage(pathname)
      if (!keptOpen && !home) release()
    },
    dispose: release,
  }
}

function keepShelfCurrent(
  client: ApolloClient,
  libraryId: string,
  onEnded: (error?: unknown) => void,
): () => void {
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

  const listener = { variables: { libraryId }, onRefused: onEnded, onCompleted: onEnded }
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

function hideShelf(cache: ApolloCache, libraryId: string) {
  cache.modify<{ recentlyAdded: StoredShelf | null }>({
    id: cache.identify({ __typename: 'Library', id: libraryId }),
    fields: { recentlyAdded: () => null },
  })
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
  // A change that lacks a part, though no error says so, leaves the shelf as it is.
  if (!change.edge?.node?.target) return shelf
  const { cursor, orderKey } = change.edge
  return placeInWindow(shelf, { __typename: 'RecentlyAddedEdge', cursor, orderKey, node }, bounds)
}

function writeMedia(cache: ApolloCache, { edge }: MediaChange) {
  if (!edge?.node?.target) return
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
