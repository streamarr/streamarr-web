import { createFileRoute } from '@tanstack/react-router'
import { LanguageSettings } from '../../languages/LanguageSettings'
import { useSettingsProfile } from '../../profile/settingsProfileContext'

export const Route = createFileRoute('/_authenticated/settings/profile/languages')({
  component: LanguagesPage,
})

// A change in flight, and what the server said of it, stay with the Profile that they are about.
function LanguagesPage() {
  const profile = useSettingsProfile()
  return <LanguageSettings key={profile.id} profile={profile} />
}
