import type { ApolloCache } from '@apollo/client'
import { useApolloClient } from '@apollo/client/react'
import {
  CancelManagerInvitationDocument,
  InviteProfileManagerDocument,
  ManagerInvitationFieldsFragmentDoc,
  ProfileManagersDocument,
  RelinquishProfileManagementDocument,
  RemoveProfileManagerDocument,
  type InviteProfileManagerInput,
  type InviteProfileManagerMutation,
} from '../graphql/generated/graphql'
import { readQueriesAgain } from '../graphql/readAgain'
import { requestFailureMessage } from '../graphql/requestErrors'
import { sendBesideClient } from '../graphql/sendBesideClient'
import { refusalsIn, userErrorMessage, type UserErrorLike } from '../graphql/userErrors'
import { isSameEmail } from './managerInvitation'
import type { SettingsProfile } from './settingsProfile'
import type { WaitingInvitation } from './managerLists'
import { useProfileRight, type Refusal } from './useProfileRight'

export type IssuedInvitation = NonNullable<
  NonNullable<InviteProfileManagerMutation['inviteProfileManager']>['issued']
>

/** What came of an invitation: the invitation with its code, or why there is none. */
export type InviteAnswer =
  | { kind: 'issued'; issued: IssuedInvitation }
  /** `lost` when the server may have made the invitation all the same. */
  | { kind: 'failed'; words: string; lost: boolean }

/**
 * Changes who manages a Profile. A change other than an invitation resolves to the server's
 * refusals, none once it is made.
 */
export function useManagerChanges({
  profile,
  readManagedAgain,
}: {
  profile: SettingsProfile
  /** Asks the server again whom the Account manages. */
  readManagedAgain: () => Promise<void>
}) {
  const client = useApolloClient()
  const right = useProfileRight(profile.id, readManagedAgain)
  const readListsAgain = () => readQueriesAgain(client, [ProfileManagersDocument])

  /** Sends the invitation. Its code reaches only the caller. */
  async function send(email: string): Promise<InviteAnswer> {
    const input: InviteProfileManagerInput = { profileId: profile.id, recipientEmail: email }
    const data = await sendBesideClient(client, InviteProfileManagerDocument, { input })
    const refusals = refusalsIn(data?.inviteProfileManager)
    const issued = data?.inviteProfileManager?.issued
    if (refusals.length === 0 && issued) {
      listInvitation(client.cache, profile.id, issued.invitation)
      return { kind: 'issued', issued }
    }
    right.heed(refusals)
    right.readAgain()
    return { kind: 'failed', words: refusals.map(userErrorMessage).join(' '), lost: false }
  }

  /** Sends a change, and learns from a refusal or a lost answer whether the right has ended. */
  async function change(
    send: () => Promise<readonly Refusal[]>,
  ): Promise<readonly UserErrorLike[]> {
    try {
      const refusals = await send()
      right.heed(refusals)
      if (refusals.length > 0) right.readAgain()
      return refusals
    } catch (error) {
      right.readAgain()
      throw error
    }
  }

  return {
    cancel: (invitationId: string) =>
      change(async () => {
        const input = { invitationId }
        const mutation = CancelManagerInvitationDocument
        const { data } = await client.mutate({ mutation, variables: { input } })
        return refusalsIn(data?.cancelManagerInvitation)
      }),
    remove: (accountId: string) =>
      change(async () => {
        const input = { profileId: profile.id, accountId }
        const mutation = RemoveProfileManagerDocument
        const { data } = await client.mutate({ mutation, variables: { input } })
        const refusals = refusalsIn(data?.removeProfileManager)
        if (refusals.length === 0) unlistManager(client.cache, profile.id, accountId)
        return refusals
      }),
    stop: () =>
      change(async () => {
        const input = { profileId: profile.id }
        const mutation = RelinquishProfileManagementDocument
        const { data } = await client.mutate({ mutation, variables: { input } })
        const refusals = refusalsIn(data?.relinquishProfileManagement)
        // Someone else ended it first, which is what the person asked for.
        const ended = refusals.some(
          ({ __typename }) => __typename === 'ManagementAlreadyRemovedError',
        )
        return ended ? [] : refusals
      }),
    /** Sets the Profile aside once the Account has stopped managing it. */
    end: right.end,
    invite: async (email: string): Promise<InviteAnswer> => {
      try {
        const answer = await send(email)
        if (answer.kind === 'issued') void readListsAgain()
        return answer
      } catch (error) {
        // The server may have made it, though its answer is lost, or the right may have ended.
        right.readAgain()
        void readListsAgain()
        const unconfirmed = `Couldn't confirm that ${email} was invited. Send the invitation again. It takes the place of the first one.`
        return { kind: 'failed', words: requestFailureMessage(error, unconfirmed), lost: true }
      }
    },
  }
}

/** Takes a removed manager, and what the server canceled with them, out of the client's lists. */
function unlistManager(cache: ApolloCache, profileId: string, accountId: string) {
  cache.updateQuery({ query: ProfileManagersDocument, variables: { profileId } }, (held) => {
    if (!held) return held
    const { profileManagers: managers, pendingManagerInvitationsForProfile: waiting } = held
    return {
      ...held,
      profileManagers: {
        ...managers,
        edges: managers.edges.filter(({ node }) => node.accountId !== accountId),
      },
      pendingManagerInvitationsForProfile: {
        ...waiting,
        edges: waiting.edges.filter(({ node }) => node.inviterAccountId !== accountId),
      },
    }
  })
}

/**
 * Puts a new invitation into the list that the client holds, for when no read of it follows: what is
 * canceled with a manager, and what keeps a Profile from being deleted, go by that list.
 */
function listInvitation(cache: ApolloCache, profileId: string, invitation: WaitingInvitation) {
  const known = cache.readFragment({
    fragment: ManagerInvitationFieldsFragmentDoc,
    fragmentName: 'ManagerInvitationFields',
    from: invitation,
  })
  // The person can have canceled it before this answer came.
  if (known && known.status !== 'PENDING') return
  cache.updateQuery({ query: ProfileManagersDocument, variables: { profileId } }, (held) => {
    if (!held) return held
    const { pendingManagerInvitationsForProfile: waiting } = held
    // Its own change can come before this answer.
    if (waiting.edges.some(({ node }) => node.id === invitation.id)) return held
    // The server lets one invitation wait for an email.
    const others = waiting.edges.filter(
      ({ node }) => !isSameEmail(node.recipientEmail, invitation.recipientEmail),
    )
    // The newest comes first, and the server's own edge takes the place of this one.
    const place = { __typename: 'ManagerInvitationEdge' as const, cursor: '', orderKey: '' }
    const edges = [{ ...place, node: invitation }, ...others]
    return { ...held, pendingManagerInvitationsForProfile: { ...waiting, edges } }
  })
}
