import { Button, Center, Loader } from '@mantine/core'
import { useApolloClient, useMutation, useQuery } from '@apollo/client/react'
import { useEffect, useRef, useState, type Ref, type RefObject } from 'react'
import {
  EndProfileShareDocument,
  RevokeDeviceRegistrationDocument,
  SharedWithHouseholdDocument,
  VisitorDevicesDocument,
  type MeQuery,
  type SharedProfileFieldsFragment,
  type SharedWithHouseholdQuery,
  type VisitorDevicesQuery,
} from '../graphql/generated/graphql'
import { useLiveList } from '../graphql/liveList'
import { readQueriesAgain } from '../graphql/readAgain'
import { requestFailureMessage } from '../graphql/requestErrors'
import { refusalsIn } from '../graphql/userErrors'
import settingsStyles from '../styles/settings.module.css'
import { ConfirmDialog } from '../ui/ConfirmDialog'
import { DestructiveButton } from '../ui/DestructiveButton'
import { EmptyState } from '../ui/EmptyState'
import { FailurePanel, FailureRow } from '../ui/Failure'
import { Icon } from '../ui/Icon'
import { PageNotice } from '../ui/PageNotice'
import { profileColor } from '../ui/ProfileTile'
import { useFocusFallback } from '../ui/useFocusFallback'
import { usePageNotice } from '../ui/usePageNotice'
import styles from './Sharing.module.css'
import { ShareCard } from './ShareCard'
import { profileFacts } from './shareText'
import {
  createShareListUpdater,
  placedShare,
  placedShareId,
  type PlacedShare,
  type ShareChange,
} from './shareLists'
import { SharingSection } from './SharingSection'
import { useConfirmedChange } from './useConfirmedChange'
import { readMeAgain, useMe } from './useMe'
import { useShareChanges } from './useShareChanges'

type ListedShare = SharedWithHouseholdQuery['householdShares']['edges'][number]['node']
/** A share as the page lists it: one whose Profile the server names. */
type VisitingProfileShare = ListedShare & { profile: SharedProfileFieldsFragment }
type VisitorTv = VisitorDevicesQuery['householdDevices']['edges'][number]['node']
type Household = MeQuery['me']['household']
type Announce = (notice: string) => void
/** Where focus that a change takes away from a row returns to the page's heading. */
type LiveList = Ref<HTMLUListElement>
type PageHeading = RefObject<HTMLHeadingElement | null>

const DAY = new Intl.DateTimeFormat('en', { dateStyle: 'medium' })

/**
 * What other Households bring into the Account's Household: the Profiles shared with it, which its
 * admins may stop sharing, and the TVs that visitors linked here, which its admins may unlink.
 */
export function SharedWithUsScreen() {
  const { data } = useMe()
  const { notice, count, heading, announce, dismiss } = usePageNotice()
  const liveList = useFocusFallback(heading)

  return (
    <>
      <div className={settingsStyles.pageHeading}>
        <h1 ref={heading} tabIndex={-1}>
          Shared with {data?.me.household.name ?? 'your Household'}
        </h1>
      </div>
      <PageNotice count={count} onDismiss={dismiss}>
        {notice}
      </PageNotice>
      <SharedWithUsContent announce={announce} liveList={liveList} heading={heading} />
    </>
  )
}

function SharedWithUsContent({
  announce,
  liveList,
  heading,
}: Readonly<{ announce: Announce; liveList: LiveList; heading: PageHeading }>) {
  const me = useMe()

  if (me.loading && !me.data) {
    return <ListLoading label="Loading what is shared with your Household" />
  }
  if (me.error || !me.data) {
    return (
      <ListUnavailable
        error={me.error}
        onRetry={me.refetch}
        fallback="Couldn't load what is shared with your Household."
      />
    )
  }
  const { household } = me.data.me
  return (
    <div className={settingsStyles.formPanel} data-testid="shared-with-us">
      <SharedProfiles
        household={household}
        announce={announce}
        liveList={liveList}
        heading={heading}
      />
      <VisitorTvs household={household} announce={announce} liveList={liveList} heading={heading} />
    </div>
  )
}

