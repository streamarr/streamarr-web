import { AuthShell } from '../ui/AuthShell'
import { createFileRoute, useNavigate } from '@tanstack/react-router'
import { InvitationScreen } from '../identity/InvitationScreen'
import { useLinkCode, validateLinkSearch } from '../identity/useLinkCode'

export const Route = createFileRoute('/invite')({
  validateSearch: validateLinkSearch,
  component: Invite,
})

// The code is a bearer capability that creates an account: keep it out of the address bar and
// history.
function Invite() {
  const navigate = useNavigate()
  const initialCode = useLinkCode()

  // Acceptance signs the new person in (ACCOUNT scope), so the picker is always the next stop.
  return (
    <AuthShell width={480}>
      <InvitationScreen
        initialCode={initialCode}
        onAccepted={() => navigate({ to: '/select-profile' })}
      />
    </AuthShell>
  )
}
