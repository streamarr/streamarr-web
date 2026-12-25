import { Center, Loader } from '@mantine/core'
import { useQuery } from '@apollo/client/react'
import { useState, type Ref } from 'react'
import {
  ProfileSharesDocument,
  type ProfileShareStatus,
  type ProfileSharesQuery,
} from '../graphql/generated/graphql'
import { useLiveList } from '../graphql/liveList'
import { refetchAfterReadsInFlight } from '../graphql/readAgain'
import { requestFailureMessage, type Refusal } from '../graphql/requestErrors'
import { useLandingNotice } from '../profile/landingNotice'
import { ProfileHeading } from '../profile/ProfileHeading'
import { theProfile, type SettingsProfile } from '../profile/settingsProfile'
import { FailurePanel } from '../ui/Failure'
import { PageNotice } from '../ui/PageNotice'
import { useFocusFallback } from '../ui/useFocusFallback'
import { usePageNotice } from '../ui/usePageNotice'
import { EarlierShares } from './EarlierShares'
import {
  createShareListUpdater,
  placedShare,
  placedShareId,
  statusAt,
  type PlacedShare,
  type ShareChange,
} from './shareLists'
import { useNow } from './useNow'
import { useShareChanges } from './useShareChanges'
import { WhereShared, type Household, type ProfileShareRow } from './WhereShared'

/** Where the Profile is offered or shared now. */
const LIVE_STATUSES: readonly ProfileShareStatus[] = ['PENDING', 'ACTIVE']
/** The offers and shares that are over. */
const OVER_STATUSES: readonly ProfileShareStatus[] = [
  'REJECTED',
  'CANCELED',
  'EXPIRED',
  'INVALIDATED',
  'ENDED',
]

/** Where a Profile is shared, and the way to share it with another Household. */
export function SharingScreen({
  profile,
  ownHousehold,
  onRefused,
}: Readonly<{
  profile: SettingsProfile
  /** The Household that the Account is a member of. */
  ownHousehold: Household
  /** Called when the server refuses a change, as it does once the Account manages the Profile no more. */
  onRefused: () => unknown
}>) {
  const { notice, count, heading, announce, dismiss } = usePageNotice()
  useLandingNotice(announce)
  const liveList = useFocusFallback(heading)

  return (
    <>
      <ProfileHeading profile={profile} headingRef={heading}>
        Sharing {theProfile(profile)}
      </ProfileHeading>
      <PageNotice count={count} onDismiss={dismiss}>
        {notice}
      </PageNotice>
      <ProfileSharing
        profile={profile}
        ownHousehold={ownHousehold}
        onChanged={announce}
        onRefused={onRefused}
        liveList={liveList}
      />
    </>
  )
}

