import { useApolloClient, useMutation } from '@apollo/client/react'
import { useCallback } from 'react'
import { MarkNotificationsReadDocument } from '../graphql/generated/graphql'
import { boundToCurrentIdentity } from '../graphql/client'
import { requestFailureMessage } from '../graphql/requestErrors'
import { refusalsIn, userErrorMessage } from '../graphql/userErrors'
import type { ShownNotification } from './notificationList'

type Shown = Pick<ShownNotification, '__typename' | 'id' | 'unread'>

const MAXIMUM_IDS_PER_MARK = 100

/**
 * Marks the supplied unread Notifications when the reader explicitly chooses to read them.
 * Every batch belongs to the identity that requested it, including those waiting to be sent.
 */
export function useMarkShownRead(markSent: () => (count: number) => void) {
  const client = useApolloClient()
  const [markShown] = useMutation(MarkNotificationsReadDocument)

  return useCallback(
    (notifications: readonly Shown[]): Promise<string | null> => {
      const identity = boundToCurrentIdentity(client)
      const markOnce = async (marked: readonly Shown[]): Promise<string | null> => {
        const answered = markSent()
        try {
          const { data } = await markShown({
            context: identity,
            variables: { input: { notificationIds: marked.map(({ id }) => id) } },
            update: (cache, { data }) => {
              if (data?.markNotificationsRead?.userErrors.length !== 0) return
              for (const notification of marked) {
                cache.modify({ id: cache.identify(notification), fields: { unread: () => false } })
              }
            },
          })
          const [refusal] = refusalsIn(data?.markNotificationsRead)
          const count = data?.markNotificationsRead?.unreadNotificationCount
          if (typeof count === 'number') answered(count)
          return refusal ? userErrorMessage(refusal) : null
        } catch (error: unknown) {
          return requestFailureMessage(error, "Couldn't mark notifications as read.")
        }
      }
      const unread = notifications.filter((notification) => notification.unread)
      const marks: Promise<string | null>[] = []
      let last: Promise<unknown> = Promise.resolve()
      for (let start = 0; start < unread.length; start += MAXIMUM_IDS_PER_MARK) {
        const marked = unread.slice(start, start + MAXIMUM_IDS_PER_MARK)
        const mark = last.then(() => markOnce(marked))
        last = mark
        marks.push(mark)
      }
      return Promise.all(marks).then(
        (failures) => failures.find((failure) => failure !== null) ?? null,
      )
    },
    [client, markShown, markSent],
  )
}
