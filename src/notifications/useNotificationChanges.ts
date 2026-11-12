import type { ErrorLike } from '@apollo/client'
import {
  NotificationsChangedDocument,
  type NotificationsChangedSubscription,
} from '../graphql/generated/graphql'
import { responsePathHasError } from '../graphql/responseErrors'
import { useLiveChanges } from '../graphql/useLiveChanges'
import type { NotificationEntry } from './notificationList'

type Entry = NonNullable<
  NonNullable<NotificationsChangedSubscription['notificationsChanged']>['notifications'][number]
>

/**
 * Hands `onEntries` the Notifications that each committed change touched, each with its edge, or
 * none when it was dismissed. Call it before the list's query, as `useLiveChanges` asks. An entry
 * with an error is no dismissal: the transport reports the change missed.
 */
export function useNotificationChanges(onEntries: (entries: NotificationEntry[]) => void) {
  useLiveChanges(NotificationsChangedDocument, ({ data, error }) => {
    const change = data?.notificationsChanged
    if (!change) return
    const entries = change.notifications.flatMap((entry, index) =>
      entry ? applicable(entry, index, error) : [],
    )
    if (entries.length > 0) onEntries(entries)
  })
}

function applicable(
  entry: Entry,
  index: number,
  error: ErrorLike | undefined,
): NotificationEntry[] {
  if (responsePathHasError(error, ['notificationsChanged', 'notifications', index])) return []
  const { notificationId, edge } = entry
  if (edge === null) return [{ notificationId, edge: null }]
  if (edge.node === null) return []
  return [{ notificationId, edge: { ...edge, node: edge.node } }]
}