function ProfileSharing({
  profile,
  ownHousehold,
  onChanged,
  onRefused,
  liveList,
}: Readonly<{
  profile: SettingsProfile
  ownHousehold: Household
  onChanged: (notice: string) => void
  onRefused: () => unknown
  liveList: Ref<HTMLUListElement>
}>) {
  const [earlierAsked, setEarlierAsked] = useState(false)
  const [earlierOpen, setEarlierOpen] = useState(false)
  const live = useShareList(profile.id, 'live', false)
  // The offers and shares that are over are read only once the person asks for them.
  const over = useShareList(profile.id, 'earlier', !earlierAsked)
  useShareChanges((change) => {
    live.receive(change)
    over.receive(change)
  })
  const query = live.query
  // A failed read reports through the query's own error. Rejecting here would report the change
  // that the read follows as failed. An offer the person cancels and a share they end move to the
  // earlier ones, so those are read again too once the person has asked for them.
  const readAgain = () =>
    Promise.all(
      [query, ...(earlierAsked ? [over.query] : [])].map((each) =>
        refetchAfterReadsInFlight(each.observable).catch(() => undefined),
      ),
    )
  // A failed read empties `data`, so the last list read stays on screen with the form inside it.
  const data = query.data ?? query.previousData
  // A change on its way, its refusal, and the confirmation that it belongs to outlast the list
  // that a failed read takes off the page, so they are held here and not in the list.
  const [changing, setChanging] = useState<string | null>(null)
  const [rereading, setRereading] = useState(false)
  const [ending, setEnding] = useState<ProfileShareRow | null>(null)
  const [canceling, setCanceling] = useState<ProfileShareRow | null>(null)
  const [refusal, setRefusal] = useState<Refusal | null>(null)
  // An offer whose time runs out is over, as the queries would count it.
  const now = useNow(nodesOf(data).map((share) => share.expiresAt))

  if (query.loading && !data) {
    return <SharingLoading />
  }

  if (!data) {
    return <SharingUnavailable error={query.error} onRetry={readAgain} />
  }

  const current = listedShares(data, profile, now)
  const expired = current.filter((share) => !isLive(share))
  const earlier = [
    ...expired,
    ...nodesOf(over.query.data).filter((share) => !expired.some(({ id }) => id === share.id)),
  ]
  // An open confirmation keeps its row, whose share the lists may no longer hold.
  const confirming = [ending, canceling].filter((share) => share !== null)
  const householdName = householdNamer([...confirming, ...current, ...earlier])
  return (
    <WhereShared
      profile={profile}
      shares={current.filter(isLive)}
      hasMore={data.profileShares.pageInfo.hasNextPage}
      householdName={householdName}
      ownHousehold={ownHousehold}
      readFailure={query.error ? sharingFailureMessage(query.error) : null}
      readAgain={readAgain}
      onChanged={onChanged}
      onRefused={onRefused}
      changing={changing}
      onChangingChange={setChanging}
      rereading={rereading}
      onRereadingChange={setRereading}
      ending={ending}
      onEndingChange={setEnding}
      canceling={canceling}
      onCancelingChange={setCanceling}
      refusal={refusal}
      onRefusalChange={setRefusal}
      liveList={liveList}
      earlier={
        <EarlierShares
          open={earlierOpen}
          onToggle={() => {
            setEarlierAsked(true)
            setEarlierOpen(!earlierOpen)
          }}
          shares={earlier}
          loading={over.query.loading && !over.query.data}
          failure={
            over.query.error
              ? requestFailureMessage(over.query.error, "Couldn't load earlier share requests.")
              : null
          }
          onRetry={() => over.query.refetch()}
          householdName={householdName}
        />
      }
    />
  )
}

// A Personal Profile is always shared with its Account's own Household. That is no news to the
// person themselves, and tells a manager where the Profile belongs. An offer whose time runs out is
// over at `now`, as the query would count it.
function listedShares(
  data: ProfileSharesQuery,
  profile: SettingsProfile,
  now: Date,
): ProfileShareRow[] {
  return nodesOf(data)
    .filter((share) => !(profile.own && share.requiredByAccountMembership))
    .map((share) => ({ ...share, status: statusAt(share, now) }))
}

/**
 * One of the Profile's lists of shares, kept current by the changes the page
 * hands to `receive`, and read only while not skipped.
 */
function useShareList(profileId: string, kind: 'live' | 'earlier', skip: boolean) {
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
  // Offers are accepted, declined and expire elsewhere, so a visit shows only the server's answer.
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

function nodesOf(data: ProfileSharesQuery | undefined): ProfileShareRow[] {
  return data?.profileShares.edges.map((edge) => edge.node) ?? []
}

function isLive(share: ProfileShareRow): boolean {
  return LIVE_STATUSES.includes(share.status)
}

/**
 * Names a Household by the name that its shares carry. Everyone who may read a Profile's shares
 * may read that name, so "another Household" stands only for a share that the server sent without
 * one.
 */
function householdNamer(shares: readonly ProfileShareRow[]): (householdId: string) => string {
  const names = new Map(
    shares.flatMap((share) =>
      share.household ? [[share.household.id, share.household.name]] : [],
    ),
  )
  return (householdId) => names.get(householdId) ?? 'another Household'
}

function SharingLoading() {
  return (
    <Center h={200}>
      <Loader role="status" aria-label="Loading sharing" />
    </Center>
  )
}

function SharingUnavailable({
  error,
  onRetry,
}: Readonly<{ error: unknown; onRetry: () => unknown }>) {
  return <FailurePanel onRetry={onRetry}>{sharingFailureMessage(error)}</FailurePanel>
}

function sharingFailureMessage(error: unknown): string {
  return requestFailureMessage(error, "Couldn't load sharing.")
}
