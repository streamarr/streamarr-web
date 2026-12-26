import { useApolloClient } from '@apollo/client/react'
import { useLocation } from '@tanstack/react-router'
import { retryMessage } from '../api/retryMessage'
import { AuthApiError } from '../auth/api'
import { useAuth } from '../auth/AuthProvider'
import { isSessionRefusal } from '../auth/refusals'
import { useSignInAgain } from '../auth/useSignInAgain'
import {
  DeleteProfileDocument,
  ProfileManagersDocument,
  ProfileSharesDocument,
} from '../graphql/generated/graphql'
import { readQueriesAgain } from '../graphql/readAgain'
import { requestFailureMessage } from '../graphql/requestErrors'
import { refusalsIn, userErrorMessage } from '../graphql/userErrors'
import { theProfile, type SettingsProfile } from './settingsProfile'
import { useProfileRight } from './useProfileRight'

const UNCHECKED = "Couldn't check your password. Try again."
// The server's own words are for a sign-in, and name an email that nobody asked for.
const WRONG_PASSWORD = "That isn't the password of your Account."

/** Why a Profile isn't deleted, and whether the password is what the person must change. */
export interface DeletionFailure {
  words: string
  ofPassword: boolean
}

/** Deletes a Profile once the Account's password is confirmed. */
export function useProfileDeletion(
  profile: SettingsProfile,
  readManagedAgain: () => Promise<void>,
  /** Called once the Profile is deleted, before the client forgets it. */
  onDeleted: () => void,
) {
  const client = useApolloClient()
  const { confirmPassword } = useAuth()
  const signInAgain = useSignInAgain()
  const page = useLocation({ select: ({ href }) => href })
  const right = useProfileRight(profile.id, readManagedAgain)

  async function passwordFailure(password: string): Promise<DeletionFailure | null> {
    try {
      await confirmPassword(password)
      return null
    } catch (error) {
      if (isSessionRefusal(error)) signInAgain(page)
      return { words: wordsFor(error), ofPassword: isWrongPassword(error) }
    }
  }

  async function deletionFailure(): Promise<DeletionFailure | null> {
    try {
      const variables = { input: { profileId: profile.id } }
      const { data } = await client.mutate({ mutation: DeleteProfileDocument, variables })
      const refusals = refusalsIn(data?.deleteProfile)
      if (refusals.length === 0) return null
      right.heed(refusals)
      return { words: refusals.map(userErrorMessage).join(' '), ofPassword: false }
    } catch (error) {
      const unconfirmed = `Couldn't confirm that ${theProfile(profile)} was deleted. Try again.`
      return { words: requestFailureMessage(error, unconfirmed), ofPassword: false }
    }
  }

  /** Resolves to null once the Profile is deleted, and otherwise to why it isn't. */
  return async function deleteWith(password: string): Promise<DeletionFailure | null> {
    const refused = await passwordFailure(password)
    if (refused) return refused
    const failure = await deletionFailure()
    if (failure === null) {
      onDeleted()
      right.end()
      return null
    }
    // Something else is in the way by now, or the server deleted it and its answer is lost.
    void readQueriesAgain(client, [ProfileManagersDocument, ProfileSharesDocument])
    right.readAgain()
    return failure
  }
}

function isWrongPassword(error: unknown): boolean {
  return error instanceof AuthApiError && error.code === 'INVALID_CREDENTIALS'
}

function wordsFor(error: unknown): string {
  if (isWrongPassword(error)) return WRONG_PASSWORD
  if (!(error instanceof AuthApiError)) return UNCHECKED
  return retryMessage(error) ?? error.serverMessage ?? UNCHECKED
}
