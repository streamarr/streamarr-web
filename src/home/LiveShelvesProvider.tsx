import type { ApolloClient } from '@apollo/client'
import { createContext, useContext, type ReactNode } from 'react'
import { useProfileScope } from '../media/useProfileScope'
import { createLiveShelves, type LiveShelves } from './liveShelves'

const LiveShelvesContext = createContext<LiveShelves | null>(null)
const createShelves = (client: ApolloClient) => createLiveShelves({ client })

export function LiveShelvesProvider({
  profileId,
  pathname,
  children,
}: Readonly<{ profileId: string | undefined; pathname: string; children: ReactNode }>) {
  const { identity, scope } = useProfileScope({ create: createShelves, profileId, pathname })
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
