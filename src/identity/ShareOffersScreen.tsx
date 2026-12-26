import { Button, Center, Loader } from '@mantine/core'
import { useApolloClient, useMutation } from '@apollo/client/react'
import { useEffect, useEffectEvent, useRef, useState, type Ref, type RefObject } from 'react'
import {
  AcceptProfileShareDocument,
  RejectProfileShareDocument,
  ShareOffersDocument,
  type MeQuery,
} from '../graphql/generated/graphql'
import { readQueriesAgain, refetchAfterReadsInFlight } from '../graphql/readAgain'
import { refusalOfFailure, requestFailureMessage, type Refusal } from '../graphql/requestErrors'
import { refusalsIn, userErrorMessage, type UserErrorLike } from '../graphql/userErrors'
import settingsStyles from '../styles/settings.module.css'
import { ConfirmDialog } from '../ui/ConfirmDialog'
import { DestructiveButton } from '../ui/DestructiveButton'
import { FailurePanel } from '../ui/Failure'
import { Icon } from '../ui/Icon'
import { PageNotice } from '../ui/PageNotice'
import { useFocusFallback } from '../ui/useFocusFallback'
import { usePageNotice } from '../ui/usePageNotice'
import styles from './Sharing.module.css'
import { statusAt } from './shareLists'
import { ShareRequest } from './ShareRequest'
import { UPDATE_FAILED_MESSAGE } from './shareText'
import { readMeAgain, useMe } from './useMe'
import { useNow } from './useNow'
import { useWaitingOffers, type PendingOffer } from './useWaitingOffers'

type Household = MeQuery['me']['household']
type Decision = 'accept' | 'decline'

const NO_LONGER_WAITING = 'That request is no longer pending.'

/** The offers of Profiles to the Account's Household, which its admins accept or decline. */
export function ShareOffersScreen() {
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
      <ShareOffersContent onDecided={announce} liveList={liveList} heading={heading} />
    </>
  )
}

function ShareOffersContent({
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
    return <ShareOffersLoading />
  }
  if (me.error || !me.data) {
    return <ShareOffersUnavailable error={me.error} onRetry={me.refetch} />
  }
  return (
    <HouseholdOffers
      household={me.data.me.household}
      onDecided={onDecided}
      liveList={liveList}
      heading={heading}
    />
  )
}

