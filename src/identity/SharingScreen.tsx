import { Center, Loader } from '@mantine/core'
import { useState, type Ref } from 'react'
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
import { useNow } from './useNow'
import { useSentRequest } from './useSentRequest'
import { useShareChanges } from './useShareChanges'
import {
  householdNamer,
  isLive,
  listedShares,
  nodesOf,
  useShareList,
  type ProfileShareRow,
} from './useShareList'
import { WhereShared, type Household } from './WhereShared'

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
  const { notice, count, about, heading, announce, settle, dismiss } = usePageNotice()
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
        onChanged={(words, sentRequest) => announce(words, { about: sentRequest })}
        sentRequest={about}
        onSentRequestSettled={settle}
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
  sentRequest,
  onSentRequestSettled,
  onRefused,
  liveList,
}: Readonly<{
  profile: SettingsProfile
  ownHousehold: Household
  onChanged: (notice: string, sentRequest?: string) => void
  /** The share request that the page's notice is about, while that notice is the last one. */
  sentRequest: string | undefined
  onSentRequestSettled: (shareId: string, words: string) => void
  onRefused: () => unknown
  liveList: Ref<HTMLUListElement>
}>) {
  const [earlierAsked, setEarlierAsked] = useState(false)
  const [earlierOpen, setEarlierOpen] = useState(false)
  const live = useShareList(profile.id, 'live', false)
  // The share requests and shares that are over are read only once the person asks for them.
  const over = useShareList(profile.id, 'earlier', !earlierAsked)
  const query = live.query
  const sent = useSentRequest({
    shareId: sentRequest,
    profileId: profile.id,
    query,
    onSettled: onSentRequestSettled,
  })
  useShareChanges((change) => {
    live.receive(change)
    over.receive(change)
    sent.receive(change)
  })
  // A failed read reports through the query's own error. Rejecting here would report the change
  // that the read follows as failed. A share request the person cancels and a share they end move
  // to the earlier ones, so those are read again too once the person has asked for them.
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
  // A share request whose time runs out is over, as the queries would count it.
  const now = useNow(nodesOf(data).map((share) => share.expiresAt))
  const current = data ? listedShares(data, profile, now) : []

  if (query.loading && !data) {
    return <SharingLoading />
  }

  if (!data) {
    return <SharingUnavailable error={query.error} onRetry={readAgain} />
  }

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
