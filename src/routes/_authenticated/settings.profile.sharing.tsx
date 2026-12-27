import { createFileRoute } from '@tanstack/react-router'
import { SharingScreen } from '../../identity/SharingScreen'
import { useLinkCode, validateLinkSearch } from '../../identity/useLinkCode'

export const Route = createFileRoute('/_authenticated/settings/profile/sharing')({
  validateSearch: validateLinkSearch,
  component: SharingPage,
})

// A share code link opens the form once.
function SharingPage() {
  return <SharingScreen arrivingCode={useLinkCode()} />
}
