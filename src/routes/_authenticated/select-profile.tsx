import { AuthShell } from '../../ui/AuthShell'
import { createFileRoute, useNavigate, useRouter } from '@tanstack/react-router'
import { type ResumeSearch, sanitizeResumeTarget } from '../../auth/resume'
import { useSignInAgain } from '../../auth/useSignInAgain'
import { Picker } from '../../identity/Picker'

interface PickerSearch extends ResumeSearch {
  profile?: string
}

// The PIN gate has an address of its own (?profile=<id>), so a deep link and a refresh open it.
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
  const signInAgain = useSignInAgain()

  // The page that the choice is for takes the picker's place, as it takes the sign-in page's.
  function openChosen() {
    // Back can leave the picker while a PIN is on its way. The person then stays where they went.
    const [, , open] = router.getMatchedRoutes(router.latestLocation.pathname)
    if (open?.id !== Route.id) return
    if (redirect) {
      router.history.replace(redirect)
      return
    }
    void navigate({ to: '/' })
  }

  // Back leads from the gate to the grid. A choice for another page takes the grid's place instead,
  // because the grid's address holds any code that the page's address carries.
  function openGate(profileId: string) {
    void navigate({
      to: '/select-profile',
      search: { profile: profileId, redirect },
      replace: redirect !== undefined,
    })
  }

  return (
    <AuthShell width={640}>
      <Picker
        pinProfileId={profile}
        onPinRequested={openGate}
        onPinDismissed={() =>
          navigate({ to: '/select-profile', search: { redirect }, replace: true })
        }
        onProfileSelected={openChosen}
        onUnauthenticated={() => signInAgain()}
      />
    </AuthShell>
  )
}
