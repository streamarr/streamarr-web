import { AuthShell } from '../../ui/AuthShell'
import { createFileRoute, useLocation, useNavigate, useRouter } from '@tanstack/react-router'
import { type ResumeSearch, sanitizeResumeTarget } from '../../auth/resume'
import { Picker } from '../../identity/Picker'

interface PickerSearch extends ResumeSearch {
  profile?: string
}

// The PIN gate is a history entry (?profile=<id>), so deep links, refresh, and Back all just work.
export const Route = createFileRoute('/_authenticated/select-profile')({
  validateSearch: (search: Record<string, unknown>): PickerSearch => ({
    profile: typeof search.profile === 'string' ? search.profile : undefined,
    redirect: sanitizeResumeTarget(search.redirect),
  }),
  component: SelectProfile,
})

function SelectProfile() {
  const router = useRouter()
  const navigate = useNavigate()
  const { profile, redirect } = Route.useSearch()
  const { session } = Route.useRouteContext()
  const { href } = useLocation()

  // The page that the choice is for takes the picker's place, as it takes the sign-in page's.
  function openChosen() {
    if (redirect) {
      router.history.replace(redirect)
      return
    }
    void navigate({ to: '/' })
  }

  return (
    <AuthShell width={640}>
      <Picker
        pinProfileId={profile}
        onPinRequested={(profileId) =>
          navigate({ to: '/select-profile', search: { profile: profileId, redirect } })
        }
        onPinDismissed={() =>
          navigate({ to: '/select-profile', search: { redirect }, replace: true })
        }
        onProfileSelected={openChosen}
        onUnauthenticated={() => {
          // Record the eviction first, or /login's cached-session gate would bounce straight back.
          session.markAnonymous()
          return navigate({ to: '/login', search: { redirect: href } })
        }}
      />
    </AuthShell>
  )
}
