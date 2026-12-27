import { Button, Center, Loader } from '@mantine/core'
import { useApolloClient, useMutation } from '@apollo/client/react'
import { useEffect, useEffectEvent, useRef, useState, type Ref, type RefObject } from 'react'
import {
  AcceptProfileShareDocument,
  DeclineProfileShareDocument,
  PendingShareRequestsDocument,
  type MeQuery,
} from '../graphql/generated/graphql'
import { readQueriesAgain, refetchAfterReadsInFlight } from '../graphql/readAgain'
import { refusalOfFailure, requestFailureMessage, type Refusal } from '../graphql/requestErrors'
import { refusalsIn, userErrorMessage, type UserErrorLike } from '../graphql/userErrors'
import settingsStyles from '../styles/settings.module.css'
import { ConfirmDialog } from '../ui/ConfirmDialog'
import { DestructiveButton } from '../ui/DestructiveButton'
import { EmptyState } from '../ui/EmptyState'
import { FailurePanel } from '../ui/Failure'
import { PageNotice } from '../ui/PageNotice'
import { useFocusFallback } from '../ui/useFocusFallback'
import { usePageNotice } from '../ui/usePageNotice'
import styles from './Sharing.module.css'
import { ShareCard } from './ShareCard'
import { statusAt } from './shareLists'
import { profileFacts, UPDATE_FAILED_MESSAGE } from './shareText'
import { readMeAgain, useMe } from './useMe'
import { useNow } from './useNow'
import { usePendingShareRequests, type PendingShareRequest } from './usePendingShareRequests'

type Household = MeQuery['me']['household']
type Decision = 'accept' | 'decline'

const NO_LONGER_WAITING = 'That request is no longer pending.'
/** The refusals of a decision about a share request that is over, or that is gone for this admin. */
const SAYS_IT_IS_OVER = new Set<string | undefined>([
  'ShareNotFoundError',
  'ShareRequestNotPendingError',
  'ShareRequestInvalidatedError',
])

/** The share requests to the Account's Household, which its admins accept or decline. */
export function PendingShareRequestsScreen() {
  const { notice, count, heading, announce, dismiss } = usePageNotice()
  const liveList = useFocusFallback(heading)

  return (
    <>
      <div className={settingsStyles.pageHeading}>
        <h1 ref={heading} tabIndex={-1}>
          Pending share requests
        </h1>
      </div>
      <PageNotice count={count} onDismiss={dismiss}>
        {notice}
      </PageNotice>
      <PendingShareRequestsContent onDecided={announce} liveList={liveList} heading={heading} />
    </>
  )
}

function PendingShareRequestsContent({
  onDecided,
  liveList,
  heading,
}: Readonly<{
  onDecided: (notice: string) => void
  liveList: Ref<HTMLDivElement>
  heading: RefObject<HTMLElement | null>
}>) {
  const me = useMe()

  if (me.loading && !me.data) {
    return <PendingShareRequestsLoading />
  }
  if (me.error || !me.data) {
    return <PendingShareRequestsUnavailable error={me.error} onRetry={me.refetch} />
  }
  return (
    <HouseholdShareRequests
      household={me.data.me.household}
      onDecided={onDecided}
      liveList={liveList}
      heading={heading}
    />
  )
}