function SharedProfiles({
  household,
  announce,
  liveList,
  heading,
}: Readonly<{
  household: Household
  announce: Announce
  liveList: LiveList
  heading: PageHeading
}>) {
  const client = useApolloClient()
  const variables = { householdId: household.id }
  const [applyChange] = useState(createShareListUpdater)
  const liveShares = useLiveList({
    query: SharedWithHouseholdDocument,
    variables,
    keyOf: placedShareId,
    apply: (data, placed: PlacedShare) => {
      const edges = applyChange(data.householdShares, placed)
      return { ...data, householdShares: { ...data.householdShares, edges } }
    },
  })
  // The shares of Personal Profiles the page has listed. A change that ends one carries no
  // Profile, and a read may already have taken it out of the list, so the page remembers them.
  const personalShares = useRef(new Set<string>())
  // The end of someone's Personal Profile's share unlinks the TVs that person linked here, and a
  // member who becomes a visitor keeps theirs.
  const readTheTvsAgain = () => void readQueriesAgain(client, [VisitorDevicesDocument])
  useShareChanges((change) => {
    const data = client.cache.readQuery({ query: SharedWithHouseholdDocument, variables })
    const prior = data?.householdShares.edges.find((edge) => edge.node.id === change.shareId)?.node
    // A cache read can complete before the page draws it.
    rememberPersonalShares(personalShares.current, data?.householdShares.edges)
    const placed = placedShare(change, change.visitingProfilesPlacement, variables)
    if (placed) liveShares.receive(placed)
    if (!placed || !mayHoldTvs(change.share, household.id)) return
    const left = placed.__typename === 'RemovedFromList'
    const wasPersonal = left && personalShares.current.delete(change.shareId)
    // An ended share hides its Profile facts, so an unseen one may have unlinked visitor TVs too.
    const profile = prior?.profile ?? profileOf(change.share)
    if (wasPersonal || profile?.personalProfile !== false) readTheTvsAgain()
  })
  // Shares start and end elsewhere, so a visit shows only the server's answer.
  const query = useQuery(SharedWithHouseholdDocument, {
    variables,
    fetchPolicy: 'network-only',
    context: liveShares.context,
  })
  const [end] = useMutation(EndProfileShareDocument)
  const readAgain = () => query.refetch().catch(() => undefined)
  const listed = query.data?.householdShares.edges
  // A share leaves the list with the answer that ends it, as the query would leave it out.
  const active = listed?.map((edge) => edge.node).filter((share) => share.status === 'ACTIVE')
  const ending = useConfirmedChange<VisitingProfileShare>({
    send: async (share) => {
      try {
        const { data } = await end({ variables: { input: { shareId: share.id } } })
        return refusalsIn(data?.endProfileShare)
      } finally {
        readMeAgain(client)
      }
    },
    // Ending the share of someone's Personal Profile also unlinks the TVs that person linked here.
    listsToReadAgain: [SharedWithHouseholdDocument, VisitorDevicesDocument],
    onDone: (share) =>
      announce(`You stopped sharing ${share.profile.name}'s Profile with ${household.name}.`),
    listed: query.error ? undefined : active,
    hasMore: query.data?.householdShares.pageInfo.hasNextPage ?? false,
    onGone: (share) =>
      announce(`${share.profile.name}'s Profile is no longer shared with ${household.name}.`),
    heading,
  })

  useEffect(() => rememberPersonalShares(personalShares.current, listed), [listed])

  const title = `Profiles shared with ${household.name}`
  if (query.loading && !query.data) {
    return (
      <SharingSection inPanel title={title} failure={null}>
        <ListLoading label="Loading shared Profiles" />
      </SharingSection>
    )
  }
  if (query.error || !query.data || !active) {
    return (
      <SharingSection inPanel title={title} failure={null}>
        <FailureRow onRetry={readAgain}>
          {requestFailureMessage(
            query.error,
            `Couldn't load the Profiles shared with ${household.name}.`,
          )}
        </FailureRow>
      </SharingSection>
    )
  }

  const shares = active.filter(namesItsProfile)

  return (
    <SharingSection inPanel title={title} failure={ending.pending ? null : ending.refusal}>
      {shares.length === 0 && !query.data.householdShares.pageInfo.hasNextPage && (
        <EmptyState icon="visitors">
          No Profile from another Household is shared with {household.name}.
        </EmptyState>
      )}
      <ul ref={liveList} className={styles.rows}>
        {shares.map((share) => (
          <ShareCard
            key={share.id}
            name={share.profile.name}
            markColor={profileColor(share.profile.id)}
            facts={profileFacts(
              share.profile,
              share.requestedByDisplayName && `Shared by ${share.requestedByDisplayName}`,
            )}
          >
            {/* Account membership keeps this share, and the server refuses to end it. */}
            {!share.requiredByAccountMembership && (
              <DestructiveButton
                aria-label={`Stop sharing ${share.profile.name}'s Profile`}
                disabled={ending.sending}
                onClick={() => ending.ask(share)}
              >
                Stop sharing
              </DestructiveButton>
            )}
          </ShareCard>
        ))}
      </ul>
      <MoreRows
        pageInfo={query.data.householdShares.pageInfo}
        label="Load more Profiles"
        failureMessage="Couldn't load more Profiles."
        disabled={query.loading || ending.sending}
        read={(after) =>
          query.fetchMore({
            variables: { after },
            updateQuery: (previous, { fetchMoreResult }) => ({
              ...previous,
              householdShares: appendPage(previous.householdShares, {
                after,
                page: fetchMoreResult.householdShares,
              }),
            }),
          })
        }
      />
      <ConfirmDialog
        opened={ending.pending !== null}
        title={
          ending.pending
            ? `Stop sharing ${ending.pending.profile.name}'s Profile with ${household.name}?`
            : ''
        }
        body={ending.pending ? endConsequence(ending.pending.profile, household.name) : ''}
        confirmLabel="Stop sharing"
        destructive
        icon={null}
        pending={ending.sending}
        disabled={ending.changing}
        error={ending.refusal}
        onClose={ending.close}
        onConfirm={ending.confirmPending}
      />
    </SharingSection>
  )
}

