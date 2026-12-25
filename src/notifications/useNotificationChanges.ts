import { NotificationsChangedDocument } from '../graphql/generated/graphql'
import { responsePathHasError } from '../graphql/responseErrors'
import { useLiveChanges } from '../graphql/useLiveChanges'
import type { PlacedNotification, Placement } from './notificationList'

/**
 * Hands `onPlaced` each Notification that a change placed in the list or took out. Call it before
 * the list's query, as `useLiveChanges` asks. A place that came unread or with an error changes
 * nothing: the transport reports the change missed.
 */
export function useNotificationChanges(
  onPlaced: (placed: PlacedNotification[]) => void,
  options?: { skip?: boolean; followed?: boolean },
) {
  useLiveChanges(
    NotificationsChangedDocument,
    ({ data, error }) => {
      const placed = (data?.notificationsChanged?.notifications ?? []).flatMap(
        (placement, index) =>
          responsePathHasError(error, ['notificationsChanged', 'notifications', index])
            ? []
            : placedNotification(placement),
      )
      if (placed.length > 0) onPlaced(placed)
    },
    options,
  )
}

// A later server may place a Notification in a way that this client doesn't know.
function placedNotification(placement: Placement | null): PlacedNotification[] {
  if (placement?.__typename === 'RemovedFromList') return [placement]
  if (placement?.__typename !== 'NotificationEdge') return []
  const { node } = placement
  return node ? [{ ...placement, node }] : []
}
