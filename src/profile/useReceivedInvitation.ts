import { useApolloClient, useQuery } from '@apollo/client/react'
import {
  AcceptManagerInvitationDocument,
  DeclineManagerInvitationDocument,
  ManagerInvitationDocument,
  type ManagerInvitationFieldsFragment,
} from '../graphql/generated/graphql'
import { readQueriesAgain, refetchAfterReadsInFlight } from '../graphql/readAgain'
import { hasInvalidInputAt, requestFailureMessage } from '../graphql/requestErrors'
import { refusalsIn, userErrorMessage, type UserErrorLike } from '../graphql/userErrors'
import { useMe } from '../identity/useMe'
import { useNow } from '../identity/useNow'
import { canReadNotifications } from '../notifications/notificationAccess'
import { useNotificationChanges } from '../notifications/useNotificationChanges'
import { forgetManagedProfiles } from './useManagedProfiles'

/** The invitation as the page shows it: `none` when there is none, or none that is the reader's. */
export type ReceivedInvitation =
  | { at: 'loading' }
  | { at: 'none' }
  | { at: 'failed'; error: unknown }
  | { at: 'found'; invitation: ManagerInvitationFieldsFragment }

/** An invitation that the reader got, kept current, and the two answers to it. */
export function useReceivedInvitation(invitationId: string | undefined) {
  const client = useApolloClient()
  const session = useMe().data?.me
  // Its Notification changes when it is canceled, expires or is answered on another page.
  useNotificationChanges(() => void readQueriesAgain(client, [ManagerInvitationDocument]), {
    skip: !invitationId || !canReadNotifications(session),
    followed: true,
  })
  const query = useQuery(ManagerInvitationDocument, {
    variables: { invitationId: invitationId ?? '' },
    fetchPolicy: 'network-only',
    skip: !invitationId,
  })
  const invitation = query.data?.managerInvitation ?? null
  const now = useNow([invitation?.expiresAt ?? null])

  function received(): ReceivedInvitation {
    if (!invitationId || hasInvalidInputAt(query.error, 'managerInvitation')) return { at: 'none' }
    if (query.error) return { at: 'failed', error: query.error }
    if (!query.data) return { at: 'loading' }
    if (!invitation?.addressedToReader) return { at: 'none' }
    const over =
      invitation.status === 'PENDING' && Date.parse(invitation.expiresAt) <= now.getTime()
    return { at: 'found', invitation: over ? { ...invitation, status: 'EXPIRED' } : invitation }
  }

  /** Sends an answer. Resolves to null once the server took it, and otherwise to why it did not. */
  async function answerWith(
    send: () => Promise<readonly UserErrorLike[]>,
    unconfirmed: string,
  ): Promise<string | null> {
    try {
      const refusals = await send()
      if (refusals.length === 0) return null
      void readQueriesAgain(client, [ManagerInvitationDocument])
      return refusals.map(userErrorMessage).join(' ')
    } catch (error) {
      // The server may have taken it, though its answer is lost.
      void readQueriesAgain(client, [ManagerInvitationDocument])
      return requestFailureMessage(error, unconfirmed)
    }
  }

  const variables = { input: { invitationId: invitationId ?? '' } }
  return {
    received: received(),
    readAgain: () => refetchAfterReadsInFlight(query.observable),
    accept: () =>
      answerWith(async () => {
        const mutation = AcceptManagerInvitationDocument
        const { data } = await client.mutate({ mutation, variables })
        const refusals = refusalsIn(data?.acceptManagerInvitation)
        // The list from before this names every Profile but the new one.
        if (refusals.length === 0) forgetManagedProfiles(client.cache)
        return refusals
      }, "Couldn't confirm that you accepted the invitation. Try again."),
    decline: () =>
      answerWith(async () => {
        const mutation = DeclineManagerInvitationDocument
        const { data } = await client.mutate({ mutation, variables })
        return refusalsIn(data?.declineManagerInvitation)
      }, "Couldn't confirm that you declined the invitation. Try again."),
  }
}
