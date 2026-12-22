import type { ApolloClient } from '@apollo/client'
import { createContext, useCallback, useContext, useEffect, type ReactNode } from 'react'
import type { SubscriptionTransport } from '../graphql/subscriptionTransport'
import { useProfileScope } from '../media/useProfileScope'
import { createLiveShelves, type LiveShelves } from './liveShelves'

const LiveShelvesContext = createContext<LiveShelves | null>(null)

interface LiveShelvesProviderProps {
  profileId: string | undefined
  pathname: string
  subscriptions: Pick<
    SubscriptionTransport,
    'onMissedChanges' | 'reportMissedChangesOnceSubscribed'
  >
  children: ReactNode
}

export function LiveShelvesProvider({
  profileId,
  pathname,
  subscriptions,
  children,
}: Readonly<LiveShelvesProviderProps>) {
  const create = useCallback(
    (client: ApolloClient) => createLiveShelves({ client, subscriptions }),
    [subscriptions],
  )
  const { identity, scope } = useProfileScope({ create, profileId, pathname })
  useEffect(
    () => subscriptions.onMissedChanges(() => scope?.changesMissed()),
    [subscriptions, scope],
  )
  return (
    <LiveShelvesContext key={identity} value={scope}>
      {children}
    </LiveShelvesContext>
  )
}

/** Without a selected Profile nothing keeps the shelves current. */
export function useLiveShelves() {
  return useContext(LiveShelvesContext)
}
