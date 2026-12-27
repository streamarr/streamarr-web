import { useApolloClient } from '@apollo/client/react'
import { createContext, type ReactNode, useCallback, useContext, useMemo, useState } from 'react'
import {
  type AcceptInvitationInput,
  AuthApiError,
  acceptInvitation as apiAcceptInvitation,
  confirmPassword as apiConfirmPassword,
  type AuthTokens,
  login as apiLogin,
  logout as apiLogout,
  selectHousehold as apiSelectHousehold,
  selectProfile as apiSelectProfile,
  setup as apiSetup,
  type LoginInput,
  type SetupInput,
} from './api'
import {
  beginIdentitySwitch,
  holdOperations,
  OperationOfEarlierIdentityError,
  watchCurrentIdentity,
} from '../graphql/client'
import type { SubscriptionTransport } from '../graphql/subscriptionTransport'
import { postCsrfTokenToServiceWorker } from './csrf'
import { isSessionRefusal } from './refusals'
import type { RenewalBridge } from './renewalBridge'
import type { SessionStore } from './session'

export interface Session {
  scope: string
  accessTokenExpiresAt: string
}

export interface HouseholdSwitchOptions {
  /** The Profile to select in the Household, as part of the same switch. */
  profileId?: string
  /**
   * Opens the page that the person sees next. No page reads until it settles, so a page that needs
   * a Profile can leave where the Household has none selected yet.
   */
  openNext?: (arrival: { profileSelected: boolean }) => Promise<void> | undefined
}

/** The parts of a switch that its requests decide on: see `switchIdentity`. */
interface SwitchUnderway {
  /** False once a sign-in, a sign-out or another switch has taken this one's place. */
  isCurrent: () => boolean
  /** Called when a request has switched the session, so a later refusal cannot undo it. */
  switched: () => void
}

interface AuthContextValue {
  session: Session | null
  login: (input: LoginInput) => Promise<AuthTokens>
  setup: (input: SetupInput) => Promise<AuthTokens>
  acceptInvitation: (input: AcceptInvitationInput) => Promise<AuthTokens>
  /**
   * Rejects only when the server refuses the Household or the session has ended. A Profile that is
   * refused there leaves the switch made, and `openNext` learns that none is selected.
   */
  selectHousehold: (householdId: string, options?: HouseholdSwitchOptions) => Promise<AuthTokens>
  selectProfile: (profileId: string, pin?: string) => Promise<AuthTokens>
  /** Confirms the Account's password, for a change that needs it confirmed a short time ago. */
  confirmPassword: (password: string) => Promise<AuthTokens>
  logout: () => Promise<void>
}

const AuthContext = createContext<AuthContextValue | null>(null)

// The answer to a switch that a sign-in or a sign-out overtook. The page that waited for it has
// closed, and what it would do next, as opening a page or sign-in, would happen to someone else.
// Each switch gets its own, which is forgotten with the page; one for all would keep every page.
const noAnswer = () => new Promise<never>(() => {})

