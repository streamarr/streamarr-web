import { Button, Center, Loader } from '@mantine/core'
import { useEffect, useEffectEvent, useState, type ReactNode, type RefObject } from 'react'
import { ProfileManagersDocument, ProfileSharesDocument } from '../graphql/generated/graphql'
import { requestFailureMessage } from '../graphql/requestErrors'
import sharingStyles from '../identity/Sharing.module.css'
import { ShareCard } from '../identity/ShareCard'
import { useConfirmedChange } from '../identity/useConfirmedChange'
import type { ProfileShareRow } from '../identity/useShareList'
import { ConfirmDialog } from '../ui/ConfirmDialog'
import { DestructiveButton } from '../ui/DestructiveButton'
import { FailureRow } from '../ui/Failure'
import type { usePageNotice } from '../ui/usePageNotice'
import { InviteManagerForm } from './InviteManagerForm'
import { IssuedManagerInvitation, type LinkSource } from './IssuedManagerInvitation'
import type { Manager, WaitingInvitation } from './managerLists'
import {
  doneNotice,
  goneNotice,
  questionOf,
  unconfirmedNotice,
  type ManagerChange,
} from './managerQuestions'
import { ProfileSetting } from './ProfileSetting'
import { theProfile, whose, type SettingsProfile } from './settingsProfile'
import { useManagerChanges, type IssuedInvitation } from './useManagerChanges'
import type { ProfilePeople } from './useProfileManagers'
import { useRowEditor } from './useRowEditor'
import styles from './ProfileDetails.module.css'

type Announce = ReturnType<typeof usePageNotice>['announce']

/** Who manages the Profile, and the invitations to manage it that wait for an answer. */
export function ProfileManagersSetting({
  profile,
  people,
  requests,
  readManagedAgain,
  linkSource,
  onChanged,
  about,
  onSettled,
  heading,
}: Readonly<{
  profile: SettingsProfile
  people: ProfilePeople
  /** Where the Profile is shared or waits to be, or null while the client doesn't know them all. */
  requests: readonly ProfileShareRow[] | null
  readManagedAgain: () => Promise<void>
  linkSource: LinkSource
  onChanged: Announce
  /** The id of the manager or invitation that the page's notice is about, if it is about one. */
  about: string | undefined
  /** Gives that notice its last words, or takes it away without any. */
  onSettled: (about: string, words: string) => void
  /** Takes focus when the person leaves a question whose row is gone. */
  heading: RefObject<HTMLHeadingElement | null>
}>) {
  const { managers, moreManagers, invitations, error, readAgain } = people
  const reader = managers?.find((manager) => manager.reader)
  // The id of each manager and invitation, or null until the server has named them.
  const listed = managers && [
    ...managers.map(({ accountId }) => accountId),
    ...invitations.map(({ id }) => id),
  ]
  const changes = useManagerChanges({ profile, readManagedAgain })
  const asked = useConfirmedChange<ManagerChange>({
    send: (change) => {
      if (change.kind === 'cancel') return changes.cancel(change.id)
      return change.kind === 'remove' ? changes.remove(change.id) : changes.stop()
    },
    // The requests of a manager who leaves are canceled too.
    listsToReadAgain: [ProfileManagersDocument, ProfileSharesDocument],
    onDone: (change) => {
      const notice = doneNotice(change, profile)
      if (notice === null) changes.end()
      else onChanged(notice)
    },
    listed: listed?.map((id) => ({ id })),
    hasMore: moreManagers,
    onGone: (change) => onChanged(goneNotice(change, profile), { about: change.id }),
    heading,
    unconfirmed: unconfirmedNotice,
  })
  // The page's notice says that somebody left, and they are back.
  const returned = about !== undefined && listed?.includes(about) ? about : null
  const takeBack = useEffectEvent((id: string) => onSettled(id, ''))
  useEffect(() => {
    if (returned !== null) takeBack(returned)
  }, [returned])
  const question = asked.pending && questionOf(asked.pending, profile, { invitations, requests })
  const editor = useRowEditor<'invite'>()
  const [issued, setIssued] = useState<IssuedInvitation | null>(null)

  return (
    <ProfileSetting
      label="Managers"
      rowRef={editor.row}
      actions={
        editor.open === null && (
          <Button
            ref={editor.action('invite')}
            variant="default"
            onClick={() => editor.show('invite')}
          >
            Invite a manager
          </Button>
        )
      }
      below={
        <>
          {editor.open === 'invite' && !issued && (
            <InviteManagerForm
              profile={profile}
              invite={changes.invite}
              onInvited={setIssued}
              onCancel={() => editor.close()}
            />
          )}
          {issued && (
            <IssuedManagerInvitation
              profile={profile}
              issued={issued}
              listed={invitations.some(({ id }) => id === issued.invitation.id)}
              source={linkSource}
              onCopied={() => onChanged('Link copied.', { inPlace: true })}
              onDone={() => {
                setIssued(null)
                editor.close()
              }}
            />
          )}
          {error && (
            <FailureRow onRetry={readAgain}>
              {requestFailureMessage(error, `Couldn't load who manages ${theProfile(profile)}.`)}
            </FailureRow>
          )}
          {!managers && !error && (
            <Center h={100}>
              <Loader role="status" aria-label={`Loading who manages ${theProfile(profile)}`} />
            </Center>
          )}
          {managers && (
            <ul className={sharingStyles.rows}>
              {managers.map((manager) => (
                <ManagerCard
                  key={manager.accountId}
                  profile={profile}
                  manager={manager}
                  mayRemove={reader?.source === 'DERIVED'}
                  onAsk={asked.ask}
                />
              ))}
              {invitations.map((invitation) => (
                <InvitationCard
                  key={invitation.id}
                  invitation={invitation}
                  sentByReader={invitation.inviterAccountId === reader?.accountId}
                  onAsk={asked.ask}
                />
              ))}
            </ul>
          )}
          <ConfirmDialog
            opened={question !== null}
            title={question?.title ?? ''}
            body={question?.body ?? ''}
            confirmLabel={question?.confirmLabel ?? ''}
            dismissLabel={question?.dismissLabel}
            destructive
            icon={null}
            pending={asked.sending}
            disabled={asked.changing}
            error={asked.refusal}
            onClose={asked.close}
            onConfirm={asked.confirmPending}
          />
        </>
      }
    >
      <p className={styles.note}>
        A manager can change the settings of {theProfile(profile)} and invite other managers.
      </p>
    </ProfileSetting>
  )
}

