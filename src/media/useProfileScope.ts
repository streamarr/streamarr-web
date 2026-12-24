import type { ApolloClient } from '@apollo/client'
import { useApolloClient } from '@apollo/client/react'
import { useEffect, useMemo, useState } from 'react'

interface ProfileScope {
  leaveUnlessWithin: (pathname: string) => void
  dispose: () => void
}

/** Whether the page shows one title, which a list keeps its subscriptions open for. */
export function isTitlePage(pathname: string) {
  return /^\/(movie|series|season)\//.test(pathname)
}

/**
 * One owner of live state for the selected Profile, told about each page. A store reset disposes
 * of it at once and starts another. `create` keeps its identity between renders.
 */
export function useProfileScope<TScope extends ProfileScope>({
  create,
  profileId,
  pathname,
}: {
  create: (client: ApolloClient) => TScope
  profileId: string | undefined
  pathname: string
}) {
  const client = useApolloClient()
  const [generation, setGeneration] = useState(0)
  const identity = profileId ? `${profileId}:${generation}` : null
  const scope = useMemo(() => (identity ? create(client) : null), [client, create, identity])
  useEffect(() => {
    const reset = () => {
      scope?.dispose()
      setGeneration((value) => value + 1)
      return Promise.resolve()
    }
    const clear = client.onClearStore(reset)
    const resetStore = client.onResetStore(reset)
    return () => {
      clear()
      resetStore()
      scope?.dispose()
    }
  }, [client, scope])
  useEffect(() => scope?.leaveUnlessWithin(pathname), [scope, pathname])
  return { identity, scope }
}
