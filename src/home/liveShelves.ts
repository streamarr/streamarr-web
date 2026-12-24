import type {
  ApolloCache,
  ApolloClient,
  InMemoryCache,
  Reference,
  StoreObject,
} from '@apollo/client'
import { isForbidden } from '../graphql/errorRouting'
import {
  LibraryItemRemovedDocument,
  RecentlyAddedMediaChangedDocument,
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
  type WindowBounds,
} from '../media/loadedWindow'
import { isTitlePage } from '../media/useProfileScope'
import { isAnyPartStored, showMedia, writeTitle, type StoredShelf } from './storedShelf'

type Placement = NonNullable<
  NonNullable<RecentlyAddedMediaChangedSubscription['change']>['placement']
>
type Deletion = NonNullable<LibraryItemRemovedSubscription['change']>
type ShelfEdge = Extract<Placement, { __typename: 'RecentlyAddedEdge' }>
type Title = NonNullable<ShelfEdge['node']>
type ShelfChange =
  | { at: 'placed'; id: string; edge: ShelfEdge & { node: Title } }
  | { at: 'removed'; id: string }
  | { at: 'deleted'; id: string; kind: Deletion['kind'] }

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
  const shelves = new Map<string, KeptShelf>()
  // Whether the shelves hold every change since their last read. One that a shelf may have missed
  // leaves them behind until a read that began after it.
  let state: 'behind' | 'reading' | 'current' = 'behind'
  let home: RefusalListener | null = null
  // The refusals that arrived while a title was open, for Home to explain on return.
  const unexplained = new Map<string, unknown>()
  let keptOpen = true

  function release() {
    state = 'behind'
    for (const shelf of shelves.values()) shelf.stop()
    shelves.clear()
  }

  function start(libraryId: string) {
    state = 'behind'
    const shelf = keepShelfCurrent(client, libraryId, (error) => {
      shelf.stop()
      shelves.delete(libraryId)
      state = 'behind'
      if (!isForbidden(error)) return
      hideShelf(client.cache, libraryId)
      if (home) home(libraryId, error)
      else unexplained.set(libraryId, error)
    })
    shelves.set(libraryId, shelf)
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
      for (const [libraryId, shelf] of shelves) {
        if (libraryIds.includes(libraryId)) continue
        shelf.stop()
        shelves.delete(libraryId)
      }
      const added = libraryIds.filter((id) => !shelves.has(id) && !tried.includes(id))
      added.forEach(start)
      return added.length > 0
    },
    /** Notes the changes that a shelf takes while a read of it waits for its later pages. */
    noteChanges: (libraryId: string) => shelves.get(libraryId)?.noteChanges(),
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

export interface NotedChanges {
  /** Applies them to the shelf that the read stored, whose first pages are older than they are. */
  applyAgain: () => void
  forget: () => void
}

interface KeptShelf {
  noteChanges: () => NotedChanges
  stop: () => void
}

