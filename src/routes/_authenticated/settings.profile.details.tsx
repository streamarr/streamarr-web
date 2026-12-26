import { createFileRoute } from '@tanstack/react-router'
import { useOpenProfile } from '../../profile/openProfile'
import { ProfileDetails } from '../../profile/ProfileDetails'

export const Route = createFileRoute('/_authenticated/settings/profile/details')({
  component: DetailsPage,
})

// What the person typed, and what the server said of it, stay with the Profile that they are about.
function DetailsPage() {
  const { profile, ownHousehold, checkManaged, sayOnLeaving } = useOpenProfile()
  // A page served over plain http, as on a LAN, gets no clipboard: a link is copied the older way.
  const clipboard = (navigator.clipboard as Clipboard | undefined) ?? null
  return (
    <ProfileDetails
      key={profile.id}
      profile={profile}
      ownHousehold={ownHousehold}
      readManagedAgain={checkManaged}
      sayOnLeaving={sayOnLeaving}
      linkSource={{ clipboard, origin: window.location.origin }}
    />
  )
}
