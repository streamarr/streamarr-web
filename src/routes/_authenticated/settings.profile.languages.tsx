import { createFileRoute } from '@tanstack/react-router'
import { LanguageSettings } from '../../languages/LanguageSettings'
import { useOpenProfile } from '../../profile/openProfile'

export const Route = createFileRoute('/_authenticated/settings/profile/languages')({
  component: LanguagesPage,
})

// A change in flight, and what the server said of it, stay with the Profile that they are about.
function LanguagesPage() {
  const { profile, readManagedAgain } = useOpenProfile()
  return <LanguageSettings key={profile.id} profile={profile} onRefused={readManagedAgain} />
}
