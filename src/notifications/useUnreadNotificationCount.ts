import { useQuery } from '@apollo/client/react'
import { useCallback, useRef } from 'react'
import {
  NotificationsChangedDocument,
  UnreadNotificationCountDocument,
} from '../graphql/generated/graphql'
import { useLiveList } from '../graphql/liveList'
import { useLiveChanges } from '../graphql/useLiveChanges'

/**
 * The Account's count of unread Notifications; zero until a change or a read gives it. Call
 * `markSent` as a mark goes out: what it returns takes the mark's count, unless a change or a later
 * mark gave one since. A count from a read gives way even when it is newer (ADR 0042).
 */
export function useUnreadNotificationCount({ skip }: { skip: boolean }): {
  count: number
  markSent: () => (count: number) => void
} {
  const changes = useRef(0)
  // Each mark is numbered as it goes out; `taken` is the newest mark whose count was taken.
  const marks = useRef({ sent: 0, taken: 0 })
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
  const markSent = useCallback(() => {
    const changesBefore = changes.current
    marks.current.sent += 1
    const mark = marks.current.sent
    return (count: number) => {
      if (changes.current !== changesBefore || mark < marks.current.taken) return
      marks.current.taken = mark
      receive(count)
    }
  }, [receive])
  useLiveChanges(
    NotificationsChangedDocument,
    ({ data }) => {
      const count = data?.notificationsChanged?.unreadNotificationCount
      if (typeof count !== 'number') return
      changes.current += 1
      receive(count)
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
  return { count: data?.unreadNotificationCount ?? 0, markSent }
}