export function AuthProvider({
  sessionStore,
  renewal,
  subscriptions,
  children,
}: Readonly<{
  sessionStore: SessionStore
  renewal: Pick<RenewalBridge, 'adoptExpiry' | 'stop'>
  subscriptions: Pick<SubscriptionTransport, 'stop' | 'replaceSocket'>
  children: ReactNode
}>) {
  const [session, setSession] = useState<Session | null>(null)

  const apollo = useApolloClient()

  // The worker can read neither cookie, so every credential-issuing response hands it the
  // expiry and the CSRF token.
  const adopt = useCallback(
    (tokens: AuthTokens): AuthTokens => {
      sessionStore.markAuthenticated()
      setSession({ scope: tokens.scope, accessTokenExpiresAt: tokens.accessTokenExpiresAt })
      renewal.adoptExpiry(tokens.accessTokenExpiresAt)
      postCsrfTokenToServiceWorker()
      return tokens
    },
    [renewal, sessionStore],
  )

  // The document may have served another Account: clearStore, not resetStore — nothing should
  // be watching, and a refetch failure must not fail a sign-in that already succeeded.
  const adoptNewIdentity = useCallback(
    async (tokens: AuthTokens): Promise<AuthTokens> => {
      await apollo.clearStore()
      return adopt(tokens)
    },
    [adopt, apollo],
  )

  const login = useCallback(
    (input: LoginInput) => apiLogin(input).then(adoptNewIdentity),
    [adoptNewIdentity],
  )
  const setup = useCallback(
    (input: SetupInput) => apiSetup(input).then(adoptNewIdentity),
    [adoptNewIdentity],
  )
  const acceptInvitation = useCallback(
    (input: AcceptInvitationInput) => apiAcceptInvitation(input).then(adoptNewIdentity),
    [adoptNewIdentity],
  )
  // A different Household or Profile is a different identity: nothing cached survives the switch.
  // The socket keeps the authority it opened with, so it goes first; otherwise its next frame could
  // land in the cache the refetch is rebuilding.
  const forgetEarlierIdentity = useCallback(
    async (openNext?: () => Promise<void> | undefined) => {
      subscriptions.replaceSocket()
      // Reset callbacks run once the store is empty, and the open pages read after they settle.
      const stopListening = apollo.onResetStore(async () => {
        stopListening()
        const opening = openNext?.()
        if (!opening) return
        // The reset mounts the open page anew. Its reads would fail in front of the person before
        // the next page takes its place, so they wait until it has.
        const sendHeld = holdOperations(apollo)
        try {
          await opening
        } finally {
          sendHeld()
        }
      })
      // The reset rejects when an open page cannot read again, or closes before its answer. The
      // page shows its own failure, and the switch has been made either way.
      await apollo.resetStore().catch(() => undefined)
    },
    [apollo, subscriptions],
  )
  const switchIdentity = useCallback(
    async (
      request: (underway: SwitchUnderway) => Promise<AuthTokens>,
      openNext?: () => Promise<void> | undefined,
    ): Promise<AuthTokens> => {
      const identitySwitch = beginIdentitySwitch(apollo)
      let switched = false
      let tokens: AuthTokens
      try {
        tokens = await request({
          isCurrent: identitySwitch.isCurrent,
          switched: () => {
            switched = true
          },
        })
      } catch (error) {
        if (identitySwitch.isOutdated()) return noAnswer()
        if (error instanceof AuthApiError && !switched) {
          identitySwitch.failed()
          throw error
        }
        // An answer that could not be read may still have installed the new identity's cookie.
        identitySwitch.succeeded()
        await forgetEarlierIdentity()
        throw error
      }
      if (identitySwitch.isOutdated()) return noAnswer()
      identitySwitch.succeeded()
      try {
        adopt(tokens)
      } finally {
        await forgetEarlierIdentity(openNext)
      }
      return tokens
    },
    [adopt, apollo, forgetEarlierIdentity],
  )
  // Between the two requests the session has no Profile. As one switch, no page reads in between.
  const selectHousehold = useCallback(
    (householdId: string, { profileId, openNext }: HouseholdSwitchOptions = {}) => {
      let profileSelected = false
      return switchIdentity(
        async ({ isCurrent, switched }) => {
          const withoutProfile = await apiSelectHousehold(householdId, { mayResend: isCurrent })
          switched()
          if (!profileId || !isCurrent()) return withoutProfile
          try {
            const tokens = await apiSelectProfile(profileId, undefined, { mayResend: isCurrent })
            profileSelected = true
            return tokens
          } catch (error) {
            if (isSessionRefusal(error)) throw error
            return withoutProfile
          }
        },
        () => openNext?.({ profileSelected }),
      )
    },
    [switchIdentity],
  )
  const selectProfile = useCallback(
    (id: string, pin?: string) =>
      switchIdentity(({ isCurrent }) => apiSelectProfile(id, pin, { mayResend: isCurrent })),
    [switchIdentity],
  )
  // The identity stays, so what the client holds of it stays too.
  const confirmPassword = useCallback(
    async (password: string) => {
      const isCurrent = watchCurrentIdentity(apollo)
      const tokens = await apiConfirmPassword(password, { mayResend: isCurrent }).finally(() => {
        // Neither answer is about whoever has signed out, or in, since.
        if (!isCurrent()) throw new OperationOfEarlierIdentityError()
      })
      return adopt(tokens)
    },
    [adopt, apollo],
  )
  const logout = useCallback(async () => {
    sessionStore.markAnonymous()
    setSession(null)
    renewal.stop()
    subscriptions.stop()
    await apollo.clearStore()
    // Sent again after the next sign-in, it would end that one.
    await apiLogout({ mayResend: () => sessionStore.peek() !== 'authenticated' })
  }, [apollo, renewal, sessionStore, subscriptions])

  const value = useMemo(
    () => ({
      session,
      login,
      setup,
      acceptInvitation,
      selectHousehold,
      selectProfile,
      confirmPassword,
      logout,
    }),
    [
      session,
      login,
      setup,
      acceptInvitation,
      selectHousehold,
      selectProfile,
      confirmPassword,
      logout,
    ],
  )

  return <AuthContext value={value}>{children}</AuthContext>
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext)
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider')
  }
  return context
}