function VisitorTvs({
  household,
  announce,
  liveList,
  heading,
}: Readonly<{
  household: Household
  announce: Announce
  liveList: LiveList
  heading: PageHeading
}>) {
  // Visitors link TVs elsewhere, so a visit shows only the server's answer.
  const query = useQuery(VisitorDevicesDocument, {
    variables: { householdId: household.id },
    fetchPolicy: 'network-only',
  })
  const [revoke] = useMutation(RevokeDeviceRegistrationDocument)
  // The answer to Unlink names only the TV, so the page itself leaves out each TV that it unlinked.
  const [unlinked, setUnlinked] = useState<ReadonlySet<string>>(() => new Set())
  const readAgain = () => query.refetch().catch(() => undefined)
  const tvs = query.data?.householdDevices.edges
    .map((edge) => edge.node)
    .filter((tv) => !unlinked.has(tv.id))
  const unlinking = useConfirmedChange<VisitorTv>({
    send: async (tv) =>
      refusalsIn(
        (await revoke({ variables: { input: { registrationId: tv.id } } })).data
          ?.revokeDeviceRegistration,
      ),
    listsToReadAgain: [VisitorDevicesDocument],
    onDone: (tv) => {
      setUnlinked((ids) => new Set(ids).add(tv.id))
      announce(`${tv.displayName} unlinked.`)
    },
    listed: query.error ? undefined : tvs,
    hasMore: query.data?.householdDevices.pageInfo.hasNextPage ?? false,
    onGone: (tv) => announce(`${tv.displayName} is no longer linked to ${household.name}.`),
    heading,
  })

  const title = 'TVs linked by visitors'
  if (query.loading && !query.data) {
    return (
      <SharingSection inPanel title={title} failure={null}>
        <ListLoading label="Loading linked TVs" />
      </SharingSection>
    )
  }
  if (query.error || !query.data || !tvs) {
    return (
      <SharingSection inPanel title={title} failure={null}>
        <FailureRow onRetry={readAgain}>
          {requestFailureMessage(query.error, `Couldn't load the TVs linked to ${household.name}.`)}
        </FailureRow>
      </SharingSection>
    )
  }

  return (
    <SharingSection inPanel title={title} failure={unlinking.pending ? null : unlinking.refusal}>
      {tvs.length === 0 && !query.data.householdDevices.pageInfo.hasNextPage && (
        <EmptyState icon="series">No visitor has linked a TV to {household.name}.</EmptyState>
      )}
      <ul ref={liveList} className={styles.rows}>
        {tvs.map((tv) => (
          <ShareCard
            key={tv.id}
            name={tv.displayName}
            mark={<Icon name="series" size={24} />}
            facts={[
              tv.authorizingAccountDisplayName
                ? `Linked by ${tv.authorizingAccountDisplayName}`
                : 'Linked by a deleted Account',
              DAY.format(new Date(tv.pairedAt)),
            ]}
          >
            <DestructiveButton
              aria-label={`Unlink ${tv.displayName}`}
              disabled={unlinking.sending}
              onClick={() => unlinking.ask(tv)}
            >
              Unlink
            </DestructiveButton>
          </ShareCard>
        ))}
      </ul>
      <MoreRows
        pageInfo={query.data.householdDevices.pageInfo}
        label="Load more TVs"
        failureMessage="Couldn't load more TVs."
        disabled={query.loading || unlinking.sending}
        read={(after) =>
          query.fetchMore({
            variables: { after },
            updateQuery: (previous, { fetchMoreResult }) => ({
              ...previous,
              householdDevices: appendPage(previous.householdDevices, {
                after,
                page: fetchMoreResult.householdDevices,
              }),
            }),
          })
        }
      />
      <ConfirmDialog
        opened={unlinking.pending !== null}
        title={unlinking.pending ? `Unlink ${unlinking.pending.displayName}?` : ''}
        body={
          unlinking.pending
            ? `${unlinking.pending.displayName} is signed out of ${household.name}. It must be linked again before it can be used there.`
            : ''
        }
        confirmLabel="Unlink"
        destructive
        icon={null}
        pending={unlinking.sending}
        disabled={unlinking.changing}
        error={unlinking.refusal}
        onClose={unlinking.close}
        onConfirm={unlinking.confirmPending}
      />
    </SharingSection>
  )
}

