import type { WatchQueryFetchPolicy } from '@apollo/client'
import { useQuery } from '@apollo/client/react'
import { useState } from 'react'
import {
  PendingShareRequestsDocument,
  type PendingShareRequestsQuery,
} from '../graphql/generated/graphql'
import { useLiveList } from '../graphql/liveList'
import {
  createShareListUpdater,
  placedShare,
  placedShareId,
  statusAt,
  type PlacedShare,
} from './shareLists'
import { useNow } from './useNow'
import { useShareChanges } from './useShareChanges'

type ListedShareRequest = PendingShareRequestsQuery['householdShares']['edges'][number]['node']
type RequestedProfile = NonNullable<ListedShareRequest['profile']>
/** A share request as the page lists it: one whose Profile the server names. */
export type PendingShareRequest = ListedShareRequest & { profile: RequestedProfile }

/**
 * The share requests that wait for a Household's answer, read from the share requests themselves
 * and kept current as shares change elsewhere. A share request leaves when its time runs out, as
 * the query would leave it out. `skip` reads nothing and follows nothing.
 */
export function usePendingShareRequests(
  { householdId }: { householdId: string },
  { fetchPolicy, skip = false }: { fetchPolicy?: WatchQueryFetchPolicy; skip?: boolean } = {},
) {
  const variables = { householdId }
  const [applyChange] = useState(createShareListUpdater)
  const [over, setOver] = useState<ReadonlySet<string>>(new Set())
  const noteOver = (shareId: string) => setOver((last) => new Set(last).add(shareId))
  const liveShareRequests = useLiveList({
    query: PendingShareRequestsDocument,
    variables,
    keyOf: placedShareId,
    apply: (data, placed: PlacedShare) => {
      const edges = applyChange(data.householdShares, placed)
      return { ...data, householdShares: { ...data.householdShares, edges } }
    },
  })
  useShareChanges(
    (change) => {
      const placed = placedShare(change, change.pendingShareRequestsPlacement, variables)
      if (!placed) return
      liveShareRequests.receive(placed)
      if (placed.__typename === 'RemovedFromList') noteOver(placed.nodeId)
    },
    { skip },
  )
  const query = useQuery(PendingShareRequestsDocument, {
    variables,
    fetchPolicy,
    context: liveShareRequests.context,
    skip,
  })
  const listed = query.data?.householdShares.edges.map((edge) => edge.node) ?? []
  const now = useNow(listed.map((shareRequest) => shareRequest.expiresAt))
  const shareRequests = listed
    .filter((shareRequest) => statusAt(shareRequest, now) === 'PENDING')
    .filter(namesItsProfile)
  return {
    query,
    shareRequests,
    /** The share requests that the server has said no longer wait, on any page of the list. */
    over,
    /** Records that the server refused a decision because its share request no longer waits. */
    noteOver,
  }
}

function namesItsProfile(shareRequest: ListedShareRequest): shareRequest is PendingShareRequest {
  return shareRequest.profile !== null
}
