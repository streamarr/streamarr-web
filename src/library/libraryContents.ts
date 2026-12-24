import type {
  ApolloCache,
  ApolloClient,
  OperationVariables,
  Reference,
  StoreObject,
  TypedDocumentNode,
} from '@apollo/client'
import {
  LibraryItemAddedDocument,
  LibraryItemCountChangedDocument,
  LibraryItemRemovedDocument,
  LibraryItemUpdatedDocument,
  LibraryPageDocument,
  type LibraryItemChangeFieldsFragment,
  type MediaType,
  type LibraryPageQuery,
  type LibraryPageQueryVariables,
} from '../graphql/generated/graphql'
import { listenForChanges } from '../graphql/listenForChanges'
import { createChangeQueue } from '../media/changeQueue'
import {
  expandBounds,
  placeInWindow,
  withoutEntity,
  type WindowBounds,
} from '../media/loadedWindow'
import { isTitlePage } from '../media/useProfileScope'
import { retainLibraryItemsConnection } from '../media/watchedState'
import { modifyLoadedItems, writeTitle, type StoredItems } from './storedItems'

type Items = NonNullable<LibraryPageQuery['library']['items']>
type View = {
  variables: LibraryPageQueryVariables & { libraryId: string }
  onItemsChanged: (previous: Items, next: Items) => void
}

