import { useApolloClient, useQuery } from '@apollo/client/react'
import { useEffect, useEffectEvent, useMemo, useState } from 'react'
import {
  ManagerInvitationChangedDocument,
  ProfileManagerChangedDocument,
  ProfileManagersDocument,
} from '../graphql/generated/graphql'
import { isForbidden } from '../graphql/errorRouting'
import { useLiveList } from '../graphql/liveList'
import { refetchAfterReadsInFlight } from '../graphql/readAgain'
import { responsePathHasError } from '../graphql/responseErrors'
import { useLiveChanges } from '../graphql/useLiveChanges'
import { useNow } from '../identity/useNow'
import {
  createManagerListsUpdater,
  placedPersonKey,
  type Manager,
  type PlacedPerson,
  type WaitingInvitation,
} from './managerLists'

export interface ProfilePeople {
  /** The managers in the server's order, or null until they have been read. */
  managers: readonly Manager[] | null
  /** Whether the server has more managers than it sent. */
  moreManagers: boolean
  invitations: readonly WaitingInvitation[]
  /** Why the latest read failed, if it did. The last answer stays. */
  error: unknown
  readAgain: () => Promise<unknown>
}

/**
 * Who manages a Profile, and the invitations to manage it that wait for an answer, as each changes
 * on the server.
 */
export function useProfileManagers(
  profileId: string,
  {
    onManagesAgain,
  }: {
    /** The person manages the Profile again, and nothing told of the changes in between. */
    onManagesAgain: () => void
  },
): ProfilePeople {
  const client = useApolloClient()
  const variables = useMemo(() => ({ profileId }), [profileId])
  const [applyChange] = useState(createManagerListsUpdater)
  const [refused, setRefused] = useState(false)
  const lists = useLiveList({
    query: ProfileManagersDocument,
    variables,
    keyOf: placedPersonKey,
    apply: (data, change: PlacedPerson) => applyChange(data, change),
  })
  useLiveChanges(
    ProfileManagerChangedDocument,
    ({ data, error }) => {
      const field = 'profileManagerChanged'
      if (!data?.[field] && isForbidden(error)) setRefused(true)
      const placement = readablePlacement(data?.[field]?.placement, error, field)
      if (!placement) return
      lists.receive({ list: 'managers', placement })
      if (placement.__typename === 'ProfileManagerEdge' && placement.node.reader) onManagesAgain()
    },
    { variables, skip: refused },
  )
  useLiveChanges(
    ManagerInvitationChangedDocument,
    ({ data, error }) => {
      const field = 'managerInvitationChanged'
      if (!data?.[field] && isForbidden(error)) setRefused(true)
      const placement = readablePlacement(data?.[field]?.placement, error, field)
      if (placement) lists.receive({ list: 'invitations', placement })
    },
    { variables, skip: refused },
  )
  // A visit shows only the server's answer.
  const query = useQuery(ProfileManagersDocument, {
    variables,
    fetchPolicy: 'network-only',
    context: lists.context,
  })
  const readAgain = () => refetchAfterReadsInFlight(query.observable)
  // The server ends for good what it refuses, and the person can manage the Profile again by the next
  // read. If they don't, that read ends these settings. After a failed one, the next one counts.
  const readListsAgain = useEffectEvent(() => readAgain())
  useEffect(() => {
    if (!refused || query.error) return
    readListsAgain().then(
      () => setRefused(false),
      () => undefined,
    )
  }, [refused, query.error])
  // A failed read can empty `data`, and the last answer stays beside the failure.
  const answer = query.data ?? query.previousData
  // By then the client may have changed what it holds, which the failed query doesn't show.
  const held =
    query.error && answer && client.readQuery({ query: ProfileManagersDocument, variables })
  const data = held || answer
  const invited = data?.pendingManagerInvitationsForProfile.edges.map(({ node }) => node) ?? []
  const now = useNow(invited.map(({ expiresAt }) => expiresAt))

  return {
    managers: data?.profileManagers.edges.map(({ node }) => node) ?? null,
    moreManagers: data?.profileManagers.pageInfo.hasNextPage ?? false,
    invitations: invited.filter(
      // The answer to a cancel says so before the list is read again.
      ({ status, expiresAt }) => status === 'PENDING' && Date.parse(expiresAt) > now.getTime(),
    ),
    error: query.error,
    readAgain,
  }
}

/**
 * Where a change places an item, or null when the place came unread or this client doesn't know it,
 * as of a later server. The transport reports an unread change missed, and the query reads again.
 */
function readablePlacement<TPlacement extends object>(
  placement: TPlacement | null | undefined,
  error: unknown,
  field: string,
): TPlacement | null {
  if (!placement || responsePathHasError(error, [field, 'placement'])) return null
  return 'node' in placement || 'nodeId' in placement ? placement : null
}
