import { Center, Loader } from '@mantine/core'
import { Outlet, useNavigate, useSearch } from '@tanstack/react-router'
import { useEffect, useEffectEvent, useState } from 'react'
import type { MeQuery } from '../graphql/generated/graphql'
import { requestFailureMessage } from '../graphql/requestErrors'
import { useMe } from '../identity/useMe'
import settingsStyles from '../styles/settings.module.css'
import { FailurePanel, FailureRow } from '../ui/Failure'
import { SettingsLayout, type SettingsSection } from '../ui/SettingsLayout'
import { LandingNoticeContext } from './landingNotice'
import { ProfileChoice } from './ProfileChoice'
import { settingsProfiles, type SettingsProfile } from './settingsProfile'
import { SettingsProfileContext } from './settingsProfileContext'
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

/** The Profile that the address names, or the one that the session watches as when it names none. */
function SettingsOfAddressedProfile({ me }: Readonly<{ me: MeQuery['me'] }>) {
  const { profile: asked } = useSearch({ from: '/_authenticated/settings/profile' })
  const navigate = useNavigate()
  const managed = useManagedProfiles()
  const profiles = settingsProfiles(me, managed.profiles)
  const first = profiles.find(({ watched }) => watched) ?? profiles.at(0)
  const chosen = asked === undefined ? first : profiles.find(({ id }) => id === asked)

  const open = (profile: SettingsProfile, { replace = false }: { replace?: boolean } = {}) =>
    void navigate({
      to: '.',
      search: (search) => ({ ...search, profile: profile.id }),
      replace,
    })

  const unnamed = asked === undefined && chosen !== undefined
  const nameIt = useEffectEvent(() => {
    if (chosen) open(chosen, { replace: true })
  })
  useEffect(() => {
    if (unnamed) nameIt()
  }, [unnamed])

  // Only the whole list can tell that the Account doesn't manage the Profile.
  const unknown = asked !== undefined && !chosen && managed.profiles !== null && first !== undefined
  // Why another Profile opens than the one asked for, until its page has said so.
  const [landing, setLanding] = useState<{ profileId: string; text: string } | null>(null)
  if (unknown && landing?.profileId !== first.id) {
    setLanding({
      profileId: first.id,
      text: "You don't manage the Profile that this address names.",
    })
  }
  const leaveIt = useEffectEvent(() => {
    if (first) open(first, { replace: true })
  })
  useEffect(() => {
    if (unknown) leaveIt()
  }, [unknown])

  const nobody = managed.profiles !== null && profiles.length === 0
  const listFailure =
    managed.profiles === null && managed.error ? (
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
        <SettingsProfileContext value={chosen}>
          <LandingNoticeContext
            value={
              landing?.profileId === chosen.id
                ? { text: landing.text, said: () => setLanding(null) }
                : null
            }
          >
            <Outlet />
          </LandingNoticeContext>
        </SettingsProfileContext>
      )}
      {!chosen && !listFailure && (nobody ? <NobodyToSet /> : <SettingsLoading />)}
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
