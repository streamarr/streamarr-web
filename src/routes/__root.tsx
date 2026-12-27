import { useQuery } from '@apollo/client/react'
import { MeDocument, type MeQuery } from '../graphql/generated/graphql'
import { LiveShelvesProvider } from '../home/LiveShelvesProvider'
import { LibraryContentsProvider } from '../library/LibraryContentsProvider'
import {
  createRootRouteWithContext,
  Outlet,
  useLocation,
  useRouterState,
} from '@tanstack/react-router'
import { useState, useSyncExternalStore } from 'react'
import type { SessionStore } from '../auth/session'
import type { SubscriptionTransport } from '../graphql/subscriptionTransport'
import type { FileRouteTypes } from '../routeTree.gen'
import { useFollowWatchedProfile } from '../profile/useFollowWatchedProfile'
import { AmbientScope } from '../media/AmbientScope'
import { AmbientThemeProvider, useAmbientTheme } from '../media/ambientThemeContext'
import type { DecodingAnswers } from '../streaming/decodingAnswers'
import { ExpiredSignInToast } from '../ui/ExpiredSignInToast'
import { HomeShell } from '../ui/HomeShell'
import { MenuCountsProvider } from '../ui/MenuCountsProvider'
import { SwitchFocusProvider } from '../ui/SwitchFocusProvider'
import { TopBar } from '../ui/TopBar'

interface RouterContext {
  session: SessionStore
  subscriptions: SubscriptionTransport
  decodingAnswers?: DecodingAnswers
  /** Ends the session here and opens sign-in, which leads back to `returnTo`, or else to this page. */
  signInAgain: (returnTo?: string) => void
}

export const Route = createRootRouteWithContext<RouterContext>()({
  component: RootLayout,
})

// Ceremonies render full-bleed; their column carries the wordmark, so the header would repeat it.
const CEREMONY_ROUTES = new Set<FileRouteTypes['id']>([
  '/login',
  '/setup-server',
  '/reset',
  '/invite',
  '/_authenticated/select-profile',
  '/_authenticated/link',
])

// Detail pages belong to the artwork (principle 1): the ambient page is the ground, with no
// neutral chrome or brand wash around it.
const AMBIENT_ROUTES = new Set<FileRouteTypes['id']>([
  '/_authenticated/movie/$movieId',
  '/_authenticated/series/$seriesId',
  '/_authenticated/season/$seasonId',
])

// The player fills the screen and carries its own Back.
const PLAYER_ROUTES = new Set<FileRouteTypes['id']>(['/_authenticated/play/$mediaFileId'])

function RootLayout() {
  const signedIn = useSignedInPageIsOpen()
  const ceremony = useRouterState({
    select: (state) => state.matches.some((match) => CEREMONY_ROUTES.has(match.routeId)),
  })
  const me = useQuery(MeDocument, { skip: !signedIn })
  const profileId = (me.data ?? me.previousData)?.me.selectedProfile?.id
  // A switch reads Me again, and what was known before it holds until then, but not past a sign-out.
  const [known, setKnown] = useState<MeQuery['me']>()
  const current = signedIn ? (me.data?.me ?? known) : undefined
  if (current !== known) setKnown(current)
  const pathname = useLocation({ select: (location) => location.pathname })
  const { subscriptions } = Route.useRouteContext()
  // The answer before this one can be of the sign-in before this one.
  useFollowWatchedProfile(me.data?.me.selectedProfile?.id, signedIn)
  return (
    <AmbientThemeProvider>
      <SwitchFocusProvider pathname={pathname}>
        <MenuCountsProvider me={ceremony ? undefined : current}>
          <LibraryContentsProvider profileId={profileId} pathname={pathname}>
            <LiveShelvesProvider
              profileId={profileId}
              pathname={pathname}
              subscriptions={subscriptions}
            >
              <RootFrame />
            </LiveShelvesProvider>
          </LibraryContentsProvider>
        </MenuCountsProvider>
      </SwitchFocusProvider>
      <ExpiredSignIn />
    </AmbientThemeProvider>
  )
}

function ExpiredSignIn() {
  const { session, signInAgain } = Route.useRouteContext()
  const expired = useSyncExternalStore(session.onExpiryChange, session.isExpired)
  const signedIn = useSignedInPageIsOpen()
  const player = usePlayerIsOpen()
  const shown = expired && signedIn && !player
  return <ExpiredSignInToast shown={shown} onSignInAgain={() => signInAgain()} />
}

// 'success', not just present: the match exists (with a 'pending' status) the instant the path
// matches, before beforeLoad's session probe has actually vouched for it — chrome mounted then
// would fire its own queries against an unconfirmed session and race the guard's own redirect.
function useSignedInPageIsOpen() {
  return useRouterState({
    select: (state) =>
      state.matches.some(
        (match) => match.routeId === '/_authenticated' && match.status === 'success',
      ),
  })
}

function usePlayerIsOpen() {
  return useRouterState({
    select: (state) => state.matches.some((match) => PLAYER_ROUTES.has(match.routeId)),
  })
}

function RootFrame() {
  const signedIn = useSignedInPageIsOpen()
  const ceremony = useRouterState({
    select: (state) => state.matches.some((match) => CEREMONY_ROUTES.has(match.routeId)),
  })
  const ambient = useRouterState({
    select: (state) => state.matches.some((match) => AMBIENT_ROUTES.has(match.routeId)),
  })
  const theme = useAmbientTheme()
  const player = usePlayerIsOpen()

  if (ceremony || player) {
    return <Outlet />
  }

  if (ambient) {
    return (
      <AmbientScope theme={theme}>
        {signedIn && <TopBar />}
        <Outlet />
      </AmbientScope>
    )
  }

  return (
    <HomeShell chrome={signedIn && <TopBar />}>
      <Outlet />
    </HomeShell>
  )
}
