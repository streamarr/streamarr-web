import { useApolloClient, useMutation } from '@apollo/client/react'
import { useEffect, useEffectEvent, useRef, type ReactNode, type Ref } from 'react'
import {
  CancelProfileShareDocument,
  EndProfileShareDocument,
  type MeQuery,
} from '../graphql/generated/graphql'
import { isForbidden } from '../graphql/errorRouting'
import { refusalOfFailure, type Refusal } from '../graphql/requestErrors'
import { refusalsIn, userErrorMessage, type UserErrorLike } from '../graphql/userErrors'
import { mayShare, theProfile, TheProfile, type SettingsProfile } from '../profile/settingsProfile'
import { ConfirmDialog } from '../ui/ConfirmDialog'
import { DestructiveButton } from '../ui/DestructiveButton'
import { EmptyState } from '../ui/EmptyState'
import { FailureRow } from '../ui/Failure'
import { ShareCard } from './ShareCard'
import { ShareWithAnotherHousehold } from './ShareWithAnotherHousehold'
import { SharingSection } from './SharingSection'
import { statusAt } from './shareLists'
import { UPDATE_FAILED_MESSAGE } from './shareText'
import { readMeAgain } from './useMe'
import { useNow } from './useNow'
import type { ProfileShareRow } from './useShareList'
import styles from './Sharing.module.css'

export type Household = MeQuery['me']['household']

/**
 * The Households that a Profile is shared with or has a pending share request to, the way to share
 * it with another, and, behind a disclosure, the share requests and shares that are over.
 */