function keepShelfCurrent(
  client: ApolloClient,
  libraryId: string,
  onEnded: (error?: unknown) => void,
): KeptShelf {
  const cache = client.cache as InMemoryCache
  const bounds: WindowBounds = { first: null, last: null }
  let loadedTitles = 0
  const notes = new Set<ShelfChange[]>()
  const held: string[] = []
  const queue = createChangeQueue<ShelfChange>({
    apply(changes) {
      for (const noted of notes) noted.push(...changes)
      applyChanges(changes, storeTitle)
    },
    loadedTitles: () => loadedTitles,
  })

  // Storing each older title of a large scan would fill the cache with ones nothing shows. During a
  // read, a later page can still make room for one, so gc must leave it until the read ends.
  function storeTitle(batch: ApolloCache, title: Title, isShown: boolean) {
    const isReading = notes.size > 0
    if (!isShown && !isReading && !isAnyPartStored(batch, title.item!)) return
    const stored = writeTitle(batch, title)
    if (stored && isReading) hold(stored.__ref)
  }

  function hold(id: string) {
    cache.retain(id)
    held.push(id)
  }

  function letGoOfTitles() {
    for (const id of held.splice(0)) cache.release(id)
  }

  function applyChanges(
    changes: readonly ShelfChange[],
    store: (batch: ApolloCache, title: Title, isShown: boolean) => void,
  ) {
    cache.batch({
      update(batch) {
        const shown = placeChanges(batch, changes)
        for (const change of changes) {
          if (change.at === 'deleted') forgetTitle(batch, change)
          if (change.at === 'placed') store(batch, change.edge.node, shown.has(change.id))
        }
      },
    })
  }

  /**
   * Returns the changed titles that the shelf then holds. A shelf that is not loaded has no order
   * to place a change in. Its next read brings the change.
   */
  function placeChanges(batch: ApolloCache, changes: readonly ShelfChange[]): Set<string> {
    const shown = new Set<string>()
    batch.modify<{ recentlyAdded: StoredShelf | null }>({
      id: batch.identify({ __typename: 'Library', id: libraryId }),
      fields: {
        recentlyAdded(stored, { isReference, toReference }) {
          if (!stored || isReference(stored) || !stored.edges) return stored
          expandBounds(bounds, stored)
          const shelf = changes.reduce(
            (current, change) => placeChange(current, change, bounds, toReference),
            stored,
          )
          loadedTitles = shelf.edges.length
          const held = new Set(shelf.edges.map((edge) => edge.node?.__ref))
          for (const media of changes.map(mediaOf))
            if (held.has(toReference(media)?.__ref)) shown.add(media.id)
          return shelf
        },
      },
    })
    return shown
  }

  const listener = { variables: { libraryId }, onRefused: onEnded, onCompleted: onEnded }
  const stops = [
    listenForChanges(client, {
      ...listener,
      query: RecentlyAddedMediaChangedDocument,
      apply: ({ change }) => {
        if (change?.libraryId !== libraryId || !change.placement) return
        const shelfChange = shelfChangeOf(change.placement)
        if (shelfChange) queue.enqueue(shelfChange)
      },
    }),
    listenForChanges(client, {
      ...listener,
      query: LibraryItemRemovedDocument,
      apply: ({ change }) => {
        if (change?.libraryId !== libraryId) return
        queue.enqueue({ at: 'deleted', id: change.itemId, kind: change.kind })
      },
    }),
  ]
  return {
    noteChanges() {
      const noted: ShelfChange[] = []
      notes.add(noted)
      return {
        // Each title was stored as its change came. What the cache holds of it since, such as the
        // viewer's progress, can be newer.
        applyAgain: () => applyChanges(noted, showMedia),
        forget() {
          notes.delete(noted)
          if (notes.size === 0) letGoOfTitles()
        },
      }
    },
    stop() {
      queue.stop()
      for (const stop of stops) stop()
    },
  }
}

/** An edge that lacks a part, though no error says so, changes nothing. */
function shelfChangeOf(placement: Placement): ShelfChange | null {
  if (placement.__typename === 'RemovedFromList') return { at: 'removed', id: placement.nodeId }
  if (placement.__typename !== 'RecentlyAddedEdge' || !placement.node?.item) return null
  const { node } = placement
  return { at: 'placed', id: node.id, edge: { ...placement, node } }
}

const mediaOf = ({ id }: ShelfChange) => ({ __typename: 'RecentlyAddedMedia' as const, id })

function hideShelf(cache: ApolloCache, libraryId: string) {
  cache.modify<{ recentlyAdded: StoredShelf | null }>({
    id: cache.identify({ __typename: 'Library', id: libraryId }),
    fields: { recentlyAdded: () => null },
  })
}

function placeChange(
  shelf: StoredShelf,
  change: ShelfChange,
  bounds: WindowBounds,
  toReference: (item: StoreObject) => Reference | undefined,
): StoredShelf {
  const node = toReference(mediaOf(change))
  if (!node) return shelf
  if (change.at !== 'placed') return withoutEntity(shelf, node.__ref)
  const { cursor, orderKey } = change.edge
  return placeInWindow(shelf, { __typename: 'RecentlyAddedEdge', cursor, orderKey, node }, bounds)
}

// The media and its movie or series share one id, so one receipt removes both.
function forgetTitle(cache: ApolloCache, { id, kind }: { id: string; kind: Deletion['kind'] }) {
  for (const __typename of ['RecentlyAddedMedia', kind === 'MOVIE' ? 'Movie' : 'Series'])
    cache.evict({ id: cache.identify({ __typename, id }) })
}
