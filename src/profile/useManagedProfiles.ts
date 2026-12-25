import type { ApolloClient } from '@apollo/client'
import { useApolloClient, useQuery } from '@apollo/client/react'
import { canonicalStringify } from '@apollo/client/utilities'
import { useEffect, useState } from 'react'
import { ManagedProfilesDocument, type ManagedProfilesQuery } from '../graphql/generated/graphql'
import { registerRevalidation } from '../graphql/readAgain'

type ManagedProfile =
  ManagedProfilesQuery['me']['managedProfiles']['edges'][number]['node']['profile']

export interface ManagedProfiles {
  /** Every Profile that the Account manages, or null until all of them have been read. */
  profiles: readonly ManagedProfile[] | null
  /** Why the latest read failed, or null. The last list that was read stays. */
  error: unknown
  /** Reads the list with requests sent from now on, so that it holds every change made before. */
  readAgain: () => Promise<void>
}

/**
 * The Profiles that the Account manages. The server lists them in pages, and the list shows only
 * once the last page is read: a person must not miss a Profile without being told.
 */
export function useManagedProfiles(): ManagedProfiles {
  const client = useApolloClient()
  const { data, observable } = useQuery(ManagedProfilesDocument, { fetchPolicy: 'cache-only' })
  const [error, setError] = useState<unknown>(null)
  const [reader] = useState(() => createReader(client, setError))
  // Coming back online or to the page reads the list again, as it does every active query.
  useEffect(() => registerRevalidation(observable, reader), [observable, reader])
  useEffect(() => {
    void reader.refresh()
    return () => reader.stop()
  }, [reader])
  return {
    profiles: data?.me.managedProfiles.edges.map(({ node }) => node.profile) ?? null,
    error,
    readAgain: reader.refresh,
  }
}

/** Reads the list into the cache. A newer read takes the place of one that is on its way. */
function createReader(client: ApolloClient, setError: (error: unknown) => void) {
  let latest: symbol | null = null

  async function refresh() {
    const read = Symbol('read')
    latest = read
    try {
      const data = await readEveryPage(client, () => latest === read)
      if (!data || latest !== read) return
      // Any write has Apollo show a failed query's earlier data again, so the same list stays unwritten.
      const held = client.readQuery({ query: ManagedProfilesDocument })
      if (canonicalStringify(held) !== canonicalStringify(data))
        client.writeQuery({ query: ManagedProfilesDocument, data })
      setError(null)
    } catch (error) {
      if (latest === read) setError(error)
    } finally {
      if (latest === read) latest = null
    }
  }

  return {
    refresh,
    pending: () => latest !== null,
    stop: () => {
      latest = null
    },
  }
}

/** The list with the entries of all of its pages, or null once nobody wants it any more. */
async function readEveryPage(
  client: ApolloClient,
  isWanted: () => boolean,
): Promise<ManagedProfilesQuery | null> {
  const edges: ManagedProfilesQuery['me']['managedProfiles']['edges'] = []
  let after: string | null = null
  while (isWanted()) {
    const page: ManagedProfilesQuery = await readPage(client, after)
    const { managedProfiles } = page.me
    edges.push(...managedProfiles.edges)
    after = managedProfiles.pageInfo.endCursor
    if (!managedProfiles.pageInfo.hasNextPage)
      return { me: { ...page.me, managedProfiles: { ...managedProfiles, edges } } }
  }
  return null
}

async function readPage(client: ApolloClient, after: string | null): Promise<ManagedProfilesQuery> {
  // Not into the cache, which would show the page as if it were the whole list.
  const { data } = await client.query({
    query: ManagedProfilesDocument,
    variables: { after },
    fetchPolicy: 'no-cache',
  })
  if (!data) throw new Error('The list of managed Profiles came without data.')
  return data
}
