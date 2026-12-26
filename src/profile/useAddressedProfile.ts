import { useChildMatches, useNavigate, useSearch } from '@tanstack/react-router'
import { useEffect, useEffectEvent, useState } from 'react'
import type { LandingNotice } from './landingNotice'
import { hasSharing, type SettingsProfile } from './settingsProfile'

const LANGUAGES = '/settings/profile/languages'
const SHARING = '/_authenticated/settings/profile/sharing'

/** What the page of the Profile that opens has to say about why it does. */
interface Landing extends Omit<LandingNotice, 'said'> {
  profileId: string
}

/**
 * The Profile to open when the address names none, or one that the Account doesn't manage: the one
 * that the session watches as. The link of a share code names none and needs Sharing: it leads to
 * the reader's own when the watched one has none. Undefined while only the list can tell.
 */
function firstOf(profiles: readonly SettingsProfile[], needsSharing: boolean) {
  const watched = profiles.find((profile) => profile.watched)
  if (!watched) return profiles.at(0)
  if (!needsSharing || hasSharing(watched)) return watched
  if (hasSharing(watched) === null) return undefined
  return profiles.find(({ own }) => own) ?? watched
}

/** The Profile whose settings the address names, which is one of `profiles`. */
export function useAddressedProfile(
  profiles: readonly SettingsProfile[],
  /** Whether `profiles` holds every Profile that the Account manages. */
  complete: boolean,
) {
  const { profile: asked } = useSearch({ from: '/_authenticated/settings/profile' })
  const { code } = useSearch({ strict: false })
  const navigate = useNavigate()
  // From the pages that have opened, as the search is, so that the two never tell of two addresses.
  const sharing = useChildMatches({
    select: (pages) => pages.some(({ routeId }) => routeId === SHARING),
  })
  const first = firstOf(profiles, sharing && asked === undefined)
  const chosen = asked === undefined ? first : profiles.find(({ id }) => id === asked)
  const [landing, setLanding] = useState<Landing | null>(null)
  // The managed Profile that the page showed last, to tell a right that ended from none at all.
  const [managed, setManaged] = useState<SettingsProfile | null>(null)

  // Whether a share code's link led here, until it is known whether its Profile has Sharing.
  const [linked, setLinked] = useState(code !== undefined)

  function open(profile: SettingsProfile, { replace = false }: { replace?: boolean } = {}) {
    const toLanguages = sharing && hasSharing(profile) === false
    void navigate({
      to: toLanguages ? LANGUAGES : '.',
      // Sharing takes a link's code out of the address once it opens.
      search: (search) => ({
        ...search,
        profile: profile.id,
        ...(toLanguages && { code: undefined }),
      }),
      replace,
      // Nothing the person typed about a Profile can be sent once it has no page.
      ignoreBlocker: replace,
    })
  }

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

  const withoutPage = sharing && chosen !== undefined && hasSharing(chosen) === false
  const opened = complete && sharing && chosen !== undefined && hasSharing(chosen) === true
  if (linked && (opened || withoutPage)) setLinked(false)
  if (linked && withoutPage) {
    setLanding({
      profileId: chosen.id,
      text: 'Only someone who manages this Profile can share it. Ask them to open the link.',
      // With the code still in the address, Sharing never opened, so it held no focus.
      inPlace: code !== undefined,
    })
  }
  const unsettled = asked === undefined || unknown || withoutPage
  const settle = useEffectEvent(() => {
    if (next) open(next, { replace: true })
  })
  useEffect(() => {
    if (unsettled && next) settle()
  }, [unsettled, next])

  return {
    chosen,
    /** Whether the open section has a page about the chosen Profile, as far as the client knows. */
    ready: chosen !== undefined && (!sharing || hasSharing(chosen) === true),
    open: (profile: SettingsProfile) => open(profile),
    landing:
      landing !== null && !withoutPage && landing.profileId === chosen?.id
        ? { text: landing.text, inPlace: landing.inPlace, said: () => setLanding(null) }
        : null,
  }
}