function HouseholdShareRequests({
  household,
  onDecided,
  liveList,
  heading,
}: Readonly<{
  household: Household
  onDecided: (notice: string) => void
  /** The list's container, where focus that a change takes away returns to the heading. */
  liveList: Ref<HTMLDivElement>
  /** Takes focus when a refused decline closes because its share request and button are gone. */
  heading: RefObject<HTMLElement | null>
}>) {
  // Share requests arrive and end elsewhere, so a visit shows only the server's answer.
  const { query, shareRequests, over, noteOver } = usePendingShareRequests(
    { householdId: household.id },
    { fetchPolicy: 'network-only' },
  )
  const client = useApolloClient()
  const [accept] = useMutation(AcceptProfileShareDocument)
  const [decline] = useMutation(DeclineProfileShareDocument)
  // The share request whose decline waits for the admin's confirmation. The confirmation shows it
  // as the latest read lists it, and closes once it can no longer be pending.
  const [declining, setDeclining] = useState<PendingShareRequest | null>(null)
  // The share request whose decision is on its way; no other decision starts until it lands.
  const [deciding, setDeciding] = useState<string | null>(null)
  // Whether a decision, or the read of the list that follows it, is on its way. No other decision
  // is sent until that read answers: a read sent before one decision could otherwise answer after a
  // second decision and bring back the second share request.
  const [changing, setChanging] = useState(false)
  const [refusal, setRefusal] = useState<(Refusal & { shareRequest: PendingShareRequest }) | null>(
    null,
  )
  /** The Accept that the admin pressed, until its decision and the read after it are over. */
  const pressed = useRef<HTMLButtonElement | null>(null)

  // Accept works again after a refusal, and takes back the focus that it gave up, unless the admin
  // has moved on. An Accept whose share request is gone leaves the focus to the page's heading.
  useEffect(() => {
    if (changing) return
    if (document.activeElement === document.body) pressed.current?.focus()
    pressed.current = null
  }, [changing])

  // The query keeps a failed read, and the page shows it in place of the list. Rejecting here
  // would report the decision that the read follows as failed.
  const readAgain = () => refetchAfterReadsInFlight(query.observable).catch(() => undefined)

  /**
   * Sends the decision. A refusal shows the server's words, in the confirmation while one is open
   * and above the list otherwise. Either way the list is then read again.
   */
  async function decide(shareRequest: PendingShareRequest, decision: Decision) {
    setRefusal(null)
    setDeciding(shareRequest.id)
    setChanging(true)
    try {
      const answered = await sendAndSettle(shareRequest, decision)
      setDeciding(null)
      if (decision === 'accept') readMeAgain(client)
      // The list is read again: after a refusal, others may have decided or canceled the share
      // request, and the server may have taken a decision whose answer was lost. When no answer
      // came, a failed read keeps the list on the page.
      await (answered ? readAgain() : readQueriesAgain(client, [PendingShareRequestsDocument]))
    } finally {
      setChanging(false)
    }
  }

  /** Settles the decision by the server's answer; false when the request got no answer. */
  async function sendAndSettle(
    shareRequest: PendingShareRequest,
    decision: Decision,
  ): Promise<boolean> {
    try {
      const { errors, status } = await send(shareRequest, decision)
      if (errors.length > 0) {
        const words = errors.map(userErrorMessage).join(' ')
        if (errors.some(({ __typename }) => SAYS_IT_IS_OVER.has(__typename)))
          noteOver(shareRequest.id)
        setRefusal({ shareRequest, words, byServer: true })
        return true
      }
      setDeclining(null)
      // A share request that ran out as the decision arrived is over, whatever the admin chose.
      if (status === 'EXPIRED') {
        onDecided(NO_LONGER_WAITING)
        return true
      }
      onDecided(
        decision === 'accept'
          ? `${requestedProfile(shareRequest)} is now shared with ${household.name}.`
          : `You declined the request to share ${requestedProfile(shareRequest)}.`,
      )
      return true
    } catch (error) {
      const failure = refusalOfFailure(error, UPDATE_FAILED_MESSAGE)
      setRefusal({ shareRequest, ...failure })
      return false
    }
  }

  async function send(shareRequest: PendingShareRequest, decision: Decision) {
    const variables = { input: { shareId: shareRequest.id } }
    const payload =
      decision === 'accept'
        ? (await accept({ variables })).data?.acceptProfileShare
        : (await decline({ variables })).data?.declineProfileShare
    return { errors: refusalsIn<UserErrorLike>(payload), status: payload?.share?.status }
  }

  // Ending the share later is easy, so accepting asks nothing.
  function acceptNow(shareRequest: PendingShareRequest, button: HTMLButtonElement) {
    // Browsers differ in where the focus goes when its button is disabled, so the button lets go.
    button.blur()
    pressed.current = button
    void decide(shareRequest, 'accept')
  }

  function askToDecline(shareRequest: PendingShareRequest) {
    setRefusal(null)
    setDeclining(shareRequest)
  }

  // The share request that the confirmation, or what the page says of the last decision, is about.
  const about = declining ?? refusal?.shareRequest ?? null
  const now = useNow([about?.expiresAt ?? null])
  const listed = shareRequests.some((shareRequest) => shareRequest.id === about?.id)
  // While the list goes on past what it shows, a share request that is missing from it can still
  // wait, until its time runs out or the server says that it is over.
  const mayWaitFurtherDown =
    about !== null &&
    (query.data?.householdShares.pageInfo.hasNextPage ?? false) &&
    statusAt(about, now) === 'PENDING' &&
    !over.has(about.id)
  const confirming =
    shareRequests.find((shareRequest) => shareRequest.id === declining?.id) ??
    (mayWaitFurtherDown ? declining : null)
  const gone =
    about !== null &&
    deciding === null &&
    query.data !== undefined &&
    !query.error &&
    !listed &&
    !mayWaitFurtherDown
  // A share request that leaves the list while its confirmation is open, or after the answer to a
  // decision was lost, is no longer the admin's to decide, so the page says so. After the server
  // refused the decision, its words say it already.
  const refused = refusal?.byServer ?? false
  const [left, setLeft] = useState<{ refused: boolean } | null>(null)
  if (gone && (declining || !refused)) {
    setLeft({ refused })
    setDeclining(null)
    if (!refused) setRefusal(null)
  }
  const sayGone = useEffectEvent(() => onDecided(NO_LONGER_WAITING))

  useEffect(() => {
    if (left?.refused) heading.current?.focus()
    else if (left) sayGone()
  }, [left, heading])

  if (query.loading && !query.data) {
    return <PendingShareRequestsLoading />
  }
  if (query.error || !query.data) {
    return <PendingShareRequestsUnavailable error={query.error} onRetry={readAgain} />
  }

  return (
    <>
      {refusal && !confirming && (
        <p className={styles.refusal} role="alert">
          {refusal.words}
        </p>
      )}
      <div ref={liveList}>
        {shareRequests.length === 0 ? (
          <EmptyState page icon="share-requests">
            No pending share requests.
          </EmptyState>
        ) : (
          <div className={`${settingsStyles.formPanel} ${styles.section}`}>
            <ul className={styles.rows}>
              {shareRequests.map((shareRequest) => (
                <ShareCard
                  key={shareRequest.id}
                  pending
                  name={shareRequest.profile.name}
                  facts={profileFacts(
                    shareRequest.profile,
                    shareRequest.requestedByDisplayName &&
                      `Requested by ${shareRequest.requestedByDisplayName}`,
                  )}
                  expiresAt={shareRequest.expiresAt}
                >
                  <span className={styles.actions}>
                    <Button
                      variant="filled"
                      aria-label={`Accept ${requestedProfile(shareRequest)}`}
                      disabled={changing}
                      onClick={(event) => acceptNow(shareRequest, event.currentTarget)}
                    >
                      Accept
                    </Button>
                    <DestructiveButton
                      inverted
                      aria-label={`Decline ${requestedProfile(shareRequest)}`}
                      disabled={deciding !== null}
                      onClick={() => askToDecline(shareRequest)}
                    >
                      Decline
                    </DestructiveButton>
                  </span>
                </ShareCard>
              ))}
            </ul>
          </div>
        )}
      </div>
      {/* A share code that a share request spent stays spent: asking again takes a new one. */}
      <ConfirmDialog
        opened={confirming !== null}
        title={confirming ? `Decline ${requestedProfile(confirming)}?` : ''}
        body={`Whoever asked needs a new share code from ${household.name} to ask again.`}
        confirmLabel="Decline"
        destructive
        icon={null}
        pending={confirming !== null && deciding === confirming.id}
        disabled={changing}
        error={refusal?.words}
        onClose={() => {
          // The button that asked went with its share request.
          if (!listed) heading.current?.focus()
          setDeclining(null)
          setRefusal(null)
        }}
        onConfirm={() => {
          if (confirming) void decide(confirming, 'decline')
        }}
      />
    </>
  )
}

function requestedProfile(shareRequest: PendingShareRequest): string {
  return `${shareRequest.profile.name}'s Profile`
}

function PendingShareRequestsLoading() {
  return (
    <Center h={200}>
      <Loader role="status" aria-label="Loading pending share requests" />
    </Center>
  )
}

function PendingShareRequestsUnavailable({
  error,
  onRetry,
}: Readonly<{ error: unknown; onRetry: () => unknown }>) {
  return (
    <FailurePanel onRetry={onRetry}>
      {requestFailureMessage(error, "Couldn't load pending share requests.")}
    </FailurePanel>
  )
}
