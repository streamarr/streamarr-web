import { useChildMatches, useNavigate, useRouter, useSearch } from '@tanstack/react-router'
import { useEffect, useEffectEvent, useState } from 'react'
import { backTo } from '../auth/resume'
import type { LandingNotice } from './landingNotice'
import { hasSharing, mayShare, type SettingsProfile } from './settingsProfile'

const DETAILS = '/settings/profile/details'
const SHARING = '/_authenticated/settings/profile/sharing'

/** What the page of the Profile that opens has to say about why it does. */
interface Landing extends Omit<LandingNotice, 'said'> {
  profileId: string
}

/**
 * The Profile to open when the address names none, or one that the Account doesn't manage: the one
 * that the session watches as, or the reader's own when that one doesn't suit the open page.
 * Undefined while only the list can tell whether it does.
 */
function firstOf(
  profiles: readonly SettingsProfile[],
  suits: (profile: SettingsProfile) => boolean | null,
) {
  const watched = profiles.find((profile) => profile.watched)
  if (!watched) return profiles.at(0)
  if (watched.own || suits(watched)) return watched
  if (suits(watched) === null) return undefined
  return profiles.find(({ own }) => own) ?? watched
}

/** What the page needs of a Profile that the address doesn't name. */
function needsOf(sharing: boolean, linked: boolean) {
  if (!sharing) return () => true
  return linked ? mayShare : hasSharing
}

/** What the page has to say, as long as it is about the Profile that it opened for. */
function noticeFor(
  profileId: string | undefined,
  landing: Landing | null,
  said: () => void,
): LandingNotice | null {
  if (landing === null || landing.profileId !== profileId) return null
  return { text: landing.text, inPlace: landing.inPlace, said }
}

/** Whether the open section has a page about the Profile. Null while only the list can tell. */
function hasPage(profile: SettingsProfile | undefined, sharing: boolean) {
  if (!profile) return null
  return sharing ? hasSharing(profile) : true
}

/** The link of a share code that led here, until it is known whether its Profile has Sharing. */
function useShareLink(profiles: readonly SettingsProfile[]) {
  const { code } = useSearch({ strict: false })
  const navigate = useNavigate()
  const router = useRouter()
  const [linked, setLinked] = useState(code !== undefined)
  // Right after a sign-in the session watches as nobody, and the link is for whoever is picked. The
  // picker takes the place of this address, which keeps the link's code, and leads back to it.
  const picking = linked && !profiles.some(({ watched }) => watched)
  const pick = useEffectEvent(() => {
    const { pathname, href } = router.latestLocation
    // Another read that needs a Profile can have opened it already.
    if (pathname === '/select-profile') return
    void navigate({ to: '/select-profile', search: backTo(href), replace: true })
  })
  useEffect(() => {
    if (picking) pick()
  }, [picking])
  return {
    linked,
    picking,
    arriving: linked && !picking,
    /** Whether the address still holds the code, which Sharing takes out once it opens. */
    unopened: code !== undefined,
    arrived: () => setLinked(false),
  }
}

/** What the person did that takes a Profile off the list, to say once it is gone. */
interface Farewell {
  profileId: string
  text: string
}

/** Why the Profile that the page showed is no longer one that the Account manages. */
function whyItLeft(
  managed: SettingsProfile,
  /** The same Profile where the session still watches as it, with its newest name. */
  still: SettingsProfile | undefined,
  farewell: Farewell | null,
): string {
  if (farewell?.profileId === managed.id) return farewell.text
  return `You no longer manage ${managed.own ? 'your Profile' : (still ?? managed).name}.`
}

/** Tells when the managed Profile that the page showed last isn't managed by the Account any more. */
function useLostProfile(asked: string | undefined, chosen: SettingsProfile | undefined) {
  const [managed, setManaged] = useState<SettingsProfile | null>(null)
  const [farewell, setFarewell] = useState<Farewell | null>(null)
  if (chosen?.managed && (managed?.id !== chosen.id || managed.name !== chosen.name))
    setManaged(chosen)
  const left = managed !== null && managed.id === asked && !chosen?.managed
  return {
    lost: left
      ? { why: whyItLeft(managed, chosen, farewell), forget: () => setManaged(null) }
      : null,
    /** Has the page say `text` once the chosen Profile is gone, in place of a right that ended. */
    sayOnLeaving: (text: string) => {
      if (chosen) setFarewell({ profileId: chosen.id, text })
    },
  }
}

/** The Profile whose settings the address names, which is one of `profiles`. */
export function useAddressedProfile(
  profiles: readonly SettingsProfile[],
  /** Whether `profiles` holds every Profile that the Account manages. */
  complete: boolean,
) {
  const { profile: asked } = useSearch({ from: '/_authenticated/settings/profile' })
  const navigate = useNavigate()
  // From the pages that have opened, as the search is, so that the two never tell of two addresses.
  const sharing = useChildMatches({
    select: (pages) => pages.some(({ routeId }) => routeId === SHARING),
  })
  const link = useShareLink(profiles)
  const first = firstOf(profiles, needsOf(sharing && asked === undefined, link.linked))
  const chosen = asked === undefined ? first : profiles.find(({ id }) => id === asked)
  const [landing, setLanding] = useState<Landing | null>(null)
  // Tells a right that ended from none at all.
  const { lost, sayOnLeaving } = useLostProfile(asked, chosen)

  function open(profile: SettingsProfile, { replace = false }: { replace?: boolean } = {}) {
    const toDetails = sharing && hasSharing(profile) === false
    void navigate({
      to: toDetails ? DETAILS : '.',
      // Sharing takes a link's code out of the address once it opens.
      search: (search) => ({
        ...search,
        profile: profile.id,
        ...(toDetails && { code: undefined }),
      }),
      replace,
      // Nothing the person typed about a Profile can be sent once it has no page.
      ignoreBlocker: replace,
    })
  }

  // Only the whole list can tell that the Account doesn't manage a Profile.
  const unknown = complete && asked !== undefined && !chosen
  const next = chosen ?? first
  if (complete && lost && next) {
    lost.forget()
    setLanding({
      profileId: next.id,
      text: lost.why,
      inPlace: false,
    })
  } else if (unknown && next && landing?.profileId !== next.id) {
    setLanding({
      profileId: next.id,
      text: "You don't manage the Profile that this address names.",
      inPlace: true,
    })
  }

  const page = hasPage(chosen, sharing)
  const withoutPage = page === false
  // Until the address names the Profile, the link still says what that one has to allow.
  const opened = complete && sharing && asked !== undefined && page === true
  if (link.arriving && (opened || withoutPage)) link.arrived()
  if (link.arriving && withoutPage && chosen) {
    setLanding({
      profileId: chosen.id,
      text: 'Only someone who manages this Profile can share it. Ask them to open the link.',
      // With the code still in the address, Sharing never opened, so it held no focus.
      inPlace: link.unopened,
    })
  }
  const unsettled = !link.picking && (asked === undefined || unknown || withoutPage)
  const settle = useEffectEvent(() => {
    if (next) open(next, { replace: true })
  })
  useEffect(() => {
    if (unsettled && next) settle()
  }, [unsettled, next])

  return {
    chosen,
    /** Whether the open section has a page about the chosen Profile, as far as the client knows. */
    ready: !link.picking && page === true,
    open: (profile: SettingsProfile) => open(profile),
    sayOnLeaving,
    landing: withoutPage ? null : noticeFor(chosen?.id, landing, () => setLanding(null)),
  }
}
