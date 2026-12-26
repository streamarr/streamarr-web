import type { ApolloCache, ApolloClient } from '@apollo/client'
import { useApolloClient, useQuery } from '@apollo/client/react'
import { canonicalStringify } from '@apollo/client/utilities'
import { useEffect, useState } from 'react'
import {
  ManagedProfilesDocument,
  type ManagedProfilesQuery,
  type MeQuery,
} from '../graphql/generated/graphql'
import { registerRevalidation } from '../graphql/readAgain'
import { canReadNotifications } from '../notifications/notificationAccess'
import type { PlacedNotification } from '../notifications/notificationList'
import { useNotificationChanges } from '../notifications/useNotificationChanges'

type ManagedProfile =
  ManagedProfilesQuery['me']['managedProfiles']['edges'][number]['node']['profile']

export interface ManagedProfiles {
  /** Every Profile that the Account manages, or null until all of them have been read. */
  profiles: readonly ManagedProfile[] | null
  /** Why there is no list, or none since the server refused what the last one allows; or null. */
  error: unknown
  /** Reads the list with requests sent from now on, so that it holds every change made before. */
  readAgain: () => Promise<void>
  /** Does so after the server refused what the list allows, so the page can't go on with that list. */
  readAfterRefusal: () => Promise<void>
}

/** The Notifications that come when the Account begins or stops managing a Profile. */
const MANAGEMENT_NEWS = new Set([
  'ProfileManagerInvitationReceivedNotification',
  'ProfileManagementRemovedNotification',
])

function tellsOfManagement(placed: PlacedNotification): boolean {
  return placed.__typename === 'NotificationEdge' && MANAGEMENT_NEWS.has(placed.node.__typename)
}

/**
 * The Profiles that the Account manages. The server lists them in pages, and the list shows only
 * once the last page is read: a person must not miss a Profile without being told.
 */
export function useManagedProfiles(me: MeQuery['me']): ManagedProfiles {
  const client = useApolloClient()
  const [error, setError] = useState<unknown>(null)
  const [outdated, setOutdated] = useState(false)
  const [reader] = useState(() =>
    createReader(client, (failure) => {
      setError(failure)
      if (failure === null) setOutdated(false)
    }),
  )
  // No operation follows which Profiles an Account manages, but most changes of that bring the Account
  // a Notification. The Profile menu's count follows those on every page.
  useNotificationChanges(
    (placed) => {
      if (placed.some(tellsOfManagement)) void reader.readAgain()
    },
    { skip: !canReadNotifications(me), followed: true },
  )
  const { data, observable } = useQuery(ManagedProfilesDocument, { fetchPolicy: 'cache-only' })
  // Coming back online or to the page reads the list again, as it does every active query.
  useEffect(() => registerRevalidation(observable, reader), [observable, reader])
  useEffect(() => {
    void reader.refresh()
    return () => reader.stop()
  }, [reader])
  return {
    profiles: data?.me.managedProfiles.edges.map(({ node }) => node.profile) ?? null,
    // The last list stays when a later read fails.
    error: !data || outdated ? error : null,
    readAgain: reader.readAgain,
    readAfterRefusal: () => {
      setOutdated(true)
      // An earlier failure says nothing about this read.
      setError(null)
      return reader.readAgain()
    },
  }
}

/** Whether the list that was read last holds a Profile. */
export function listsManagedProfile(cache: ApolloCache, profileId: string): boolean {
  const list = cache.readQuery({ query: ManagedProfilesDocument })
  return !!list?.me.managedProfiles.edges.some(({ node }) => node.profile.id === profileId)
}

/** Takes a Profile out of the list once another answer says that the Account manages it no more. */
export function dropManagedProfile(cache: ApolloCache, profileId: string) {
  cache.updateQuery({ query: ManagedProfilesDocument }, (list) => {
    if (!list) return undefined
    const { managedProfiles } = list.me
    const edges = managedProfiles.edges.filter(({ node }) => node.profile.id !== profileId)
    return { me: { ...list.me, managedProfiles: { ...managedProfiles, edges } } }
  })
}

/** Has the next page of Profile settings read the list before it goes by it. */
export function forgetManagedProfiles(cache: ApolloCache) {
  cache.modify({
    fields: {
      me: (me: object) =>
        Object.fromEntries(
          Object.entries(me).filter(([field]) => !field.startsWith('managedProfiles')),
        ),
    },
  })
}

/** Reads the list into the cache. */
function createReader(client: ApolloClient, setError: (error: unknown) => void) {
  let latest: symbol | null = null
  let underway = Promise.resolve()

  /** Takes the place of a read that is on its way, whose answer can be from before a change. */
  function readAgain(): Promise<void> {
    underway = read()
    return underway
  }

  async function read() {
    const mine = Symbol('read')
    latest = mine
    try {
      const data = await readEveryPage(client, () => latest === mine)
      if (!data || latest !== mine) return
      // Any write has Apollo show a failed query's earlier data again, so the same list stays unwritten.
      const held = client.readQuery({ query: ManagedProfilesDocument })
      if (canonicalStringify(held) !== canonicalStringify(data))
        client.writeQuery({ query: ManagedProfilesDocument, data })
      setError(null)
    } catch (error) {
      if (latest === mine) setError(error)
    } finally {
      if (latest === mine) latest = null
    }
  }

  return {
    readAgain,
    refresh: () => (latest === null ? readAgain() : underway),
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
    // Apollo would otherwise answer this read with an earlier one that is still on its way, whose
    // answer can be from before the change that asked for this one.
    context: { queryDeduplication: false },
  })
  if (!data) throw new Error('The list of managed Profiles came without data.')
  return data
}