export function WhereShared({
  profile,
  shares,
  hasMore,
  householdName,
  ownHousehold,
  readFailure,
  readAgain,
  onChanged,
  onRefused,
  changing,
  onChangingChange,
  rereading,
  onRereadingChange,
  ending,
  onEndingChange,
  canceling,
  onCancelingChange,
  refusal,
  onRefusalChange,
  liveList,
  earlier,
}: Readonly<{
  profile: SettingsProfile
  /** The pending share requests and the active shares. */
  shares: readonly ProfileShareRow[]
  /** Whether the list goes on past `shares`, so that a share missing from them can still be there. */
  hasMore: boolean
  householdName: (householdId: string) => string
  /** The Household that the Account is a member of, where its sessions return. */
  ownHousehold: Household
  /** Why the latest read of `shares` failed, or null when it did not. */
  readFailure: string | null
  readAgain: () => Promise<unknown>
  /** Called with a notice, and with the share request that it is about when it says one was sent. */
  onChanged: (notice: string, sentRequest?: string) => void
  /** Called when the server refuses a change. */
  onRefused: () => unknown
  /** The share whose change is on its way; no other change starts until it lands. */
  changing: string | null
  onChangingChange: (shareId: string | null) => void
  /**
   * Whether a change, or the read of the shares that follows it, is on its way. No confirmation
   * confirms until that read answers: a read sent before one change could otherwise answer after a
   * second change and bring back the second share.
   */
  rereading: boolean
  onRereadingChange: (rereading: boolean) => void
  /** The share whose end waits for the person's confirmation. */
  ending: ProfileShareRow | null
  onEndingChange: (share: ProfileShareRow | null) => void
  /** The share request whose cancel waits for the person's confirmation. */
  canceling: ProfileShareRow | null
  onCancelingChange: (share: ProfileShareRow | null) => void
  /** Why the last change was not made, or may not have been. */
  refusal: Refusal | null
  onRefusalChange: (refusal: Refusal | null) => void
  /** Where focus that a change takes away from a row returns to the page's heading. */
  liveList: Ref<HTMLUListElement>
  /** The share requests and shares that are over, behind their disclosure. */
  earlier: ReactNode
}>) {
  const client = useApolloClient()
  const [cancel] = useMutation(CancelProfileShareDocument)
  const [end] = useMutation(EndProfileShareDocument)
  /** Each live share's action, where focus returns when its confirmation closes. */
  const rowActions = useRef(new Map<string, HTMLButtonElement | null>())
  /** Where focus goes when the confirmation closes after its share's action is gone. */
  const heading = useRef<HTMLHeadingElement>(null)

  // A share that leaves the list while its confirmation is open has ended, elsewhere or by the
  // person's own change whose answer was lost, so the page says so. While that change is on its way,
  // or after the server refused it, the change reports for itself.
  const endedElsewhere =
    ending !== null &&
    changing === null &&
    !hasMore &&
    !refusal?.byServer &&
    !shares.some((share) => share.id === ending.id)
  const sayEnded = useEffectEvent(() => {
    if (!ending) return
    onEndingChange(null)
    onRefusalChange(null)
    // The share has left the list, so its name comes from the row the confirmation kept.
    onChanged(
      `${TheProfile(profile)} is no longer shared with ${ending.household?.name ?? householdName(ending.householdId)}.`,
    )
  })

  useEffect(() => {
    if (endedElsewhere) sayEnded()
  }, [endedElsewhere])

  const now = useNow([canceling?.expiresAt ?? null])
  // A share request that is accepted, canceled or runs out elsewhere while its confirmation is open
  // no longer waits, so the confirmation closes and the page says so.
  const canceledElsewhere =
    canceling !== null &&
    changing === null &&
    !refusal?.byServer &&
    !stillWaits(canceling, shares, { hasMore, now })
  function sayNotPending(share: ProfileShareRow) {
    onCancelingChange(null)
    onRefusalChange(null)
    onChanged(
      `The request to ${share.household?.name ?? householdName(share.householdId)} is no longer pending.`,
    )
  }
  const sayNoLongerWaiting = useEffectEvent(() => {
    if (canceling) sayNotPending(canceling)
  })

  useEffect(() => {
    if (canceledElsewhere) sayNoLongerWaiting()
  }, [canceledElsewhere])

  /**
   * Sends the change and calls `onTaken` once the server takes it; a refusal keeps the
   * confirmation open with the server's words. The shares are then read again: a refused share may
   * have changed elsewhere, and the server may have made a change whose answer was lost.
   */
  async function change(share: ProfileShareRow, onTaken: () => void) {
    onRefusalChange(null)
    onChangingChange(share.id)
    onRereadingChange(true)
    try {
      await sendAndSettle(share, onTaken)
      onChangingChange(null)
      if (share.status === 'ACTIVE') readMeAgain(client)
      await readAgain()
    } finally {
      onRereadingChange(false)
    }
  }

  async function sendAndSettle(share: ProfileShareRow, onTaken: () => void): Promise<void> {
    try {
      const { errors, status } = await send(share)
      if (errors.length > 0) {
        onRefusalChange({ words: errors.map(userErrorMessage).join(' '), byServer: true })
        onRefused()
        return
      }
      // A request whose time ran out as its cancel arrived is over, but nobody canceled it.
      if (status === 'EXPIRED') {
        sayNotPending(share)
        return
      }
      onTaken()
    } catch (error) {
      onRefusalChange(refusalOfFailure(error, UPDATE_FAILED_MESSAGE))
      if (isForbidden(error)) onRefused()
    }
  }

  async function send(share: ProfileShareRow) {
    const variables = { input: { shareId: share.id } }
    const payload =
      share.status === 'PENDING'
        ? (await cancel({ variables })).data?.cancelProfileShare
        : (await end({ variables })).data?.endProfileShare
    return { errors: refusalsIn<UserErrorLike>(payload), status: payload?.share?.status }
  }

  function cancelShareRequest(share: ProfileShareRow) {
    return change(share, () => {
      onCancelingChange(null)
      onChanged(`Request to ${householdName(share.householdId)} canceled.`)
    })
  }

  function ask(share: ProfileShareRow, confirm: (share: ProfileShareRow) => void) {
    onRefusalChange(null)
    confirm(share)
  }

  function rowAction(shareId: string) {
    return (button: HTMLButtonElement | null) => {
      rowActions.current.set(shareId, button)
      return () => {
        rowActions.current.delete(shareId)
      }
    }
  }

  function endShare(share: ProfileShareRow) {
    return change(share, () => {
      onEndingChange(null)
      onChanged(
        `You stopped sharing ${theProfile(profile)} with ${householdName(share.householdId)}.`,
      )
    })
  }

  return (
    <SharingSection
      title={`Where ${theProfile(profile)} is shared`}
      failure={ending || canceling ? null : (refusal?.words ?? null)}
      heading={heading}
    >
      {readFailure && <FailureRow onRetry={readAgain}>{readFailure}</FailureRow>}
      {/* To someone who doesn't manage the Profile, the server lists no shares, whatever there is. */}
      {shares.length === 0 && profile.managed && (
        <EmptyState icon="sharing">{`${TheProfile(profile)} isn't shared with another Household.`}</EmptyState>
      )}
      <ul ref={liveList} className={styles.rows}>
        {shares.map((share) => {
          const household = householdName(share.householdId)
          if (share.status === 'PENDING')
            return (
              <ShareCard
                key={share.id}
                pending
                name={household}
                facts={[`Waiting for an admin of ${household} to accept`]}
                expiresAt={share.expiresAt}
              >
                {/* Whoever made a request may cancel it, and so may the person whose own Profile it is. */}
                {(profile.own || share.requestedByReader) && (
                  <DestructiveButton
                    inverted
                    ref={rowAction(share.id)}
                    aria-label={`Cancel request to ${household}`}
                    disabled={changing !== null}
                    onClick={() => ask(share, onCancelingChange)}
                  >
                    Cancel request
                  </DestructiveButton>
                )}
              </ShareCard>
            )
          return (
            <ShareCard
              key={share.id}
              name={household}
              facts={
                share.householdId === profile.householdId
                  ? [`${TheProfile(profile)} belongs to ${household}`]
                  : []
              }
            >
              {/* A manager ends only a share into the Household that they are a member of, and
                  nobody one that an Account's membership of the Household requires. */}
              {!share.requiredByAccountMembership &&
                (profile.own || share.householdId === ownHousehold.id) && (
                  <DestructiveButton
                    ref={rowAction(share.id)}
                    aria-label={`Stop sharing with ${household}`}
                    disabled={changing !== null}
                    onClick={() => ask(share, onEndingChange)}
                  >
                    Stop sharing
                  </DestructiveButton>
                )}
            </ShareCard>
          )
        })}
      </ul>
      {mayShare(profile) && (
        <ShareWithAnotherHousehold
          profile={profile}
          readAgain={readAgain}
          onSend={() => onRefusalChange(null)}
          onChanged={onChanged}
          onRefused={onRefused}
          onForbidden={(words) => {
            onRefusalChange({ words, byServer: true })
            onRefused()
          }}
        />
      )}
      {earlier}
      <ConfirmDialog
        opened={ending !== null}
        title={`Stop sharing ${theProfile(profile)} with ${ending ? householdName(ending.householdId) : ''}?`}
        body={
          ending ? endConsequence(profile, householdName(ending.householdId), ownHousehold) : ''
        }
        confirmLabel="Stop sharing"
        destructive
        icon={null}
        pending={ending !== null && changing === ending.id}
        disabled={rereading}
        error={refusal?.words}
        onClose={() => {
          // A confirmation that Retry brought back opened without the person's click, so the
          // dialog knows nothing to return focus to. A share that ended meanwhile has no action
          // left to return to.
          if (ending) (rowActions.current.get(ending.id) ?? heading.current)?.focus()
          onEndingChange(null)
          onRefusalChange(null)
        }}
        onConfirm={() => {
          if (ending) void endShare(ending)
        }}
      />
      {/* A share code that a share request spent stays spent: asking again takes a new one. */}
      <ConfirmDialog
        opened={canceling !== null}
        title={`Cancel the request to ${canceling ? householdName(canceling.householdId) : ''}?`}
        body={
          canceling
            ? `To share ${theProfile(profile)} there again, you need a new share code from ${householdName(canceling.householdId)}.`
            : ''
        }
        confirmLabel="Cancel request"
        dismissLabel="Go back"
        destructive
        icon={null}
        pending={canceling !== null && changing === canceling.id}
        disabled={rereading}
        error={refusal?.words}
        onClose={() => {
          if (canceling) (rowActions.current.get(canceling.id) ?? heading.current)?.focus()
          onCancelingChange(null)
          onRefusalChange(null)
        }}
        onConfirm={() => {
          if (canceling) void cancelShareRequest(canceling)
        }}
      />
    </SharingSection>
  )
}

