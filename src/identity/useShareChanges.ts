import { useApolloClient } from '@apollo/client/react'
import { useRouter } from '@tanstack/react-router'
import { useEffect, useEffectEvent } from 'react'
import { ProfileShareChangedDocument } from '../graphql/generated/graphql'
import { responsePathHasError } from '../graphql/responseErrors'
import type { ShareChange } from './shareLists'

/**
 * Hands `onChange` each committed change to a share that the session may read, while the calling
 * component is mounted. Call it before the query of the page's shares: the active queries read
 * again once the socket has subscribed, so no change falls between that read and the subscription.
 */
export function useShareChanges(onChange: (change: ShareChange) => void) {
  const client = useApolloClient()
  // The router's own context, which a page reaches before its route has matched.
  const { subscriptions } = useRouter().options.context
  const apply = useEffectEvent(onChange)

  useEffect(() => {
    let stopped = false
    // Each page applies the change to its own list, so no cache write of Apollo's comes first.
    const subscription = client
      .subscribe({
        query: ProfileShareChangedDocument,
        fetchPolicy: 'no-cache',
        errorPolicy: 'all',
      })
      .subscribe(({ data, error }) => {
        const change = data?.profileShareChanged
        if (stopped || !change) return
        // A share with a failed field counts as unread, so no list takes it; what left a list still
        // leaves. The transport reports the change missed, and the queries read again.
        const unread = responsePathHasError(error, ['profileShareChanged', 'share'])
        apply(unread ? { ...change, share: null } : change)
      })
    // An open socket reports nothing for a new operation on its own.
    void subscriptions.reportMissedChangesOnceSubscribed()
    return () => {
      stopped = true
      // A remount that subscribes before this task runs joins the same operation.
      setTimeout(() => subscription.unsubscribe())
    }
  }, [client, subscriptions])
}
