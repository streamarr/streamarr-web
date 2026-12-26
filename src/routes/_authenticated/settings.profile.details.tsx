import { createFileRoute } from '@tanstack/react-router'
import { useOpenProfile } from '../../profile/openProfile'
import { ProfileDetails } from '../../profile/ProfileDetails'

export const Route = createFileRoute('/_authenticated/settings/profile/details')({
  component: DetailsPage,
})

// What the person typed, and what the server said of it, stay with the Profile that they are about.
function DetailsPage() {
  const { profile, readManagedAgain } = useOpenProfile()
  return <ProfileDetails key={profile.id} profile={profile} readManagedAgain={readManagedAgain} />
}
