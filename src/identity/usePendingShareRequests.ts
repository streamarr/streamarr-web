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

type ListedOffer = PendingShareRequestsQuery['householdShares']['edges'][number]['node']
type OfferedProfile = NonNullable<ListedOffer['profile']>
/** An offer as the page lists it: one whose Profile the server names. */
export type PendingOffer = ListedOffer & { profile: OfferedProfile }

/**
 * The offers of Profiles to a Household that wait for its decision, read from the offers
 * themselves and kept current as shares change elsewhere. An offer leaves when its time runs out,
 * as the query would leave it out. `skip` reads nothing and follows nothing.
 */
export function useWaitingOffers(
  { householdId }: { householdId: string },
  { fetchPolicy, skip = false }: { fetchPolicy?: WatchQueryFetchPolicy; skip?: boolean } = {},
) {
  const variables = { householdId }
  const [applyChange] = useState(createShareListUpdater)
  const liveOffers = useLiveList({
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
      if (placed) liveOffers.receive(placed)
    },
    { skip },
  )
  const query = useQuery(PendingShareRequestsDocument, {
    variables,
    fetchPolicy,
    context: liveOffers.context,
    skip,
  })
  const listed = query.data?.householdShares.edges.map((edge) => edge.node) ?? []
  const now = useNow(listed.map((offer) => offer.expiresAt))
  const offers = listed
    .filter((offer) => statusAt(offer, now) === 'PENDING')
    .filter(namesItsProfile)
  return { query, offers }
}

function namesItsProfile(offer: ListedOffer): offer is PendingOffer {
  return offer.profile !== null
}
