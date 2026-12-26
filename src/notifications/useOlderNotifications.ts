import type { DefaultContext } from '@apollo/client'
import { useApolloClient } from '@apollo/client/react'
import { useEffect, useRef, useState } from 'react'
import { NotificationsDocument, type NotificationsQuery } from '../graphql/generated/graphql'
import { withOlderPage } from './notificationList'

/**
 * Loads the list's next older page and adds it to the list. `context` is the list's own, so a page
 * takes the changes that arrive on its way. The loaded pages last as long as the component: the
 * next visit reads the newest page afresh.
 */
export function useOlderNotifications(
  pageInfo: NotificationsQuery['notifications']['pageInfo'] | undefined,
  context: DefaultContext,
) {
  const client = useApolloClient()
  const [failed, setFailed] = useState<{ after: string; error: unknown } | null>(null)
  const reading = useRef<string | null>(null)
  const visit = useRef({ left: false })

  useEffect(() => {
    const current = { left: false }
    visit.current = current
    return () => {
      current.left = true
      client.cache.evict({ id: 'ROOT_QUERY', fieldName: 'notifications' })
      client.cache.gc()
    }
  }, [client])

  async function read(after: string) {
    const sentOn = visit.current
    const { data } = await client.query({
      query: NotificationsDocument,
      variables: { after },
      fetchPolicy: 'no-cache',
      // Apollo would otherwise join this read to an earlier visit's read of the same page that is
      // still on its way, and hand this visit that visit's answer.
      context: { ...context, queryDeduplication: false },
    })
    // A page that answers after the person left belongs to that visit, not to the next one.
    if (!data || sentOn.left) return
    client.cache.updateQuery({ query: NotificationsDocument }, (list) =>
      list
        ? { ...list, notifications: withOlderPage(list.notifications, data.notifications, after) }
        : undefined,
    )
  }

  function load() {
    const after = pageInfo?.hasNextPage ? pageInfo.endCursor : null
    if (!after || reading.current === after) return
    reading.current = after
    setFailed(null)
    // The list can end elsewhere by the time a page answers, and then another read has taken over.
    const settle = (failure: typeof failed) => {
      if (reading.current !== after) return
      reading.current = null
      setFailed(failure)
    }
    void read(after).then(
      () => settle(null),
      (error: unknown) => settle({ after, error }),
    )
  }

  // A page that failed says nothing once the list ends elsewhere, where nobody has asked yet.
  return { failure: failed?.after === pageInfo?.endCursor ? failed?.error : null, load }
}
