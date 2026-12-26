import { useApolloClient } from '@apollo/client/react'
import { isForbidden } from '../graphql/errorRouting'
import {
  CancelManagerInvitationDocument,
  InviteProfileManagerDocument,
  RelinquishProfileManagementDocument,
  RemoveProfileManagerDocument,
  type InviteProfileManagerInput,
  type InviteProfileManagerMutation,
} from '../graphql/generated/graphql'
import { requestFailureMessage } from '../graphql/requestErrors'
import { sendBesideClient } from '../graphql/sendBesideClient'
import { refusalsIn, userErrorMessage, type UserErrorLike } from '../graphql/userErrors'
import type { SettingsProfile } from './settingsProfile'
import { useProfileRight, type Refusal } from './useProfileRight'

export type IssuedInvitation = NonNullable<
  NonNullable<InviteProfileManagerMutation['inviteProfileManager']>['issued']
>

/** What came of an invitation: the invitation with its code, or why there is none. */
export type InviteAnswer =
  { kind: 'issued'; issued: IssuedInvitation } | { kind: 'failed'; words: string }

/**
 * Changes who manages a Profile. A change other than an invitation resolves to the server's
 * refusals, none once it is made.
 */
export function useManagerChanges({
  profile,
  readManagedAgain,
  readListsAgain,
}: {
  profile: SettingsProfile
  /** Asks the server again whom the Account manages. */
  readManagedAgain: () => Promise<void>
  /** Reads the managers and the invitations that wait again. */
  readListsAgain: () => Promise<unknown>
}) {
  const client = useApolloClient()
  const right = useProfileRight(profile.id, readManagedAgain)

  /** Sends the invitation. Its code reaches only the caller. */
  async function send(email: string): Promise<InviteAnswer> {
    const input: InviteProfileManagerInput = { profileId: profile.id, email }
    const data = await sendBesideClient(client, InviteProfileManagerDocument, { input })
    const refusals = refusalsIn(data?.inviteProfileManager)
    const issued = data?.inviteProfileManager?.issued
    if (refusals.length === 0 && issued) return { kind: 'issued', issued }
    right.heed(refusals)
    right.readAgain()
    return { kind: 'failed', words: refusals.map(userErrorMessage).join(' ') }
  }

  function heeded(refusals: readonly Refusal[]): readonly UserErrorLike[] {
    right.heed(refusals)
    if (refusals.length > 0) right.readAgain()
    return refusals
  }

  return {
    cancel: async (invitationId: string) => {
      const input = { invitationId }
      const mutation = CancelManagerInvitationDocument
      const { data } = await client.mutate({ mutation, variables: { input } })
      return heeded(refusalsIn(data?.cancelManagerInvitation))
    },
    remove: async (accountId: string) => {
      const input = { profileId: profile.id, accountId }
      const mutation = RemoveProfileManagerDocument
      const { data } = await client.mutate({ mutation, variables: { input } })
      return heeded(refusalsIn(data?.removeProfileManager))
    },
    stop: async () => {
      const input = { profileId: profile.id }
      const mutation = RelinquishProfileManagementDocument
      const { data } = await client.mutate({ mutation, variables: { input } })
      const refusals = refusalsIn(data?.relinquishProfileManagement)
      // Someone else ended it first, which is what the person asked for.
      if (refusals.some(({ __typename }) => __typename === 'ManagementAlreadyRemovedError'))
        return []
      return heeded(refusals)
    },
    /** Sets the Profile aside once the Account has stopped managing it. */
    end: right.end,
    invite: async (email: string): Promise<InviteAnswer> => {
      try {
        const answer = await send(email)
        if (answer.kind === 'issued') await readListsAgain().catch(() => undefined)
        return answer
      } catch (error) {
        if (isForbidden(error)) right.readAgain()
        // The server may have made it, though its answer is lost.
        void readListsAgain().catch(() => undefined)
        const unconfirmed = `Couldn't confirm that ${email} was invited. Send the invitation again. It takes the place of the first one.`
        return { kind: 'failed', words: requestFailureMessage(error, unconfirmed) }
      }
    },
  }
}