type Ask = (change: ManagerChange) => void

function ManagerCard({
  profile,
  manager,
  mayRemove,
  onAsk,
}: Readonly<{
  profile: SettingsProfile
  manager: Manager
  /** Whether the Profile is the reader's own, whose Account removes other managers. */
  mayRemove: boolean
  onAsk: Ask
}>) {
  return (
    <ShareCard name={manager.displayName} facts={factsAbout(manager, profile)}>
      {actionOn(manager, profile, mayRemove, onAsk)}
    </ShareCard>
  )
}

/** What the reader may do about a manager, or null. */
function actionOn(
  manager: Manager,
  profile: SettingsProfile,
  mayRemove: boolean,
  onAsk: Ask,
): ReactNode {
  const { accountId: id, displayName, reader, source } = manager
  // The Account whose own Profile it is manages it for as long as that is so.
  if (source !== 'DIRECT') return null
  if (reader)
    return (
      <DestructiveButton
        aria-label={`Stop managing ${theProfile(profile)}`}
        onClick={() => onAsk({ kind: 'stop', id })}
      >
        Stop managing
      </DestructiveButton>
    )
  if (!mayRemove) return null
  return (
    <DestructiveButton
      aria-label={`Remove ${displayName}`}
      onClick={() => onAsk({ kind: 'remove', id, manager })}
    >
      Remove
    </DestructiveButton>
  )
}

function factsAbout(manager: Manager, profile: SettingsProfile): string[] {
  if (manager.reader) return ['You']
  return manager.source === 'DERIVED' ? [`${whose(profile)} own Account`] : []
}

function InvitationCard({
  invitation,
  sentByReader,
  onAsk,
}: Readonly<{ invitation: WaitingInvitation; sentByReader: boolean; onAsk: Ask }>) {
  const { id, recipientEmail, expiresAt } = invitation
  const inviter = sentByReader ? 'You' : invitation.inviterDisplayName
  return (
    <ShareCard
      pending
      name={recipientEmail}
      facts={[`${inviter} invited this person`, 'Waiting for an answer']}
      expiresAt={expiresAt}
    >
      {sentByReader && (
        <DestructiveButton
          inverted
          aria-label={`Cancel invitation to ${recipientEmail}`}
          onClick={() => onAsk({ kind: 'cancel', id, invitation })}
        >
          Cancel invitation
        </DestructiveButton>
      )}
    </ShareCard>
  )
}
