import { useQuery } from '@apollo/client/react'
import { useState } from 'react'
import {
  ProfileSharesDocument,
  type ProfileShareStatus,
  type ProfileSharesQuery,
} from '../graphql/generated/graphql'
import { useLiveList } from '../graphql/liveList'
import type { SettingsProfile } from '../profile/settingsProfile'
import {
  createShareListUpdater,
  placedShare,
  placedShareId,
  statusAt,
  type PlacedShare,
  type ShareChange,
} from './shareLists'

export type ProfileShareRow = ProfileSharesQuery['profileShares']['edges'][number]['node']

/** The pending share requests and the active shares. */
const LIVE_STATUSES: readonly ProfileShareStatus[] = ['PENDING', 'ACTIVE']
/** The share requests and shares that are over. */
const OVER_STATUSES: readonly ProfileShareStatus[] = [
  'DECLINED',
  'CANCELED',
  'EXPIRED',
  'INVALIDATED',
  'ENDED',
]

/**
 * One of the Profile's lists of shares, kept current by the changes the page
 * hands to `receive`, and read only while not skipped.
 */
export function useShareList(profileId: string, kind: 'live' | 'earlier', skip: boolean) {
  const [applyChange] = useState(createShareListUpdater)
  const statuses = kind === 'live' ? LIVE_STATUSES : OVER_STATUSES
  const variables = { profileId, statuses: [...statuses] }
  const list = useLiveList({
    query: ProfileSharesDocument,
    variables,
    keyOf: placedShareId,
    apply: (data, placed: PlacedShare) => {
      const edges = applyChange(data.profileShares, placed)
      return { ...data, profileShares: { ...data.profileShares, edges } }
    },
  })
  // Share requests are answered and expire elsewhere, so a visit shows only the server's answer.
  const query = useQuery(ProfileSharesDocument, {
    variables,
    fetchPolicy: 'network-only',
    context: list.context,
    skip,
  })
  const receive = (change: ShareChange) => {
    const placement = kind === 'live' ? change.profileLivePlacement : change.profileEarlierPlacement
    const placed = placedShare(change, placement, { profileId })
    if (placed) list.receive(placed)
  }
  return { receive, query }
}

export function nodesOf(data: ProfileSharesQuery | undefined): ProfileShareRow[] {
  return data?.profileShares.edges.map((edge) => edge.node) ?? []
}

export function isLive(share: ProfileShareRow): boolean {
  return LIVE_STATUSES.includes(share.status)
}

// A Personal Profile is always shared with its Account's own Household. That is no news to the
// person themselves, and tells a manager where the Profile belongs. A share request whose time
// runs out is over at `now`, as the query would count it.
export function listedShares(
  data: ProfileSharesQuery,
  profile: SettingsProfile,
  now: Date,
): ProfileShareRow[] {
  return nodesOf(data)
    .filter((share) => !(profile.own && share.requiredByAccountMembership))
    .map((share) => ({ ...share, status: statusAt(share, now) }))
}

/**
 * Names a Household by the name that its shares carry. Everyone who may read a Profile's shares
 * may read that name, so "another Household" stands only for a share that the server sent without
 * one.
 */
export function householdNamer(
  shares: readonly ProfileShareRow[],
): (householdId: string) => string {
  const names = new Map(
    shares.flatMap((share) =>
      share.household ? [[share.household.id, share.household.name]] : [],
    ),
  )
  return (householdId) => names.get(householdId) ?? 'another Household'
}
