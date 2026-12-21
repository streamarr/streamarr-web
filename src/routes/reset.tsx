import { AuthShell } from '../ui/AuthShell'
import { createFileRoute, redirect } from '@tanstack/react-router'
import { ResetPasswordScreen } from '../auth/ResetPasswordScreen'

export const Route = createFileRoute('/reset')({
  validateSearch: (search: Record<string, unknown>): { method?: 'offline' } =>
    search.method === 'offline' ? { method: 'offline' } : {},
  beforeLoad: ({ location }) => {
    if ('code' in location.search) throw redirect({ to: '/reset', replace: true })
  },
  component: Reset,
})

function Reset() {
  const { method = 'admin' } = Route.useSearch()
  return (
    <AuthShell>
      <ResetPasswordScreen key={method} method={method} />
    </AuthShell>
  )
}
