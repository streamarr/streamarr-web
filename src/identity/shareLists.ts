import { placeOrderedEdge, withoutNode } from '../media/edges'
import type {
  OrderedEdgeFieldsFragment,
  ProfileShareChangedSubscription,
  ProfileShareStatus,
  SharePlacementFieldsFragment,
} from '../graphql/generated/graphql'

/** One committed change to a Profile share, as profileShareChanged delivers it. */
export type ShareChange = NonNullable<ProfileShareChangedSubscription['profileShareChanged']>
/** A share as a change carries it: every field that any list of shares reads. */
export type LiveShare = Extract<ShareChange['share'], { __typename: 'ProfileShare' }>
type ShareEdge = Extract<SharePlacementFieldsFragment, { __typename: 'ProfileShareEdge' }>
type RemovedShare = Extract<SharePlacementFieldsFragment, { __typename: 'RemovedFromList' }>
/** What a change does to one list: the share at its place there, or its removal. */
export type PlacedShare = (ShareEdge & { node: LiveShare }) | RemovedShare

/** The key a placement applies by: a share's later place in a list replaces its earlier one. */
export function placedShareId(placed: PlacedShare): string {
  return placed.__typename === 'RemovedFromList' ? placed.nodeId : placed.node.id
}

/** A profileShares list: one Profile's shares, in the statuses it asks for. */
export interface ProfileShareList {
  profileId: string
  /** The statuses the list asks for; every status when left out or empty. */
  statuses?: readonly ProfileShareStatus[]
}

/** A householdShares list: the shares into one Household, as the reader may list them. */
export interface HouseholdShareList {
  householdId: string
  /** The statuses the list asks for; every status when left out or empty. */
  statuses?: readonly ProfileShareStatus[]
  /** Whether the list asks only for visitors: Profiles that belong to another Household. */
  visitingProfilesOnly?: boolean
  /** Whether the reader is a ServerAdmin, whose list holds a share at every status. */
  serverAdmin: boolean
}

/** Whether a profileShares list holds the share: while its status is one the list asks for. */
export function keepsInProfileShares(share: LiveShare, list: ProfileShareList, now: Date): boolean {
  return share.profileId === list.profileId && asksFor(list.statuses, statusAt(share, now))
}

/**
 * Whether a householdShares list holds the share. A ServerAdmin's list holds it while its status
 * is one the list asks for. Anyone else's holds only offers still waiting for a decision and active
 * shares, whatever statuses it asks for. A list of visitors holds a share only while it is one.
 */
export function keepsInHouseholdShares(
  share: LiveShare,
  list: HouseholdShareList,
  now: Date,
): boolean {
  const status = statusAt(share, now)
  if (share.householdId !== list.householdId || !asksFor(list.statuses, status)) return false
  if (list.visitingProfilesOnly && share.visitingProfile !== true) return false
  return list.serverAdmin || status === 'PENDING' || status === 'ACTIVE'
}

/**
 * What a change does to a list. Null leaves the list as it is, for a share of another list, for a
 * place or a share that the server could not read, and for a placement of a later server's.
 */
export function placedShare(
  { share }: Pick<ShareChange, 'share'>,
  placement: SharePlacementFieldsFragment | null,
  list: Partial<Pick<LiveShare, 'householdId' | 'profileId'>>,
): PlacedShare | null {
  if (placement?.__typename === 'RemovedFromList') return placement
  if (placement?.__typename !== 'ProfileShareEdge') return null
  if (share?.__typename !== 'ProfileShare') return null
  const { householdId = share.householdId, profileId = share.profileId } = list
  const listed = share.householdId === householdId && share.profileId === profileId
  return listed ? { ...placement, node: share } : null
}

/**
 * Applies server-ordered changes within the loaded pages. Each page boundary survives removal
 * of its last row and replay against other pages whose reads are still in flight.
 */
export function createShareListUpdater() {
  const boundaries = new Map<string, string>()

  return function apply<TEdge extends OrderedEdgeFieldsFragment & { node: { id: string } }>(
    list: { edges: TEdge[]; pageInfo: { endCursor: string | null; hasNextPage: boolean } },
    change: (TEdge & ShareEdge) | RemovedShare,
  ): TEdge[] {
    const endCursor = list.pageInfo.endCursor
    const tail = list.edges.find((edge) => edge.cursor === endCursor)
    if (endCursor !== null && tail) boundaries.set(endCursor, tail.orderKey)
    if (change.__typename === 'RemovedFromList') return withoutNode(list.edges, change.nodeId)
    const lastOrderKey = endCursor === null ? undefined : boundaries.get(endCursor)
    const beyondLoaded =
      list.pageInfo.hasNextPage && (lastOrderKey === undefined || change.orderKey > lastOrderKey)
    if (beyondLoaded) return withoutNode(list.edges, change.node.id)
    return placeOrderedEdge(list.edges, change)
  }
}

/**
 * A share's status as the share queries count it at `now`: an offer past its expiry is EXPIRED
 * from then on, before its change says so.
 */
export function statusAt(
  share: Pick<LiveShare, 'status' | 'expiresAt'>,
  now: Date,
): ProfileShareStatus {
  const expired =
    share.status === 'PENDING' &&
    share.expiresAt !== null &&
    Date.parse(share.expiresAt) <= now.getTime()
  return expired ? 'EXPIRED' : share.status
}

function asksFor(
  statuses: readonly ProfileShareStatus[] | undefined,
  status: ProfileShareStatus,
): boolean {
  return !statuses?.length || statuses.includes(status)
}
