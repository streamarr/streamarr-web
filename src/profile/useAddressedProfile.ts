import { useNavigate, useSearch } from '@tanstack/react-router'
import { useEffect, useEffectEvent, useState } from 'react'
import type { LandingNotice } from './landingNotice'
import type { SettingsProfile } from './settingsProfile'

/** What the page of the Profile that opens has to say about why it does. */
interface Landing extends Omit<LandingNotice, 'said'> {
  profileId: string
}

/**
 * The Profile whose settings the address names, which is one of `profiles`. An address that names
 * none, or one that the Account doesn't manage, leads to the one that the session watches as.
 */
export function useAddressedProfile(
  profiles: readonly SettingsProfile[],
  /** Whether `profiles` holds every Profile that the Account manages. */
  complete: boolean,
) {
  const { profile: asked } = useSearch({ from: '/_authenticated/settings/profile' })
  const navigate = useNavigate()
  const first = profiles.find(({ watched }) => watched) ?? profiles.at(0)
  const chosen = asked === undefined ? first : profiles.find(({ id }) => id === asked)
  const [landing, setLanding] = useState<Landing | null>(null)
  // The managed Profile that the page showed last, to tell a right that ended from none at all.
  const [managed, setManaged] = useState<SettingsProfile | null>(null)

  const open = (profile: SettingsProfile, { replace = false }: { replace?: boolean } = {}) =>
    void navigate({
      to: '.',
      search: (search) => ({ ...search, profile: profile.id }),
      replace,
    })

  // Only the whole list can tell that the Account doesn't manage a Profile.
  const unknown = complete && asked !== undefined && !chosen
  const lost = complete && managed !== null && managed.id === asked && !chosen?.managed
  const next = chosen ?? first
  if (chosen?.managed && managed?.id !== chosen.id) setManaged(chosen)
  if (lost && next) {
    setManaged(null)
    setLanding({
      profileId: next.id,
      text: `You no longer manage ${managed.own ? 'your Profile' : managed.name}.`,
      inPlace: false,
    })
  } else if (unknown && next && landing?.profileId !== next.id) {
    setLanding({
      profileId: next.id,
      text: "You don't manage the Profile that this address names.",
      inPlace: true,
    })
  }

  const unsettled = asked !== next?.id && (asked === undefined || unknown)
  const settle = useEffectEvent(() => {
    if (next) open(next, { replace: true })
  })
  useEffect(() => {
    if (unsettled) settle()
  }, [unsettled])

  return {
    chosen,
    open: (profile: SettingsProfile) => open(profile),
    landing:
      landing !== null && landing.profileId === chosen?.id
        ? { text: landing.text, inPlace: landing.inPlace, said: () => setLanding(null) }
        : null,
  }
}
