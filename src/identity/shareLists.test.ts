import { describe, expect, it } from 'vitest'
import {
  keepsInHouseholdShares,
  keepsInProfileShares,
  createShareListUpdater,
  placedShare,
  type HouseholdShareList,
  type LiveShare,
} from './shareLists'
import type { SharePlacementFieldsFragment } from '../graphql/generated/graphql'
import { HOUSEHOLD_ID, PROFILE_ID } from '../test/meFixture'
import { removedFromList } from '../test/removedFromList'
import { HIDDEN_ONCE_OVER, liveShare, shareChanged } from '../test/shareChangeFixtures'

const NOW = new Date()
// A minute ago, so that a share request that expired then is no longer waiting for a decision.
const A_MINUTE_AGO = new Date(NOW.getTime() - 60_000).toISOString()
const HOUSEHOLD = HOUSEHOLD_ID
const PROFILE = PROFILE_ID
const share = liveShare
const OVER = HIDDEN_ONCE_OVER

const shareRequests = (overrides: Partial<HouseholdShareList> = {}): HouseholdShareList => ({
  householdId: HOUSEHOLD,
  statuses: ['PENDING'],
  serverAdmin: false,
  ...overrides,
})
const visitingProfiles = (overrides: Partial<HouseholdShareList> = {}): HouseholdShareList => ({
  householdId: HOUSEHOLD,
  statuses: ['ACTIVE'],
  visitingProfilesOnly: true,
  serverAdmin: false,
  ...overrides,
})

describe('keepsInHouseholdShares', () => {
  it.each<[string, LiveShare, HouseholdShareList, boolean]>([
    ['a share request waiting for a decision', share(), shareRequests(), true],
    ['a share request past its expiry', share({ expiresAt: A_MINUTE_AGO }), shareRequests(), false],
    ['a share request accepted', share({ status: 'ACTIVE' }), shareRequests(), false],
    ['a share request declined', share({ status: 'DECLINED', ...OVER }), shareRequests(), false],
    [
      'a share request to another Household',
      share({ householdId: 'cabin' }),
      shareRequests(),
      false,
    ],
    ['a visiting Profile shared here', share({ status: 'ACTIVE' }), visitingProfiles(), true],
    [
      "the Household's own Profile",
      share({ status: 'ACTIVE', visitingProfile: false }),
      visitingProfiles(),
      false,
    ],
    [
      'a visiting Profile whose share ended',
      share({ status: 'ENDED', ...OVER }),
      visitingProfiles(),
      false,
    ],
    [
      'a declined share request that a ServerAdmin lists',
      share({ status: 'DECLINED' }),
      shareRequests({ statuses: ['DECLINED'], serverAdmin: true }),
      true,
    ],
    [
      'a declined share request that anyone else asks for',
      share({ status: 'DECLINED' }),
      shareRequests({ statuses: ['DECLINED'] }),
      false,
    ],
    [
      'a share request past its expiry that a ServerAdmin lists as expired',
      share({ expiresAt: A_MINUTE_AGO }),
      shareRequests({ statuses: ['EXPIRED'], serverAdmin: true }),
      true,
    ],
    [
      'an ended share in a list of every status',
      share({ status: 'ENDED' }),
      shareRequests({ statuses: [] }),
      false,
    ],
  ])('shouldKeepOnlyWhatTheListHoldsWhenItIs(%s)', (_, change, list, kept) => {
    expect(keepsInHouseholdShares(change, list, NOW)).toBe(kept)
  })
})

describe('keepsInProfileShares', () => {
  it.each<[string, LiveShare, boolean]>([
    ['a share request waiting for a decision', share(), true],
    ['a share that ended', share({ status: 'ENDED' }), true],
    ['a share of another Profile', share({ profileId: 'robin' }), false],
  ])('shouldKeepEveryShareOfTheProfileWhenItIs(%s)', (_, change, kept) => {
    expect(keepsInProfileShares(change, { profileId: PROFILE }, NOW)).toBe(kept)
  })

  it('shouldKeepOnlyTheListsStatusesWhenItNamesSome', () => {
    const list = { profileId: PROFILE, statuses: ['PENDING', 'ACTIVE'] as const }

    expect(keepsInProfileShares(share({ status: 'ACTIVE' }), list, NOW)).toBe(true)
    expect(keepsInProfileShares(share({ status: 'CANCELED' }), list, NOW)).toBe(false)
  })
})

