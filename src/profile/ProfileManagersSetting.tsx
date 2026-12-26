import { Center, Loader } from '@mantine/core'
import { requestFailureMessage } from '../graphql/requestErrors'
import sharingStyles from '../identity/Sharing.module.css'
import { ShareCard } from '../identity/ShareCard'
import { FailureRow } from '../ui/Failure'
import { ProfileSetting } from './ProfileSetting'
import { theProfile, whose, type SettingsProfile } from './settingsProfile'
import { useProfileManagers, type Manager, type WaitingInvitation } from './useProfileManagers'
import styles from './ProfileDetails.module.css'

/** Who manages the Profile, and the invitations to manage it that wait for an answer. */
export function ProfileManagersSetting({ profile }: Readonly<{ profile: SettingsProfile }>) {
  const { managers, invitations, error, readAgain } = useProfileManagers(profile.id)
  const reader = managers?.find((manager) => manager.reader)

  return (
    <ProfileSetting
      label="Managers"
      below={
        <>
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
