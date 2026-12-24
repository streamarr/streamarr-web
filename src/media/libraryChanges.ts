import type { ApolloClient, ErrorLike, TypedDocumentNode } from '@apollo/client'
import {
  AdminLibraryAddedDocument,
  LibraryAddedDocument,
  LibraryRemovedDocument,
  LibraryStatusChangedDocument,
  type LibraryFieldsFragment,
} from '../graphql/generated/graphql'
import { addToLibraryLists, removeFromLibraryViews } from '../graphql/libraryLists'

/** What a view adds to applying Library changes: its own reaction to each one. */
export interface LibraryChangeListener {
  /** Runs before the cache applies a change that concerns the Library. */
  onChange?: (libraryId: string) => void
  /** Runs when the server refuses or ends one of the changes. */
  onStop?: (error: ErrorLike) => void
}

/**
 * Applies every Library's additions and removals to the cache until the returned function runs.
 * An added Library carries only what every Profile reads, never its administration. A refusal or
 * a normal end stops the changes, and the views keep what they last read.
 */
export function subscribeToLibraryChanges(
  client: ApolloClient,
  listener: LibraryChangeListener = {},
): () => void {
  const changes = libraryChangeAppliers(client, listener)
  const stops = [
    subscribeToLibraryChange(client, LibraryAddedDocument, {
      apply: (data) => changes.applyLibrary(data.libraryAdded),
      onStop: listener.onStop,
    }),
    subscribeToLibraryRemovals(client, changes, listener),
  ]
  return () => stops.forEach((stop) => stop())
}

/**
 * `subscribeToLibraryChanges` plus status changes, for a session that may administer the server
 * (`canManageServer`). Each change carries the Library's administration, so an added Library holds
 * every field the administration inventory reads.
 */
export function subscribeToAdministeredLibraryChanges(
  client: ApolloClient,
  listener: LibraryChangeListener = {},
): () => void {
  const changes = libraryChangeAppliers(client, listener)
  const stops = [
    subscribeToLibraryChange(client, LibraryStatusChangedDocument, {
      apply: (data) => changes.applyLibrary(data.libraryStatusChanged),
      onStop: listener.onStop,
    }),
    subscribeToLibraryChange(client, AdminLibraryAddedDocument, {
      apply: (data) => changes.applyLibrary(data.libraryAdded),
      onStop: listener.onStop,
    }),
    subscribeToLibraryRemovals(client, changes, listener),
  ]
  return () => stops.forEach((stop) => stop())
}

type LibraryChangeAppliers = ReturnType<typeof libraryChangeAppliers>

function libraryChangeAppliers(client: ApolloClient, { onChange }: LibraryChangeListener) {
  const { cache } = client
  return {
    applyLibrary(library: LibraryFieldsFragment | null) {
      if (!library) return
      onChange?.(library.id)
      addToLibraryLists(cache, library)
    },
    applyRemoval(removal: { libraryId: string } | null) {
      if (!removal) return
      onChange?.(removal.libraryId)
      removeFromLibraryViews(cache, removal.libraryId)
    },
  }
}

function subscribeToLibraryRemovals(
  client: ApolloClient,
  changes: LibraryChangeAppliers,
  { onStop }: LibraryChangeListener,
): () => void {
  return subscribeToLibraryChange(client, LibraryRemovedDocument, {
    apply: (data) => changes.applyRemoval(data.libraryRemoved),
    onStop,
  })
}

/**
 * Applies each change one Library subscription delivers until the returned function runs. A change
 * whose field failed applies the data it carries and keeps the operation running, and the active
 * queries read again; a result without data ends the operation and reaches `onStop`.
 */
function subscribeToLibraryChange<TData>(
  client: ApolloClient,
  query: TypedDocumentNode<TData, Record<string, never>>,
  { apply, onStop }: { apply: (data: TData) => void; onStop?: (error: ErrorLike) => void },
): () => void {
  let stopped = false
  const subscription = client
    .subscribe({ query, errorPolicy: 'all' })
    .subscribe(({ data, error }) => {
      if (stopped) return
      if (data) {
        apply(data)
        return
      }
      if (error) onStop?.(error)
    })
  // A remount that subscribes in this task joins the same operation instead of starting another.
  // No later than that: on a full connection the operation that replaces this one needs its place.
  return () => {
    stopped = true
    queueMicrotask(() => subscription.unsubscribe())
  }
}
