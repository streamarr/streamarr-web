import { waitFor } from '@testing-library/react'
import { expect } from 'vitest'
import type { LiveShare } from '../identity/shareLists'
import type { serveGraphqlSocket } from './graphqlSocket'
import { HOUSEHOLD_ID, PROFILE_ID } from './meFixture'
import { removedFromList } from './removedFromList'

type GraphqlSocket = ReturnType<typeof serveGraphqlSocket>

const WEEK = 7 * 24 * 60 * 60 * 1000

/** A week from now, so that a share request still waits for a decision whenever a test runs. */
export const IN_A_WEEK = new Date(Date.now() + WEEK).toISOString()

type LiveShareFixture = Omit<LiveShare, 'profile' | 'household'> & {
  profile: (NonNullable<LiveShare['profile']> & { __typename: 'ProfileSummary' }) | null
  household: (NonNullable<LiveShare['household']> & { __typename: 'HouseholdSummary' }) | null
}

/** A share as a change carries it: every field that any list of shares reads. */
export function liveShare(overrides: Partial<LiveShareFixture> = {}): LiveShareFixture {
  return {
    __typename: 'ProfileShare',
    id: '77777777-7777-7777-7777-777777777777',
    profileId: PROFILE_ID,
    householdId: HOUSEHOLD_ID,
    status: 'PENDING',
    requiredByAccountMembership: false,
    expiresAt: IN_A_WEEK,
    endedAt: null,
    invalidationReason: null,
    profile: {
      __typename: 'ProfileSummary',
      id: PROFILE_ID,
      name: 'Alex',
      picture: null,
      kind: 'ADULT',
      personalProfile: false,
      restricted: false,
    },
    requestedByDisplayName: 'Sam',
    requestedByReader: false,
    visitingProfile: true,
    household: { __typename: 'HouseholdSummary', id: HOUSEHOLD_ID, name: 'Smith Family' },
    ...overrides,
  }
}

/** The fields that the target Household's admins no longer see once a share is over. */
export const HIDDEN_ONCE_OVER = {
  expiresAt: null,
  profile: null,
  visitingProfile: null,
  requestedByDisplayName: null,
  requestedByReader: null,
  household: null,
} satisfies Partial<LiveShareFixture>

/** The change the server sends for a share, or for a share that no longer exists. */
export function shareChanged(shareId: string, share: LiveShare | null) {
  const placement = (listed: boolean) =>
    listed
      ? { __typename: 'ProfileShareEdge' as const, cursor: shareId, orderKey: 'a' }
      : removedFromList(shareId)
  const pending =
    share?.status === 'PENDING' &&
    (share.expiresAt === null || Date.parse(share.expiresAt) > Date.now())
  const live = pending || share?.status === 'ACTIVE'
  return {
    data: {
      profileShareChanged: {
        __typename: 'ProfileShareChange',
        shareId,
        share: share ?? { __typename: 'RemovedProfileShare' as const, shareId },
        pendingShareRequestsPlacement: placement(pending),
        visitingProfilesPlacement: placement(
          share?.status === 'ACTIVE' && share.visitingProfile === true,
        ),
        profileLivePlacement: placement(live),
        // Whoever no longer sees the Profile has no list of what became of its shares.
        profileEarlierPlacement: placement(!live && share?.profile != null),
      },
    },
  }
}

/** Waits until the page follows share changes, so that a change published next reaches it. */
export async function followingShareChanges(socket: GraphqlSocket) {
  await waitFor(() => expect(socket.isLive('ProfileShareChanged')).toBe(true))
}
