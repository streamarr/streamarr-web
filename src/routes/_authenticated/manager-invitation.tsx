import { createFileRoute, useNavigate, useRouter } from '@tanstack/react-router'
import { validateLinkSearch } from '../../identity/useLinkCode'
import { ManagerInvitationScreen } from '../../profile/ManagerInvitationScreen'

export const Route = createFileRoute('/_authenticated/manager-invitation')({
  validateSearch: (search: Record<string, unknown>): { code?: string; invitation?: string } => ({
    ...validateLinkSearch(search),
    invitation: typeof search.invitation === 'string' ? search.invitation : undefined,
  }),
  component: ManagerInvitationPage,
})

// The code stays in the address until the server has answered: the way back from the Profile picker
// and a reload need it. Then the invitation that it opens takes its place.
function ManagerInvitationPage() {
  const { invitation, code } = Route.useSearch()
  const navigate = useNavigate()
  const router = useRouter()
  return (
    <ManagerInvitationScreen
      // Back to a link that was left before its answer asks about its code again.
      key={code}
      invitationId={invitation}
      code={code}
      onAnswered={(found) => {
        // The answer must not call back a person who is on the way to another page.
        const { search } = router.latestLocation
        if (!('code' in search) || search.code !== code) return
        void navigate({ to: '/manager-invitation', search: { invitation: found }, replace: true })
      }}
    />
  )
}
