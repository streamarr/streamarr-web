import { NotificationsChangedDocument } from '../graphql/generated/graphql'
import { responsePathHasError } from '../graphql/responseErrors'
import { useLiveChanges } from '../graphql/useLiveChanges'
import type { PlacedNotification, Placement } from './notificationList'

/**
 * Hands `onPlaced` each Notification that a change placed in the list or took out. Call it before
 * the list's query, as `useLiveChanges` asks. A place that came unread or with an error changes
 * nothing: the transport reports the change missed.
 */
export function useNotificationChanges(onPlaced: (placed: PlacedNotification[]) => void) {
  useLiveChanges(NotificationsChangedDocument, ({ data, error }) => {
    const placed = (data?.notificationsChanged?.notifications ?? []).flatMap((placement, index) =>
      responsePathHasError(error, ['notificationsChanged', 'notifications', index])
        ? []
        : placedNotification(placement),
    )
    if (placed.length > 0) onPlaced(placed)
  })
}

function placedNotification(placement: Placement | null): PlacedNotification[] {
  if (placement?.__typename !== 'NotificationEdge') return placement ? [placement] : []
  const { node } = placement
  return node ? [{ ...placement, node }] : []
}
