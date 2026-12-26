import { createFileRoute } from '@tanstack/react-router'
import { useState } from 'react'
import { ArrivingShareCodeContext } from '../../identity/arrivingShareCode'
import { SharingScreen } from '../../identity/SharingScreen'
import { useLinkCode, validateLinkSearch } from '../../identity/useLinkCode'
import { useOpenProfile } from '../../profile/openProfile'

export const Route = createFileRoute('/_authenticated/settings/profile/sharing')({
  validateSearch: validateLinkSearch,
  component: SharingPage,
})

// A share code link opens the form until the person has used the code or left it. The link can't
// say which Profile it is for, so the code stays when the person chooses another one.
function SharingPage() {
  const { profile, ownHousehold, readManagedAgain } = useOpenProfile()
  const [code, setCode] = useState(useLinkCode() ?? null)
  return (
    <ArrivingShareCodeContext value={{ code, take: () => setCode(null) }}>
      <SharingScreen
        key={profile.id}
        profile={profile}
        ownHousehold={ownHousehold}
        onRefused={readManagedAgain}
      />
    </ArrivingShareCodeContext>
  )
}
