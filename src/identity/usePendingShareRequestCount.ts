import { useQuery } from '@apollo/client/react'
import { useMemo } from 'react'
import {
  PendingShareRequestCountDocument,
  PendingShareRequestCountChangedDocument,
  type PendingShareRequestCountQuery,
} from '../graphql/generated/graphql'
import { useLiveList } from '../graphql/liveList'
import { useLiveChanges } from '../graphql/useLiveChanges'

/**
 * The server's whole count of pending share requests, kept current even before the first read
 * succeeds.
 */
export function usePendingShareRequestCount({
  householdId,
  skip,
}: {
  householdId: string
  skip: boolean
}): number {
  const variables = useMemo(() => ({ householdId }), [householdId])
  const live = useLiveList({
    query: PendingShareRequestCountDocument,
    variables,
    keyOf: () => 'pendingShareRequestCount',
    apply: (_data, count: number) => counted(count),
    wholeAnswerFrom: counted,
  })
  useLiveChanges(
    PendingShareRequestCountChangedDocument,
    ({ data }) => {
      const count = data?.profileShareChanged?.pendingShareRequestCount
      if (typeof count === 'number') live.receive(count)
    },
    { skip, variables },
  )
  const { data } = useQuery(PendingShareRequestCountDocument, {
    variables,
    skip,
    context: live.context,
    fetchPolicy: 'cache-and-network',
  })
  return skip ? 0 : (data?.householdAdministration?.pendingShareRequestCount ?? 0)
}

function counted(pendingShareRequestCount: number): PendingShareRequestCountQuery {
  return {
    householdAdministration: { __typename: 'HouseholdAdministration', pendingShareRequestCount },
  }
}
