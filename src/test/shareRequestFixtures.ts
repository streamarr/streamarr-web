import type { PendingShareRequestsQuery } from '../graphql/generated/graphql'
import { HOUSEHOLD_ID, PROFILE_ID } from './meFixture'
import { IN_A_WEEK } from './shareChangeFixtures'

type ListedShareRequest = PendingShareRequestsQuery['householdShares']['edges'][number]['node']
type RequestedProfile = NonNullable<ListedShareRequest['profile']> & {
  __typename: 'ProfileSummary'
}
export type ShareRequestNode = Omit<ListedShareRequest, 'profile'> & {
  __typename: 'ProfileShare'
  profile: RequestedProfile | null
}

export const SHARE_REQUEST_ID = '77777777-7777-7777-7777-777777777777'

export function requestedProfile(overrides: Partial<RequestedProfile> = {}): RequestedProfile {
  return {
    __typename: 'ProfileSummary',
    id: PROFILE_ID,
    name: 'Alex',
    picture: null,
    kind: 'ADULT',
    personalProfile: false,
    restricted: false,
    ...overrides,
  }
}

export function shareRequest(overrides: Partial<ShareRequestNode> = {}): ShareRequestNode {
  return {
    __typename: 'ProfileShare',
    id: SHARE_REQUEST_ID,
    profileId: PROFILE_ID,
    householdId: HOUSEHOLD_ID,
    status: 'PENDING',
    // A week ahead, since the server lists a share request as waiting only before its expiry.
    expiresAt: IN_A_WEEK,
    profile: requestedProfile(),
    requestedByDisplayName: 'Sam',
    visitingProfile: true,
    ...overrides,
  }
}

export function shareRequestsData(shareRequests: ShareRequestNode[] = []) {
  return {
    householdShares: {
      __typename: 'ProfileShareConnection',
      edges: shareRequests.map((node, index) => ({
        __typename: 'ProfileShareEdge',
        cursor: node.id,
        orderKey: `m${String(index).padStart(6, '0')}`,
        node,
      })),
      pageInfo: { hasNextPage: false, endCursor: shareRequests.at(-1)?.id ?? null },
    },
  }
}
