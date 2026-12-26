import { Button, Center, Loader } from '@mantine/core'
import { useState } from 'react'
import { requestFailureMessage } from '../graphql/requestErrors'
import sharingStyles from '../identity/Sharing.module.css'
import { ShareCard } from '../identity/ShareCard'
import { FailureRow } from '../ui/Failure'
import type { usePageNotice } from '../ui/usePageNotice'
import { InviteManagerForm } from './InviteManagerForm'
import { IssuedManagerInvitation, type LinkSource } from './IssuedManagerInvitation'
import { ProfileSetting } from './ProfileSetting'
import { theProfile, whose, type SettingsProfile } from './settingsProfile'
import { useManagerChanges, type IssuedInvitation } from './useManagerChanges'
import { useProfileManagers, type Manager, type WaitingInvitation } from './useProfileManagers'
import { useRowEditor } from './useRowEditor'
import styles from './ProfileDetails.module.css'

type Announce = ReturnType<typeof usePageNotice>['announce']

/** Who manages the Profile, and the invitations to manage it that wait for an answer. */
export function ProfileManagersSetting({
  profile,
  readManagedAgain,
  linkSource,
  onChanged,
}: Readonly<{
  profile: SettingsProfile
  readManagedAgain: () => Promise<void>
  linkSource: LinkSource
  onChanged: Announce
}>) {
  const { managers, invitations, error, readAgain } = useProfileManagers(profile.id)
  const reader = managers?.find((manager) => manager.reader)
  const changes = useManagerChanges({ profile, readManagedAgain, readListsAgain: readAgain })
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
              // A list that couldn't be read says nothing of the invitation.
              waits={!!error || invitations.some(({ id }) => id === issued.invitation.id)}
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
                <ManagerCard key={manager.accountId} profile={profile} manager={manager} />
              ))}
              {invitations.map((invitation) => (
                <InvitationCard
                  key={invitation.id}
                  invitation={invitation}
                  sentByReader={invitation.inviterAccountId === reader?.accountId}
                />
              ))}
            </ul>
          )}
        </>
      }
    >
      <p className={styles.note}>
        A manager can change the settings of {theProfile(profile)} and invite other managers.
      </p>
    </ProfileSetting>
  )
}

function ManagerCard({
  profile,
  manager,
}: Readonly<{ profile: SettingsProfile; manager: Manager }>) {
  return <ShareCard name={manager.displayName} facts={factsAbout(manager, profile)} />
}

function factsAbout(manager: Manager, profile: SettingsProfile): string[] {
  if (manager.reader) return ['You']
  return manager.source === 'DERIVED' ? [`${whose(profile)} own Account`] : []
}

function InvitationCard({
  invitation,
  sentByReader,
}: Readonly<{ invitation: WaitingInvitation; sentByReader: boolean }>) {
  const inviter = sentByReader ? 'You' : invitation.inviterDisplayName
  return (
    <ShareCard
      pending
      name={invitation.recipientEmail}
      facts={[`${inviter} invited this person`, 'Waiting for an answer']}
      expiresAt={invitation.expiresAt}
    />
  )
}
