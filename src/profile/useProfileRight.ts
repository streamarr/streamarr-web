import type { ApolloCache } from '@apollo/client'
import { useApolloClient } from '@apollo/client/react'
import {
  MeDocument,
  ProfileDetailsDocument,
  type ProfileManagersOnlyReason,
} from '../graphql/generated/graphql'
import { readQueriesAgain } from '../graphql/readAgain'
import type { UserErrorLike } from '../graphql/userErrors'
import { dropManagedProfile } from './useManagedProfiles'

export interface Refusal extends UserErrorLike {
  readonly reason?: ProfileManagersOnlyReason
}

/** The refusals of someone who may no longer change the Profile. */
const ENDS_THE_RIGHT = new Set<string | undefined>([
  'ProfileManagersOnlyError',
  'ProfileNotFoundError',
])

/** Keeps the page in step with what the server's answers say of the Account's right to a Profile. */
export function useProfileRight(
  profileId: string,
  /** Asks the server again whom the Account manages. */
  readManagedAgain: () => Promise<void>,
) {
  const client = useApolloClient()
  // The top bar and the Profile picker read the same Profile from the session's own answer.
  function readAgain() {
    void readQueriesAgain(client, [ProfileDetailsDocument, MeDocument])
    void readManagedAgain()
  }

  return {
    readAgain,
    /** Sets the Profile aside once the Account has given up its management. */
    end: () => {
      setAside(client.cache, profileId)
      readAgain()
    },
    /** Sets the Profile aside when one of `refusals` says that the Account may no longer change it. */
    heed: (refusals: readonly Refusal[]) => {
      const ended = refusals.find(({ __typename }) => ENDS_THE_RIGHT.has(__typename))
      if (ended) setAside(client.cache, profileId, ended)
    },
  }
}

/**
 * Sets aside what the client knows of a Profile that the Account may no longer change. The server's
 * answer says it, so the page doesn't wait for the reads that follow, which can fail.
 */
function setAside(cache: ApolloCache, profileId: string, refusal?: Refusal) {
  cache.updateQuery({ query: ProfileDetailsDocument, variables: { profileId } }, (held) => ({
    // An admin still reads a Profile that is no longer restricted.
    profileAdministration:
      refusal?.reason === 'NOT_RESTRICTED' && held?.profileAdministration
        ? { ...held.profileAdministration, restricted: false, readerAuthority: null }
        : null,
  }))
  dropManagedProfile(cache, profileId)
}
