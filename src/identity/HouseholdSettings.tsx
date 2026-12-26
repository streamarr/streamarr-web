import { useQuery } from '@apollo/client/react'
import { Alert, Center, Loader } from '@mantine/core'
import { Link } from '@tanstack/react-router'
import { useCallback } from 'react'
import { MeDocument } from '../graphql/generated/graphql'
import { requestFailureMessage } from '../graphql/requestErrors'
import { FailurePanel } from '../ui/Failure'
import { SettingsLayout, type SettingsSection } from '../ui/SettingsLayout'
import { useSwitchFocus } from '../ui/SwitchFocusProvider'
import { administersHousehold, canManageHousehold } from './householdAccess'
import { WatchingElsewhere } from './WatchingElsewhere'

// In the order an admin uses them: give out a code, answer the request it brings, and look after
// what is shared from then on.
function sectionsOf(household: string): readonly SettingsSection[] {
  return [
    {
      to: '/settings/household/codes',
      icon: 'share-code',
      label: 'Share codes',
      region: 'Share codes',
    },
    {
      to: '/settings/household/pending-share-requests',
      icon: 'share-requests',
      label: 'Pending share requests',
      region: 'Pending share requests',
    },
    {
      to: '/settings/household/visitors',
      icon: 'visitors',
      label: `Shared with ${household}`,
      region: `Shared with ${household}`,
    },
  ]
}

/**
 * The settings of the Household that the Account is a member of. Its sections mount only after
 * the server confirms, on entry, that the Account is one of its admins and is watching there.
 */
export function HouseholdSettings() {
  const { data, error, refetch } = useQuery(MeDocument, {
    fetchPolicy: 'network-only',
  })
  // The button that switched here is gone, so the page that it asked for takes the focus.
  const switchFocus = useSwitchFocus()
  const takeFocus = useCallback(
    (page: HTMLElement | null) => switchFocus?.take('household-settings', page),
    [switchFocus],
  )

  if (error)
    return (
      <FailurePanel onRetry={refetch}>
        {requestFailureMessage(error, "Couldn't confirm your access to Household settings.")}
      </FailurePanel>
    )
  if (!data)
    return (
      <Center h={200}>
        <Loader role="status" aria-label="Checking Household settings access" />
      </Center>
    )
  if (!administersHousehold(data.me))
    return (
      <Alert role="alert">
        Household settings are available to Household admins using an account session.{' '}
        <Link to="/">Back to Home</Link>
      </Alert>
    )

  if (!canManageHousehold(data.me)) return <WatchingElsewhere me={data.me} />

  return (
    <SettingsLayout
      title={`${data.me.household.name} settings`}
      sections={sectionsOf(data.me.household.name)}
      pageRef={takeFocus}
    />
  )
}
