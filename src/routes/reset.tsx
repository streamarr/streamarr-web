import { AuthShell } from '../ui/AuthShell'
import { createFileRoute, redirect } from '@tanstack/react-router'
import { ResetPasswordScreen } from '../auth/ResetPasswordScreen'

export const Route = createFileRoute('/reset')({
  beforeLoad: ({ location }) => {
    if ('code' in location.search) throw redirect({ to: '/reset', replace: true })
  },
  component: Reset,
})

function Reset() {
  return (
    <AuthShell>
      <ResetPasswordScreen />
    </AuthShell>
  )
}
