import type { ApolloClient } from '@apollo/client'
import { createContext, useContext, type ReactNode } from 'react'
import { useProfileScope } from '../media/useProfileScope'
import { createLibraryContents } from './libraryContents'

type Contents = ReturnType<typeof createLibraryContents>
const LibraryContentsContext = createContext<Contents | null>(null)
const createContents = (client: ApolloClient) => createLibraryContents({ client })

export function LibraryContentsProvider({
  profileId,
  pathname,
  children,
}: Readonly<{
  profileId: string | undefined
  pathname: string
  children: ReactNode
}>) {
  const { identity, scope } = useProfileScope({ create: createContents, profileId, pathname })
  return (
    <LibraryContentsContext key={identity} value={scope}>
      {children}
    </LibraryContentsContext>
  )
}

export function useLibraryContents() {
  return useContext(LibraryContentsContext)
}
