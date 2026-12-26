import { useQuery } from '@apollo/client/react'
import {
  NotificationsChangedDocument,
  UnreadNotificationCountDocument,
} from '../graphql/generated/graphql'
import { useLiveList } from '../graphql/liveList'
import { useLiveChanges } from '../graphql/useLiveChanges'

/**
 * How many of the Account's Notifications are unread, as the server counts them. Each change
 * carries the whole count, so a change gives the count even before a read has. Zero until then: the
 * count is a hint, and it never shows a failure of its own.
 */
export function useUnreadNotificationCount({ skip }: { skip: boolean }): number {
  const live = useLiveList({
    query: UnreadNotificationCountDocument,
    variables: {},
    // Each change carries the whole count, so it replaces every count before it.
    keyOf: () => 'unreadNotificationCount',
    apply: (data, count: number) => ({ ...data, unreadNotificationCount: count }),
    wholeAnswerFrom: (count) => ({ unreadNotificationCount: count }),
  })
  useLiveChanges(
    NotificationsChangedDocument,
    ({ data }) => {
      const count = data?.notificationsChanged?.unreadNotificationCount
      if (typeof count === 'number') live.receive(count)
    },
    { skip },
  )
  const { data } = useQuery(UnreadNotificationCountDocument, {
    skip,
    context: live.context,
    // Under cache-first, the menu leaves out a count that a change writes while a read is on its
    // way. When that read then fails, the menu still leaves the count out.
    fetchPolicy: 'cache-and-network',
  })
  return data?.unreadNotificationCount ?? 0
}
