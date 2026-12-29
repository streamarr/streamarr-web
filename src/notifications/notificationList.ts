import type { FieldPolicy, Reference } from '@apollo/client'
import type {
  NotificationEdgeFieldsFragment,
  NotificationsChangedSubscription,
  NotificationsQuery,
} from '../graphql/generated/graphql'
import { definedEdges, placeOrderedEdge, withoutNode } from '../media/edges'

type NotificationList = NotificationsQuery['notifications']

/** A Notification as the Notifications page shows it. */
export type ShownNotification = NonNullable<NotificationEdgeFieldsFragment['node']>

/** Where a change places one Notification in the list, or that it left the list. */
export type Placement = NonNullable<
  NonNullable<
    NonNullable<NotificationsChangedSubscription['notificationsChanged']>['notifications']
  >[number]
>

/** What a change does to the list: a Notification that resolved at its place there, or a removal. */
export type PlacedNotification =
  | (Extract<Placement, { __typename: 'NotificationEdge' }> & {
      node: ShownNotification
    })
  | Extract<Placement, { __typename: 'RemovedFromList' }>

/** The key a placement applies by: a Notification's later place replaces its earlier one. */
export function placedNotificationId(placed: PlacedNotification): string {
  return placed.__typename === 'RemovedFromList' ? placed.nodeId : placed.node.id
}

/** The pages of the Account's list of Notifications that one visit loads, as changes reach them. */
export function createLoadedPages() {
  // The order key of the row at each end cursor that the visit has held. The next page starts after
  // that row's place, also once a change has moved the row up or taken it out.
  const endKeys = new Map<string, string>()

  function endOf(list: NotificationList) {
    const last = definedEdges(list.edges).at(-1)?.orderKey
    const { endCursor } = list.pageInfo
    if (!endCursor) return last
    const atEnd = list.edges.find((stored) => stored?.cursor === endCursor)
    if (atEnd) endKeys.set(endCursor, atEnd.orderKey)
    return endKeys.get(endCursor) ?? last
  }

  return {
    /**
     * The list once one Notification's change applies: its edge takes its place by order key, or it
     * leaves the list. While older pages are still to load, an edge that sorts below the loaded
     * ones is left out, and the older page that it belongs to brings it.
     */
    withChange(list: NotificationList, placed: PlacedNotification): NotificationList {
      const edges = definedEdges(list.edges)
      const end = endOf(list)
      const removed =
        placed.__typename === 'RemovedFromList' ||
        (list.pageInfo.hasNextPage && end !== undefined && placed.orderKey > end)
      if (removed) return { ...list, edges: withoutNode(edges, placedNotificationId(placed)) }
      return { ...list, edges: placeOrderedEdge(edges, placed) }
    },
  }
}

/**
 * The list once an older page joins it, without a Notification that the list already holds, since
 * one that moved can arrive twice. A page read after another cursor than the list's end belongs to
 * a list that was read again since, and joins nothing.
 */
export function withOlderPage(
  list: NotificationList,
  page: NotificationList,
  after: string,
): NotificationList {
  if (list.pageInfo.endCursor !== after) return list
  const held = new Set(list.edges.map((edge) => edge?.node?.id))
  const older = page.edges.filter((edge) => !edge?.node || !held.has(edge.node.id))
  return { ...list, edges: [...list.edges, ...older], pageInfo: page.pageInfo }
}

/** A list as the cache stores it, whatever its edges point to. */
interface StoredList<TEdge extends { orderKey: string }> {
  edges: readonly (TEdge | null)[]
  pageInfo: { hasNextPage: boolean; endCursor?: string | null }
}

/**
 * What the cache keeps when a list is written over the one it holds. A read of the newest page
 * keeps the older pages after it, so a list read again keeps what the reader has scrolled through,
 * unless more arrived than the page holds. Any other write holds the whole list, or starts it anew.
 */
export function keepOlderPages<TEdge extends { orderKey: string }>(
  existing: StoredList<TEdge> | undefined,
  incoming: StoredList<TEdge>,
  idOf: (edge: TEdge) => unknown,
): StoredList<TEdge> {
  const last = incoming.edges.findLast((edge) => edge !== null)
  if (!existing || !last || !incoming.pageInfo.hasNextPage) return incoming
  if (existing.pageInfo.endCursor === incoming.pageInfo.endCursor) return incoming
  // Rows that the list lacks may follow a last row that it doesn't hold.
  if (!existing.edges.some((edge) => edge?.orderKey === last.orderKey)) return incoming
  const held = new Set(incoming.edges.map((edge) => edge && idOf(edge)))
  const older = existing.edges.filter(
    (edge) => edge !== null && edge.orderKey > last.orderKey && !held.has(idOf(edge)),
  )
  if (older.length === 0) return incoming
  return { ...incoming, edges: [...incoming.edges, ...older], pageInfo: existing.pageInfo }
}

type StoredEdge = { orderKey: string; node: Reference | null }

/** The Account's one list of Notifications in the cache, however many pages it has loaded. */
export const notificationsField: FieldPolicy<StoredList<StoredEdge>> = {
  keyArgs: false,
  merge: (existing, incoming, { readField }) =>
    keepOlderPages(existing, incoming, (edge) => edge.node && readField('id', edge.node)),
}
