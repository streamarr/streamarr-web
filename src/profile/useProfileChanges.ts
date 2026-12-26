import type { ApolloCache } from '@apollo/client'
import { useApolloClient } from '@apollo/client/react'
import { isForbidden } from '../graphql/errorRouting'
import {
  ProfileDetailsFieldsFragmentDoc,
  RemoveProfilePinDocument,
  RenameProfileDocument,
  SetProfilePinDocument,
  type ProfileDetailsFieldsFragment,
} from '../graphql/generated/graphql'
import { isAnswerLost, refusalOfFailure, type Refusal } from '../graphql/requestErrors'
import { sendBesideClient } from '../graphql/sendBesideClient'
import { refusalsIn, userErrorMessage, type UserErrorLike } from '../graphql/userErrors'
import { theProfile, type SettingsProfile } from './settingsProfile'
import { useProfileRight, type Refusal as RightRefusal } from './useProfileRight'

interface Answer {
  readonly profile?: ProfileDetailsFieldsFragment | null
  readonly userErrors: readonly RightRefusal[]
}

/**
 * Changes a Profile's name and PIN. Each change resolves to null once the server made it, and
 * otherwise to why it isn't made, or may not have been.
 */
export function useProfileChanges(
  profile: SettingsProfile,
  /** Asks the server again whom the Account manages. */
  readManagedAgain: () => Promise<void>,
) {
  const client = useApolloClient()
  const right = useProfileRight(profile.id, readManagedAgain)

  async function change(
    send: () => Promise<Answer | null | undefined>,
    /** What the page says when no answer comes, as the server may have made the change. */
    unconfirmed: string,
    wordsFor: (refusal: UserErrorLike) => string = userErrorMessage,
  ): Promise<Refusal | null> {
    try {
      const answer = await send()
      const refusals = refusalsIn(answer)
      const refusal = refusals.at(0)
      if (!refusal && answer?.profile) keep(client.cache, answer.profile)
      right.heed(refusals)
      right.readAgain()
      return refusal ? { words: wordsFor(refusal), byServer: true } : null
    } catch (error) {
      // The server may have made the change, or refused it because the right has ended.
      if (isAnswerLost(error) || isForbidden(error)) right.readAgain()
      return refusalOfFailure(error, unconfirmed)
    }
  }

  return {
    rename: (name: string) =>
      change(
        async () => {
          const { data } = await client.mutate({
            mutation: RenameProfileDocument,
            variables: { input: { profileId: profile.id, name } },
          })
          return data?.renameProfile
        },
        "Couldn't confirm that the name was saved. Save it again.",
        // The server doesn't say in which Household the other Profile is.
        (refusal) =>
          refusal.__typename === 'ProfileNameTakenError'
            ? `Another Profile in a Household where ${theProfile(profile)} is available already has the name "${name}".`
            : userErrorMessage(refusal),
      ),
    setPin: (pin: string) =>
      change(async () => {
        const input = { profileId: profile.id, pin }
        return (await sendBesideClient(client, SetProfilePinDocument, { input }))?.setProfilePin
      }, "Couldn't confirm that the PIN was saved. Save it again."),
    removePin: () =>
      change(
        async () => {
          const { data } = await client.mutate({
            mutation: RemoveProfilePinDocument,
            variables: { input: { profileId: profile.id } },
          })
          return data?.removeProfilePin
        },
        "Couldn't confirm that the PIN was removed. Try again.",
        (refusal) =>
          refusal.__typename === 'ProfilePinRequiredError'
            ? `The PIN is still set. ${userErrorMessage(refusal)}`
            : userErrorMessage(refusal),
      ),
  }
}

/** Shows what the server saved wherever the client shows the Profile, before it is read again. */
function keep(cache: ApolloCache, saved: ProfileDetailsFieldsFragment) {
  cache.writeFragment({
    id: cache.identify(saved),
    fragment: ProfileDetailsFieldsFragmentDoc,
    data: saved,
  })
  cache.modify({
    id: cache.identify({ __typename: 'SelectableProfile', id: saved.id }),
    fields: {
      name: () => saved.name,
      pinConfigured: () => saved.pinConfigured,
      // Only the want of a PIN locks a Profile.
      locked: (locked: boolean) => locked && !saved.pinConfigured,
    },
  })
}