/**
 * Whether the share request waits as far as the page knows: as the list shows it, or, when it is
 * missing from a list that goes on past what it shows, until its time runs out.
 */
function stillWaits(
  shareRequest: ProfileShareRow,
  listed: readonly ProfileShareRow[],
  { hasMore, now }: { hasMore: boolean; now: Date },
): boolean {
  const shown = listed.find((share) => share.id === shareRequest.id)
  return (shown !== undefined || hasMore) && statusAt(shown ?? shareRequest, now) === 'PENDING'
}

/** What stopping the share does, and what sharing with that Household again takes. */
function endConsequence(profile: SettingsProfile, household: string, own: Household): string {
  const again = `To share ${theProfile(profile)} with ${household} again, get a new share code from ${household} and send a new request. An admin of ${household} must accept it.`
  const stops = `${TheProfile(profile)} stops being available in ${household}`
  if (profile.own)
    return `${stops}. The TVs you linked there are unlinked, and your sessions there return to ${own.name}. ${again}`
  const everyone = `${stops}, and anyone using it there returns to the Profile picker.`
  if (!profile.personal) return `${everyone} You still manage it. ${again}`
  return `${everyone} This is someone's Personal Profile, so that person can no longer use ${household}, and the TVs they linked there are unlinked. You still manage it. ${again}`
}
