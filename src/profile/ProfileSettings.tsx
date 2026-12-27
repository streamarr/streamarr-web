import { useQuery } from '@apollo/client/react'
import { Center, Loader } from '@mantine/core'
import { Outlet } from '@tanstack/react-router'
import { ProfileDetailsDocument, type MeQuery } from '../graphql/generated/graphql'
import { requestFailureMessage } from '../graphql/requestErrors'
import { useMe } from '../identity/useMe'
import settingsStyles from '../styles/settings.module.css'
import { FailurePanel, FailureRow } from '../ui/Failure'
import { SettingsLayout, type SettingsSection } from '../ui/SettingsLayout'
import { LandingNoticeContext } from './landingNotice'
import { ProfileChoice } from './ProfileChoice'
import { OpenProfileContext } from './openProfile'
import { hasSharing, settingsProfiles, type SettingsProfile } from './settingsProfile'
import { useAddressedProfile } from './useAddressedProfile'
import { useManagedProfiles } from './useManagedProfiles'

const DETAILS: SettingsSection = {
  to: '/settings/profile/details',
  icon: 'profile-details',
  label: 'Profile',
  region: 'Profile',
}
const LANGUAGES: SettingsSection = {
  to: '/settings/profile/languages',
  icon: 'languages',
  label: 'Languages',
  region: 'Languages',
}
const SHARING: SettingsSection = {
  to: '/settings/profile/sharing',
  icon: 'sharing',
  label: 'Sharing',
  region: 'Sharing',
}

/** The sections that a Profile's settings have. Sharing is absent for who may not decide on it. */
function sectionsOf(profile: SettingsProfile | undefined): SettingsSection[] {
  return profile && hasSharing(profile) === false
    ? [DETAILS, LANGUAGES]
    : [DETAILS, LANGUAGES, SHARING]
}

/** Names the Profile in the address of each of its settings, as Reload, Back and a copy keep it. */
export function validateProfileSearch(search: Record<string, unknown>): { profile?: string } {
  return { profile: typeof search.profile === 'string' ? search.profile : undefined }
}

/** The settings of one Profile: a menu of sections beside the open section's page. */
export function ProfileSettings() {
  const { data, error, refetch } = useMe()
  if (data) return <SettingsOfAddressedProfile me={data.me} />
  return (
    <SettingsLayout title="Profile settings" sections={sectionsOf(undefined)}>
      {error ? (
        <FailurePanel onRetry={refetch}>
          {requestFailureMessage(error, "Couldn't load your Profile settings.")}
        </FailurePanel>
      ) : (
        <SettingsLoading />
      )}
    </SettingsLayout>
  )
}

function SettingsOfAddressedProfile({ me }: Readonly<{ me: MeQuery['me'] }>) {
  const managed = useManagedProfiles(me)
  const complete = managed.profiles !== null
  const profiles = settingsProfiles(me, managed.profiles)
  const { chosen, ready, open, landing, sayOnLeaving } = useAddressedProfile(profiles, complete)
  const unmanaged = useKnownUnmanaged(chosen)
  const nobody = complete && profiles.length === 0
  const listFailure = managed.error ? (
    <FailureRow className={settingsStyles.failureRow} onRetry={managed.readAgain}>
      {requestFailureMessage(managed.error, "Couldn't load the Profiles you manage.")}
    </FailureRow>
  ) : null

  return (
    <SettingsLayout
      title="Profile settings"
      subject={chosen && <ProfileChoice profiles={profiles} chosen={chosen} onChoose={open} />}
      sections={sectionsOf(chosen && unmanaged ? { ...chosen, managed: false } : chosen)}
      search={chosen && { profile: chosen.id }}
    >
      {listFailure}
      {chosen && ready && (
        <OpenProfileContext
          value={{
            profile: chosen,
            ownHousehold: me.household,
            readManagedAgain: managed.readAfterRefusal,
            checkManaged: managed.readAgain,
            sayOnLeaving,
          }}
        >
          <LandingNoticeContext value={landing}>
            <Outlet />
          </LandingNoticeContext>
        </OpenProfileContext>
      )}
      {!ready && !listFailure && (nobody ? <NobodyToSet /> : <SettingsLoading />)}
    </SettingsLayout>
  )
}

/** Whether a Profile's own page knows that the Account doesn't manage it, before the list does. */
function useKnownUnmanaged(profile: SettingsProfile | undefined): boolean {
  const listed = profile?.managed !== null
  const { data } = useQuery(ProfileDetailsDocument, {
    variables: { profileId: profile?.id ?? '' },
    fetchPolicy: 'cache-only',
    skip: listed,
  })
  // A skipped query keeps its last answer.
  return !listed && !!data && data.profileAdministration?.readerAuthority !== 'MANAGES'
}

function NobodyToSet() {
  return <p>Choose a Profile to change its settings.</p>
}

function SettingsLoading() {
  return (
    <Center h={200}>
      <Loader role="status" aria-label="Loading Profile settings" />
    </Center>
  )
}