function appendPage<
  Connection extends {
    edges: { node: { id: string } }[]
    pageInfo: { endCursor?: string | null }
  },
>(previous: Connection, { after, page }: { after: string; page: Connection }): Connection {
  if (previous.pageInfo.endCursor !== after) return previous
  const edges = new Map(previous.edges.map((edge) => [edge.node.id, edge]))
  for (const edge of page.edges) edges.set(edge.node.id, edge)
  return { ...page, edges: [...edges.values()] }
}

function MoreRows({
  pageInfo,
  label,
  failureMessage,
  disabled,
  read,
}: Readonly<{
  pageInfo: { hasNextPage: boolean; endCursor?: string | null }
  label: string
  failureMessage: string
  disabled: boolean
  read: (after: string) => Promise<unknown>
}>) {
  const [sending, setSending] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const after = pageInfo.endCursor
  if (!pageInfo.hasNextPage || !after) return null

  async function load() {
    setSending(true)
    setFailure(null)
    try {
      await read(after!)
    } catch (error) {
      setFailure(requestFailureMessage(error, failureMessage))
    } finally {
      setSending(false)
    }
  }

  return (
    <>
      {failure && <p role="alert">{failure}</p>}
      <Button variant="default" disabled={disabled} loading={sending} onClick={() => void load()}>
        {label}
      </Button>
    </>
  )
}

/** What ending the share stops, as the server does it for this Profile. */
function endConsequence(profile: SharedProfileFieldsFragment, household: string): string {
  const stops = `${profile.name}'s Profile stops being available in ${household}, and anyone using it there returns to the Profile picker.`
  if (!profile.personalProfile) return stops
  return `${stops} This is someone's Personal Profile, so that person can no longer use ${household}, and the TVs they linked there are unlinked.`
}

function rememberPersonalShares(
  remembered: Set<string>,
  edges: readonly { node: ListedShare }[] = [],
): void {
  for (const { node } of edges) {
    if (node.profile?.personalProfile) remembered.add(node.id)
  }
}

/** Whether the share is or was active here: nobody links a TV by a request. Unknown when unread. */
function mayHoldTvs(share: ShareChange['share'], householdId: string): boolean {
  if (share?.__typename !== 'ProfileShare') return true
  const available = share.status === 'ACTIVE' || share.status === 'ENDED'
  return available && share.householdId === householdId
}

function profileOf(share: ShareChange['share']) {
  return share?.__typename === 'ProfileShare' ? share.profile : null
}

function namesItsProfile(share: ListedShare): share is VisitingProfileShare {
  return share.profile !== null
}

function ListLoading({ label }: Readonly<{ label: string }>) {
  return (
    <Center h={120}>
      <Loader role="status" aria-label={label} />
    </Center>
  )
}

function ListUnavailable({
  error,
  onRetry,
  fallback,
}: Readonly<{ error: unknown; onRetry: () => unknown; fallback: string }>) {
  return <FailurePanel onRetry={onRetry}>{requestFailureMessage(error, fallback)}</FailurePanel>
}