describe('placedShare', () => {
  const changed = (kept: LiveShare | null) =>
    shareChanged(share().id, kept).data.profileShareChanged

  it('shouldCarryTheShareInItsEdgeWhenTheListHoldsIt', () => {
    const change = changed(share())

    expect(
      placedShare(change, change.pendingShareRequestsPlacement, { householdId: HOUSEHOLD }),
    ).toEqual({
      ...change.pendingShareRequestsPlacement,
      node: change.share,
    })
  })

  it.each([
    ['leaves the list', share({ status: 'CANCELED' })],
    ['no longer exists', null],
  ])('shouldNameTheRemovedShareWhenIt(%s)', (_, kept) => {
    const change = changed(kept)

    expect(
      placedShare(change, change.pendingShareRequestsPlacement, { householdId: HOUSEHOLD }),
    ).toEqual(removedFromList(change.shareId))
  })

  it.each([
    ['its place', { pendingShareRequestsPlacement: null }],
    ['the share', { share: null }],
  ])('shouldChangeNothingWhenTheServerCouldNotRead(%s)', (_, unread) => {
    const change = { ...changed(share()), ...unread }

    expect(
      placedShare(change, change.pendingShareRequestsPlacement, { householdId: HOUSEHOLD }),
    ).toBeNull()
  })

  it('shouldChangeNothingWhenALaterServerPlacesTheShareInAWayOfItsOwn', () => {
    const later = { __typename: 'MovedToArchive' } as unknown as SharePlacementFieldsFragment

    expect(placedShare(changed(share()), later, { householdId: HOUSEHOLD })).toBeNull()
  })

  it.each([
    ['another Household', { householdId: 'cabin' }],
    ['another Profile', { profileId: 'robin' }],
  ])('shouldChangeNothingWhenTheListIsOf(%s)', (_, list) => {
    const change = changed(share())

    expect(placedShare(change, change.pendingShareRequestsPlacement, list)).toBeNull()
  })
})

describe('createShareListUpdater', () => {
  const edge = (cursor: string, orderKey: string, node: LiveShare) => ({
    __typename: 'ProfileShareEdge' as const,
    cursor,
    orderKey,
    node,
  })
  const alex = edge('alex', 'm', share({ id: 'share-alex' }))
  const robin = edge('robin', 'z', share({ id: 'share-robin', profileId: 'robin' }))
  const middle = edge('middle', 't', share({ id: 'share-middle' }))
  function page(edges: (typeof alex)[], hasNextPage = false) {
    return { edges, pageInfo: { hasNextPage, endCursor: edges.at(-1)?.cursor ?? null } }
  }

  it('shouldPlaceAnOlderShareAfterTheLoadedShareWhenTheServerOrdersItLater', () => {
    const apply = createShareListUpdater()

    const edges = apply(page([alex]), robin)

    expect(edges.map((edge) => edge.node.id)).toEqual(['share-alex', 'share-robin'])
    expect(edges[1]).toEqual(robin)
  })

  it('shouldReplaceAListedShareAtItsServerPositionWhenItsOrderChanges', () => {
    const apply = createShareListUpdater()
    const changed = { ...robin, orderKey: 'a', node: { ...robin.node, status: 'ACTIVE' as const } }

    const edges = apply(page([alex, robin]), changed)

    expect(edges).toEqual([changed, alex])
  })

  it('shouldRemoveTheShareWhenTheServerSaysItLeftTheList', () => {
    const apply = createShareListUpdater()

    const edges = apply(page([alex, robin]), removedFromList(alex.node.id))

    expect(edges).toEqual([robin])
  })

  it('shouldKeepTheListWhenTheChangeConcernsNoListedShare', () => {
    const apply = createShareListUpdater()

    const edges = apply(page([alex]), removedFromList(robin.node.id))

    expect(edges).toEqual([alex])
  })

  it('shouldWaitForTheNextPageWhenAChangedShareIsBeyondTheLoadedBoundary', () => {
    const apply = createShareListUpdater()

    const edges = apply(page([alex], true), robin)

    expect(edges).toEqual([alex])
  })

  it('shouldTakeOutAListedShareWhenItMovesBeyondTheLoadedBoundary', () => {
    const apply = createShareListUpdater()

    const edges = apply(page([alex, middle], true), { ...alex, orderKey: robin.orderKey })

    expect(edges).toEqual([middle])
  })

  it('shouldKeepTheLoadedBoundaryWhenALiveChangeRemovedItsLastRow', () => {
    const apply = createShareListUpdater()
    const listed = page([alex, robin], true)
    const withoutLast = {
      ...listed,
      edges: apply(listed, removedFromList(robin.node.id)),
    }

    const edges = apply(withoutLast, middle)

    expect(edges).toEqual([alex, middle])
  })

  it('shouldRetainEachPageBoundaryWhenChangesReplayAgainstAnotherPage', () => {
    const apply = createShareListUpdater()
    const listed = page([alex, robin], true)
    const withoutLast = { ...listed, edges: apply(listed, removedFromList(robin.node.id)) }
    apply(page([middle]), removedFromList(robin.node.id))

    const edges = apply(withoutLast, middle)

    expect(edges).toEqual([alex, middle])
  })

  it('shouldExpandTheBoundaryWhenTheNextPageLoads', () => {
    const apply = createShareListUpdater()
    expect(apply(page([alex], true), middle)).toEqual([alex])

    const edges = apply(page([alex, robin], true), middle)

    expect(edges).toEqual([alex, middle, robin])
  })

  it('shouldAllowEveryServerPositionWhenTheFinalPageHasLoaded', () => {
    const apply = createShareListUpdater()
    expect(apply(page([alex], true), robin)).toEqual([alex])

    const edges = apply(page([alex]), robin)

    expect(edges).toEqual([alex, robin])
  })

  it('shouldWaitForAPageBoundaryWhenNoLoadedRowSuppliesOne', () => {
    const apply = createShareListUpdater()

    const edges = apply(page([], true), robin)

    expect(edges).toEqual([])
  })
})
