import { useApolloClient } from '@apollo/client/react'
import { isForbidden } from '../graphql/errorRouting'
import {
  InviteProfileManagerDocument,
  type InviteProfileManagerInput,
  type InviteProfileManagerMutation,
} from '../graphql/generated/graphql'
import { requestFailureMessage } from '../graphql/requestErrors'
import { sendBesideClient } from '../graphql/sendBesideClient'
import { refusalsIn, userErrorMessage } from '../graphql/userErrors'
import type { SettingsProfile } from './settingsProfile'
import { useProfileRight } from './useProfileRight'

export type IssuedInvitation = NonNullable<
  NonNullable<InviteProfileManagerMutation['inviteProfileManager']>['issued']
>

/** What came of an invitation: the invitation with its code, or why there is none. */
export type InviteAnswer =
  { kind: 'issued'; issued: IssuedInvitation } | { kind: 'failed'; words: string }

/** Changes who manages a Profile. */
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

  return {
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
