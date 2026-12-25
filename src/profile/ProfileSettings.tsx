import { Center, Loader } from '@mantine/core'
import { Outlet } from '@tanstack/react-router'
import { useState } from 'react'
import type { MeQuery } from '../graphql/generated/graphql'
import { requestFailureMessage } from '../graphql/requestErrors'
import { useMe } from '../identity/useMe'
import settingsStyles from '../styles/settings.module.css'
import { FailurePanel, FailureRow } from '../ui/Failure'
import { SettingsLayout, type SettingsSection } from '../ui/SettingsLayout'
import { LandingNoticeContext } from './landingNotice'
import { ProfileChoice } from './ProfileChoice'
import { OpenProfileContext } from './openProfile'
import { settingsProfiles } from './settingsProfile'
import { useAddressedProfile } from './useAddressedProfile'
import { useManagedProfiles } from './useManagedProfiles'

const SECTIONS = [
  { to: '/settings/profile/languages', icon: 'languages', label: 'Languages', region: 'Languages' },
  { to: '/settings/profile/sharing', icon: 'sharing', label: 'Sharing', region: 'Sharing' },
] as const satisfies readonly SettingsSection[]

/** Names the Profile in the address of each of its settings, as Reload, Back and a copy keep it. */
export function validateProfileSearch(search: Record<string, unknown>): { profile?: string } {
  return { profile: typeof search.profile === 'string' ? search.profile : undefined }
}

/** The settings of one Profile: a menu of sections beside the open section's page. */
export function ProfileSettings() {
  const { data, error, refetch } = useMe()
  if (data) return <SettingsOfAddressedProfile me={data.me} />
  return (
    <SettingsLayout title="Profile settings" sections={SECTIONS}>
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
  const { chosen, open, landing } = useAddressedProfile(profiles, complete)
  // The server refused what the list on screen allows, so the page can't go on with that list.
  const [outdated, setOutdated] = useState(false)
  const readManagedAgain = () => {
    setOutdated(true)
    return managed.readAgain()
  }
  const listFailure =
    (!complete || outdated) && managed.error ? (
      <FailureRow className={settingsStyles.failureRow} onRetry={managed.readAgain}>
        {requestFailureMessage(managed.error, "Couldn't load the Profiles you manage.")}
      </FailureRow>
    ) : null

  return (
    <SettingsLayout
      title="Profile settings"
      subject={chosen && <ProfileChoice profiles={profiles} chosen={chosen} onChoose={open} />}
      sections={SECTIONS}
      search={chosen && { profile: chosen.id }}
    >
      {listFailure}
      {chosen && (
        <OpenProfileContext value={{ profile: chosen, readManagedAgain }}>
          <LandingNoticeContext value={landing}>
            <Outlet />
          </LandingNoticeContext>
        </OpenProfileContext>
      )}
      {!chosen && !listFailure && (complete ? <NobodyToSet /> : <SettingsLoading />)}
    </SettingsLayout>
  )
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