/** Owns one library view through its detail routes. Query recovery uses the retained observer. */
export function createLibraryContents({ client }: { client: ApolloClient }) {
  let active: {
    key: string
    // The latest view selected under this key, which a retry subscribes to again.
    view: View
    stop: () => void
    follow: (variables: View['variables']) => void
    refusal: unknown
  } | null = null
  const removed = new Set<string>()
  const listeners = new Set<() => void>()

  function release(evict = false) {
    const previous = active
    active = null
    previous?.stop()
    if (evict && previous) {
      const { libraryId, ...args } = previous.view.variables
      client.cache.evict({
        id: client.cache.identify({ __typename: 'Library', id: libraryId }),
        fieldName: 'items',
        args,
        // Apollo detaches the closing screen's observer on a later tick.
        broadcast: false,
      })
    }
  }

  function select(view: View) {
    const { libraryId, sort, filter } = view.variables
    const key = JSON.stringify({ libraryId, sort, filter })
    if (active?.key === key) {
      active.view = view
      active.follow(view.variables)
      return
    }
    if (removed.has(view.variables.libraryId)) return
    release(true)
    const scope: NonNullable<typeof active> = {
      key,
      view,
      stop: () => {},
      follow: () => {},
      refusal: undefined,
    }
    active = scope
    const subscription = subscribeToLibraryContents({
      client,
      view,
      onRefused: (error) => {
        if (active !== scope) return
        scope.refusal = error
        scope.stop()
        for (const listener of listeners) listener()
      },
      onRemoved: () => {
        if (active !== scope) return
        removed.add(libraryId)
        release()
        for (const listener of listeners) listener()
      },
    })
    scope.stop = subscription.stop
    scope.follow = subscription.follow
    if (active !== scope || scope.refusal !== undefined) scope.stop()
  }

  return {
    select,
    leaveUnlessWithin(pathname: string) {
      if (!active) return
      if (pathname === `/library/${active.view.variables.libraryId}` || isTitlePage(pathname))
        return
      release(true)
    },
    isRemoved: (libraryId: string) => removed.has(libraryId),
    refusalFor: (libraryId: string) =>
      active?.view.variables.libraryId === libraryId ? active.refusal : undefined,
    async retry(libraryId: string, read: () => Promise<unknown>) {
      const scope = active
      if (scope?.view.variables.libraryId !== libraryId || scope.refusal === undefined) return
      await read()
      if (active !== scope) return
      release()
      select(scope.view)
      for (const listener of listeners) listener()
    },
    subscribe(this: void, listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    dispose: release,
  }
}

function subscribeToLibraryContents({
  client,
  view,
  onRemoved,
  onRefused,
}: {
  client: ApolloClient
  view: View
  onRemoved: () => void
  onRefused: (error: unknown) => void
}) {
  const { variables, onItemsChanged } = view
  const { libraryId, sort, filter } = variables
  let stopped = false
  const subscriptions: (() => void)[] = []
  const bounds: WindowBounds = { first: null, last: null }
  const releaseConnection = retainLibraryItemsConnection(client.cache, {
    libraryId,
    args: { sort: sort ?? {}, filter: filter ?? {} },
  })

  let loadedTitles = 0
  const queue = createChangeQueue({ apply: applyChanges, loadedTitles: () => loadedTitles })

  function stop() {
    if (stopped) return
    stopped = true
    queue.stop()
    for (const unsubscribe of subscriptions) unsubscribe()
    releaseConnection()
  }

  function listen<TData extends { change: unknown }, TVariables extends OperationVariables>(
    query: TypedDocumentNode<TData, TVariables>,
    args: TVariables,
    apply: (data: TData) => void,
  ) {
    if (stopped) return
    subscriptions.push(
      listenForChanges(client, {
        query,
        variables: args,
        apply,
        onRefused,
        onCompleted: onRemoved,
      }),
    )
  }

  function applyChanges(changes: readonly LiveChange[]) {
    client.cache.batch({
      update(cache) {
        for (const change of changes) normalizeItem(cache, change)
        placeEdges(cache, changes)
        for (const id of finallyRemoved(changes)) cache.evict({ id })
      },
    })
  }

  function placeEdges(cache: ApolloCache, changes: readonly LiveChange[]) {
    const previous = cache.readQuery({ query: LibraryPageDocument, variables })
    if (!previous?.library.items) return
    expandBounds(bounds, previous.library.items)
    modifyLoadedItems(cache, variables, (stored, toReference) =>
      changes.reduce((items, change) => placeEdge(items, change, bounds, toReference), stored),
    )
    const next = cache.readQuery({ query: LibraryPageDocument, variables })
    if (!next?.library.items) return
    loadedTitles = next.library.items.edges?.length ?? 0
    onItemsChanged(previous.library.items, next.library.items)
  }

  function entityOf(itemId: string, kind: MediaType) {
    return client.cache.identify({ __typename: kind === 'MOVIE' ? 'Movie' : 'Series', id: itemId })
  }

  function applyChange(change: LibraryItemChangeFieldsFragment | null | undefined) {
    if (change?.libraryId !== libraryId) return
    const entity = entityOf(change.itemId, change.kind)
    if (entity) queue.enqueue({ at: 'changed', entity, change })
  }

  // Retained through detail routes, so a read of the active queries after missed changes reads
  // this window again too. It follows the screen's variables, so both read from the same title.
  const windowQuery = client.watchQuery({ query: LibraryPageDocument, variables })
  const windowSubscription = windowQuery.subscribe({
    next: (result) => {
      if (!stopped && result.dataState === 'complete' && result.data.library.items)
        expandBounds(bounds, result.data.library.items)
    },
    error: () => {},
  })
  subscriptions.push(() => windowSubscription.unsubscribe())
  listen(LibraryItemAddedDocument, { libraryId, sort, filter }, ({ change }) => applyChange(change))
  listen(LibraryItemUpdatedDocument, { libraryId, sort, filter }, ({ change }) =>
    applyChange(change),
  )
  listen(LibraryItemRemovedDocument, { libraryId }, ({ change }) => {
    if (change?.libraryId !== libraryId) return
    if (change.kind !== 'MOVIE' && change.kind !== 'SERIES') return
    const entity = entityOf(change.itemId, change.kind)
    if (entity) queue.enqueue({ at: 'removed', entity })
  })
  listen(LibraryItemCountChangedDocument, { libraryId }, (data) => {
    if (data.change?.id !== libraryId) return
    client.cache.writeQuery({
      query: LibraryItemCountChangedDocument,
      id: 'ROOT_SUBSCRIPTION',
      variables: { libraryId },
      data,
    })
  })
  return {
    stop,
    follow: (next: View['variables']) => {
      if (!stopped) void windowQuery.setVariables(next)
    },
  }
}

type LiveChange =
  | { at: 'changed'; entity: string; change: LibraryItemChangeFieldsFragment }
  | { at: 'removed'; entity: string }

function normalizeItem(cache: ApolloCache, change: LiveChange) {
  if (change.at !== 'changed') return
  const item = currentItem(change.change)
  if (item?.__typename !== 'Movie' && item?.__typename !== 'Series') return
  writeTitle(cache, item)
}

function currentItem({ item, placement }: LibraryItemChangeFieldsFragment) {
  return item ?? (placement?.__typename === 'MediaEdge' ? placement.node : null)
}

// An item can leave this view and still exist, so only a removal event evicts the item itself. A
// change that the server read after the deletion holds no item, so it leaves the item deleted.
function finallyRemoved(changes: readonly LiveChange[]) {
  const removed = new Set<string>()
  for (const change of changes) {
    if (change.at === 'removed') removed.add(change.entity)
    else if (currentItem(change.change)) removed.delete(change.entity)
  }
  return removed
}

function placeEdge(
  items: StoredItems,
  change: LiveChange,
  bounds: WindowBounds,
  toReference: (item: StoreObject) => Reference | undefined,
): StoredItems {
  if (change.at === 'removed') return withoutEntity(items, change.entity)
  const { placement } = change.change
  if (placement?.__typename === 'RemovedFromList') return withoutEntity(items, change.entity)
  if (placement?.__typename !== 'MediaEdge') return items
  const { cursor, orderKey, node } = placement
  if (node?.__typename !== 'Movie' && node?.__typename !== 'Series') return items
  const reference = toReference(node)
  if (!reference) return items
  return placeInWindow(
    items,
    { __typename: 'MediaEdge', cursor, orderKey, node: reference },
    bounds,
  )
}
