import { useQuery } from '@apollo/client/react'
import { Center, Loader } from '@mantine/core'
import { Navigate } from '@tanstack/react-router'
import { PendingShareRequestCountDocument } from '../graphql/generated/graphql'
import { useMe } from './useMe'

/**
 * Where Household settings open: on the pending share requests when there are any, and on the
 * share codes otherwise, also when the server cannot count the requests.
 */
export function HouseholdSettingsStart() {
  const me = useMe()
  const householdId = me.data?.me.household.id
  // The Profile menu keeps this count current, so the two never point at different pages.
  const { data, loading } = useQuery(PendingShareRequestCountDocument, {
    variables: { householdId: householdId ?? '' },
    skip: householdId === undefined,
  })

  if (loading || householdId === undefined) {
    return (
      <Center h={200}>
        <Loader role="status" aria-label="Loading Household settings" />
      </Center>
    )
  }
  const pending = data?.householdAdministration?.pendingShareRequestCount ?? 0
  return (
    <Navigate
      to={pending > 0 ? '/settings/household/pending-share-requests' : '/settings/household/codes'}
      replace
    />
  )
}