function HouseholdOffers({
  household,
  onDecided,
  liveList,
  heading,
}: Readonly<{
  household: Household
  onDecided: (notice: string) => void
  /** The container of the offers, where focus that a change takes away returns to the heading. */
  liveList: Ref<HTMLDivElement>
  /** Takes focus when a refused decline closes because its offer, and so its button, is gone. */
  heading: RefObject<HTMLElement | null>
}>) {
  // Offers arrive, expire and are withdrawn elsewhere, so a visit shows only the server's answer.
  const { query, offers } = useWaitingOffers(
    { householdId: household.id },
    { fetchPolicy: 'network-only' },
  )
  const client = useApolloClient()
  const [accept] = useMutation(AcceptProfileShareDocument)
  const [decline] = useMutation(RejectProfileShareDocument)
  // The offer whose decline waits for the admin's confirmation. The confirmation shows the offer as
  // the latest read lists it, and closes when that read no longer lists the offer.
  const [declining, setDeclining] = useState<PendingOffer | null>(null)
  // The offer whose decision is on its way; no other decision starts until it lands.
  const [deciding, setDeciding] = useState<string | null>(null)
  // Whether a decision, or the read of the offers that follows it, is on its way. No other decision
  // is sent until that read answers: a read sent before one decision could otherwise answer after a
  // second decision and bring back the second offer.
  const [changing, setChanging] = useState(false)
  const [refusal, setRefusal] = useState<(Refusal & { offerId: string }) | null>(null)
  /** The Accept that the admin pressed, until its decision and the read after it are over. */
  const pressed = useRef<HTMLButtonElement | null>(null)

  // Accept works again after a refusal, and takes back the focus that it gave up, unless the admin
  // has moved on. An Accept whose offer is gone leaves the focus to the page's heading.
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
   * and above the offers otherwise. Either way the offers are then read again.
   */
  async function decide(offer: PendingOffer, decision: Decision) {
    setRefusal(null)
    setDeciding(offer.id)
    setChanging(true)
    try {
      const answered = await sendAndSettle(offer, decision)
      setDeciding(null)
      if (decision === 'accept') readMeAgain(client)
      // A refused offer may have been decided or withdrawn elsewhere, so the list is read again. The
      // server may also have taken a decision whose answer was lost. In an outage, a failed read would
      // take the offers off the page, so that read keeps them.
      await (answered ? readAgain() : readQueriesAgain(client, [ShareOffersDocument]))
    } finally {
      setChanging(false)
    }
  }

  /** Settles the decision by the server's answer; false when the request got no answer. */
  async function sendAndSettle(offer: PendingOffer, decision: Decision): Promise<boolean> {
    try {
      const { errors, status } = await send(offer, decision)
      if (errors.length > 0) {
        const words = errors.map(userErrorMessage).join(' ')
        setRefusal({ offerId: offer.id, words, byServer: true })
        return true
      }
      setDeclining(null)
      // An offer whose time ran out as the decision arrived is over, whatever the admin chose.
      if (status === 'EXPIRED') {
        onDecided(NO_LONGER_WAITING)
        return true
      }
      onDecided(
        decision === 'accept'
          ? `${offeredProfile(offer)} is now shared with ${household.name}.`
          : `You declined the request to share ${offeredProfile(offer)}.`,
      )
      return true
    } catch (error) {
      setRefusal({ offerId: offer.id, ...refusalOfFailure(error, UPDATE_FAILED_MESSAGE) })
      return false
    }
  }

  async function send(offer: PendingOffer, decision: Decision) {
    const variables = { input: { shareId: offer.id } }
    const payload =
      decision === 'accept'
        ? (await accept({ variables })).data?.acceptProfileShare
        : (await decline({ variables })).data?.rejectProfileShare
    return { errors: refusalsIn<UserErrorLike>(payload), status: payload?.share?.status }
  }

  // Ending the share later is easy, so accepting asks nothing.
  function acceptNow(offer: PendingOffer, button: HTMLButtonElement) {
    // A decline that the server refused can still wait here for an offer that is gone.
    setDeclining(null)
    // Browsers differ in where the focus goes when its button is disabled, so the button lets go.
    button.blur()
    pressed.current = button
    void decide(offer, 'accept')
  }

  function askToDecline(offer: PendingOffer) {
    setRefusal(null)
    setDeclining(offer)
  }

  const now = useNow([declining?.expiresAt ?? null])
  // While the list goes on past what it shows, an offer that is missing from it can still wait,
  // until its time runs out.
  const mayWaitFurtherDown =
    (query.data?.householdShares.pageInfo.hasNextPage ?? false) &&
    (declining === null || statusAt(declining, now) === 'PENDING')
  const confirming =
    offers.find((offer) => offer.id === declining?.id) ?? (mayWaitFurtherDown ? declining : null)
  // An offer that leaves the list while its confirmation is open, or after the answer to a decision
  // was lost, is no longer the admin's to decide, so the page says so. An offer that leaves while
  // their own decision is on its way, or after the server refused it, is that decision's to report.
  const open = declining?.id ?? refusal?.offerId ?? null
  const gone =
    open !== null &&
    deciding === null &&
    !refusal?.byServer &&
    query.data !== undefined &&
    !query.error &&
    !mayWaitFurtherDown &&
    !offers.some((offer) => offer.id === open)
  // The last offer that left the list so, until the page says it.
  const [left, setLeft] = useState<{ offerId: string } | null>(null)
  if (gone) {
    setLeft({ offerId: open })
    setDeclining(null)
    setRefusal(null)
  }
  const sayGone = useEffectEvent(() => onDecided(NO_LONGER_WAITING))

  useEffect(() => {
    if (left) sayGone()
  }, [left])

  const refusedAndGone = declining !== null && confirming === null && refusal !== null
  useEffect(() => {
    if (refusedAndGone) heading.current?.focus()
  }, [refusedAndGone, heading])

  if (query.loading && !query.data) {
    return <ShareOffersLoading />
  }
  if (query.error || !query.data) {
    return <ShareOffersUnavailable error={query.error} onRetry={readAgain} />
  }

  return (
    <>
      {refusal && !confirming && (
        <p className={styles.refusal} role="alert">
          {refusal.words}
        </p>
      )}
      <div ref={liveList}>
        {offers.length === 0 ? (
          <div
            className={`${settingsStyles.formPanel} ${styles.empty}`}
            data-testid="no-share-requests"
          >
            <Icon name="share-offers" size={32} />
            <p>No pending share requests.</p>
          </div>
        ) : (
          <div className={`${settingsStyles.formPanel} ${styles.section}`}>
            <ul className={styles.rows}>
              {offers.map((offer) => (
                <ShareRequest
                  key={offer.id}
                  name={offer.profile.name}
                  facts={factsOf(offer)}
                  expiresAt={offer.expiresAt}
                >
                  <span className={styles.actions}>
                    <Button
                      variant="filled"
                      aria-label={`Accept ${offeredProfile(offer)}`}
                      disabled={changing}
                      onClick={(event) => acceptNow(offer, event.currentTarget)}
                    >
                      Accept
                    </Button>
                    <DestructiveButton
                      inverted
                      aria-label={`Decline ${offeredProfile(offer)}`}
                      disabled={deciding !== null}
                      onClick={() => askToDecline(offer)}
                    >
                      Decline
                    </DestructiveButton>
                  </span>
                </ShareRequest>
              ))}
            </ul>
          </div>
        )}
      </div>
      {/* A declined offer spent its share code, which stays spent: asking again takes a new one. */}
      <ConfirmDialog
        opened={confirming !== null}
        title={confirming ? `Decline ${offeredProfile(confirming)}?` : ''}
        body={`Whoever asked needs a new share code from ${household.name} to ask again.`}
        confirmLabel="Decline"
        destructive
        icon={null}
        pending={confirming !== null && deciding === confirming.id}
        disabled={changing}
        error={refusal?.words}
        onClose={() => {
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

function factsOf({ offeredByDisplayName, profile }: PendingOffer): string[] {
  return [
    ...(offeredByDisplayName ? [`Requested by ${offeredByDisplayName}`] : []),
    ...(profile.personalProfile ? ['Personal Profile'] : []),
    ...(profile.restricted ? ['Restricted'] : []),
  ]
}

function offeredProfile(offer: PendingOffer): string {
  return `${offer.profile.name}'s Profile`
}

function ShareOffersLoading() {
  return (
    <Center h={200}>
      <Loader role="status" aria-label="Loading pending share requests" />
    </Center>
  )
}

function ShareOffersUnavailable({
  error,
  onRetry,
}: Readonly<{ error: unknown; onRetry: () => unknown }>) {
  return (
    <FailurePanel onRetry={onRetry}>
      {requestFailureMessage(error, "Couldn't load pending share requests.")}
    </FailurePanel>
  )
}
