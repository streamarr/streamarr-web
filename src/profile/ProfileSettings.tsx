import { Center, Loader } from '@mantine/core'
import { Outlet } from '@tanstack/react-router'
import { requestFailureMessage } from '../graphql/requestErrors'
import { useMe } from '../identity/useMe'
import { FailurePanel } from '../ui/Failure'
import { SettingsLayout, type SettingsSection } from '../ui/SettingsLayout'
import { watchedProfile } from './settingsProfile'
import { SettingsProfileContext } from './settingsProfileContext'

const SECTIONS = [
  { to: '/settings/profile/languages', icon: 'languages', label: 'Languages', region: 'Languages' },
  { to: '/settings/profile/sharing', icon: 'sharing', label: 'Sharing', region: 'Sharing' },
] as const satisfies readonly SettingsSection[]

/** The settings of one Profile: a menu of sections beside the open section's page. */
export function ProfileSettings() {
  return (
    <SettingsLayout title="Profile settings" sections={SECTIONS}>
      <SettingsOfWatchedProfile />
    </SettingsLayout>
  )
}

function SettingsOfWatchedProfile() {
  const { data, error, refetch } = useMe()
  if (!data && error)
    return (
      <FailurePanel onRetry={refetch}>
        {requestFailureMessage(error, "Couldn't load your Profile settings.")}
      </FailurePanel>
    )
  if (!data)
    return (
      <Center h={200}>
        <Loader role="status" aria-label="Loading Profile settings" />
      </Center>
    )
  const profile = watchedProfile(data.me)
  if (!profile) return <p>Choose a Profile to change its settings.</p>
  return (
    <SettingsProfileContext value={profile}>
      <Outlet />
    </SettingsProfileContext>
  )
}
