import { useQuery } from '@apollo/client/react'
import { useCallback } from 'react'
import {
  NotificationsChangedDocument,
  UnreadNotificationCountDocument,
} from '../graphql/generated/graphql'
import { useLiveList } from '../graphql/liveList'
import { useLiveChanges } from '../graphql/useLiveChanges'

/**
 * How many of the Account's Notifications are unread, as the server counts them; zero until a
 * change or a read gives the count, since a hint shows no failure of its own. `receive` takes a
 * count that the server answered outside a change, such as a mark's.
 */
export function useUnreadNotificationCount({ skip }: { skip: boolean }): {
  count: number
  receive: (count: number) => void
} {
  const live = useLiveList({
    query: UnreadNotificationCountDocument,
    variables: {},
    // Each change carries the whole count, so it replaces every count before it.
    keyOf: () => 'unreadNotificationCount',
    apply: (data, count: number) => ({ ...data, unreadNotificationCount: count }),
    wholeAnswerFrom: (count) => ({ unreadNotificationCount: count }),
  })
  const receive = useCallback(
    (count: number) => {
      if (skip) return
      live.receive(count)
    },
    [skip, live],
  )
  useLiveChanges(
    NotificationsChangedDocument,
    ({ data }) => {
      const count = data?.notificationsChanged?.unreadNotificationCount
      if (typeof count === 'number') receive(count)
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
  return { count: data?.unreadNotificationCount ?? 0, receive }
}
