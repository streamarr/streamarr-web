import type { ApolloCache } from '@apollo/client'
import { useApolloClient } from '@apollo/client/react'
import { isForbidden } from '../graphql/errorRouting'
import {
  MeDocument,
  ProfileDetailsDocument,
  ProfileDetailsFieldsFragmentDoc,
  RemoveProfilePinDocument,
  RenameProfileDocument,
  SetProfilePinDocument,
  type ProfileDetailsFieldsFragment,
  type ProfileManagersOnlyReason,
} from '../graphql/generated/graphql'
import { readQueriesAgain } from '../graphql/readAgain'
import { isAnswerLost, requestFailureMessage } from '../graphql/requestErrors'
import { sendBesideClient } from '../graphql/sendBesideClient'
import { refusalsIn, userErrorMessage, type UserErrorLike } from '../graphql/userErrors'
import { theProfile, type SettingsProfile } from './settingsProfile'
import { dropManagedProfile } from './useManagedProfiles'

interface Refusal extends UserErrorLike {
  readonly reason?: ProfileManagersOnlyReason
}

interface Answer {
  readonly profile?: ProfileDetailsFieldsFragment | null
  readonly userErrors: readonly Refusal[]
}

/** The refusals of someone who may no longer change the Profile. */
const ENDS_THE_RIGHT = new Set<string | undefined>([
  'ProfileManagersOnlyError',
  'ProfileNotFoundError',
])

/**
 * Changes a Profile's name and PIN. Each change resolves to null once the server made it, and
 * otherwise to the words that say why it isn't made.
 */
export function useProfileChanges(
  profile: SettingsProfile,
  /** Asks the server again whom the Account manages. */
  readManagedAgain: () => Promise<void>,
) {
  const client = useApolloClient()

  // The top bar and the Profile picker read the same Profile from the session's own answer.
  function readAgain() {
    void readQueriesAgain(client, [ProfileDetailsDocument, MeDocument])
    void readManagedAgain()
  }

  async function change(
    send: () => Promise<Answer | null | undefined>,
    /** What the page says when no answer comes, as the server may have made the change. */
    unconfirmed: string,
    wordsFor: (refusal: UserErrorLike) => string = userErrorMessage,
  ): Promise<string | null> {
    try {
      const answer = await send()
      const refusal = refusalsIn(answer).at(0)
      if (!refusal && answer?.profile) keep(client.cache, answer.profile)
      if (refusal && ENDS_THE_RIGHT.has(refusal.__typename))
        setAside(client.cache, profile.id, refusal)
      readAgain()
      return refusal ? wordsFor(refusal) : null
    } catch (error) {
      // The server may have made the change, or refused it because the right has ended.
      if (isAnswerLost(error) || isForbidden(error)) readAgain()
      return requestFailureMessage(error, unconfirmed)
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

/**
 * Sets aside what the client knows of a Profile that the Account may no longer change. The refusal
 * says it, so the page doesn't wait for the reads that follow, which can fail.
 */
function setAside(cache: ApolloCache, profileId: string, { reason }: Refusal) {
  cache.updateQuery({ query: ProfileDetailsDocument, variables: { profileId } }, (held) => ({
    // An admin still reads a Profile that is no longer restricted.
    profileAdministration:
      reason === 'NOT_RESTRICTED' && held?.profileAdministration
        ? { ...held.profileAdministration, restricted: false, readerAuthority: null }
        : null,
  }))
  dropManagedProfile(cache, profileId)
}
