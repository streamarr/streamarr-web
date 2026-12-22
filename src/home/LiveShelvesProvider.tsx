import type { ApolloClient } from '@apollo/client'
import { createContext, useContext, useEffect, type ReactNode } from 'react'
import type { SubscriptionTransport } from '../graphql/subscriptionTransport'
import { useProfileScope } from '../media/useProfileScope'
import { createLiveShelves, type LiveShelves } from './liveShelves'

const LiveShelvesContext = createContext<LiveShelves | null>(null)
const createShelves = (client: ApolloClient) => createLiveShelves({ client })

interface LiveShelvesProviderProps {
  profileId: string | undefined
  pathname: string
  subscriptions: Pick<SubscriptionTransport, 'onMissedChanges'>
  children: ReactNode
}

export function LiveShelvesProvider({
  profileId,
  pathname,
  subscriptions,
  children,
}: Readonly<LiveShelvesProviderProps>) {
  const { identity, scope } = useProfileScope({ create: createShelves, profileId, pathname })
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
