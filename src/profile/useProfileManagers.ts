import { useApolloClient, useQuery } from '@apollo/client/react'
import {
  ProfileManagersDocument,
  type ManagerInvitationFieldsFragment,
  type ProfileManagersQuery,
} from '../graphql/generated/graphql'
import { readQueriesAgain, refetchAfterReadsInFlight } from '../graphql/readAgain'
import { useMe } from '../identity/useMe'
import { useNow } from '../identity/useNow'
import { canReadNotifications } from '../notifications/notificationAccess'
import type { PlacedNotification } from '../notifications/notificationList'
import { useNotificationChanges } from '../notifications/useNotificationChanges'

export type Manager = ProfileManagersQuery['profileManagers']['edges'][number]['node']
export type WaitingInvitation = ManagerInvitationFieldsFragment

export interface ProfilePeople {
  /** The managers in the server's order, or null until they have been read. */
  managers: readonly Manager[] | null
  invitations: readonly WaitingInvitation[]
  /** Why the latest read failed, if it did. The last answer stays. */
  error: unknown
  readAgain: () => Promise<unknown>
}

function tellsOfAnAnswer(placed: PlacedNotification): boolean {
  return (
    placed.__typename === 'NotificationEdge' &&
    placed.node.__typename === 'ProfileManagerInvitationAnsweredNotification'
  )
}

/** Who manages a Profile, and the invitations to manage it that wait for an answer. */
export function useProfileManagers(profileId: string): ProfilePeople {
  const client = useApolloClient()
  const session = useMe().data?.me
  // The server announces no change of these lists, but the sender of an invitation hears of its answer.
  useNotificationChanges(
    (placed) => {
      if (placed.some(tellsOfAnAnswer)) void readQueriesAgain(client, [ProfileManagersDocument])
    },
    { skip: !canReadNotifications(session), followed: true },
  )
  // Both change elsewhere, so a visit shows only the server's answer.
  const variables = { profileId }
  const query = useQuery(ProfileManagersDocument, { variables, fetchPolicy: 'network-only' })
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
    invitations: invited.filter(
      // The answer to a cancel says so before the list is read again.
      ({ status, expiresAt }) => status === 'PENDING' && Date.parse(expiresAt) > now.getTime(),
    ),
    error: query.error,
    readAgain: () => refetchAfterReadsInFlight(query.observable),
  }
}
