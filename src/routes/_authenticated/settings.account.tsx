import { Alert, Loader } from '@mantine/core'
import { createFileRoute, Link } from '@tanstack/react-router'
import { requestFailureMessage } from '../../graphql/requestErrors'
import { useMe } from '../../identity/useMe'
import { FailurePanel } from '../../ui/Failure'
import { SettingsLayout } from '../../ui/SettingsLayout'

export const Route = createFileRoute('/_authenticated/settings/account')({
  component: AccountSettings,
})

function AccountSettings() {
  const { data, error, refetch } = useMe()
  if (error) {
    return (
      <FailurePanel onRetry={refetch}>
        {requestFailureMessage(error, 'Couldn’t confirm access to Account settings.')}
      </FailurePanel>
    )
  }
  if (!data) return <Loader role="status" aria-label="Checking account access" />
  if (data.me.deviceBound) {
    return (
      <Alert role="alert">
        Account settings are unavailable on a linked device. <Link to="/">Back to Home</Link>
      </Alert>
    )
  }
  return (
    <SettingsLayout
      key={data.me.accountId}
      title="Account settings"
      sections={[{ to: '/settings/account', icon: 'lock', label: 'Recovery', region: 'Recovery' }]}
    />
  )
}
