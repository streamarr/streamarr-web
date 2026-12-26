import { useQuery } from '@apollo/client/react'
import { MeDocument } from '../graphql/generated/graphql'
import { LiveShelvesProvider } from '../home/LiveShelvesProvider'
import { LibraryContentsProvider } from '../library/LibraryContentsProvider'
import {
  createRootRouteWithContext,
  Outlet,
  useLocation,
  useRouterState,
} from '@tanstack/react-router'
import type { SessionStore } from '../auth/session'
import type { SubscriptionTransport } from '../graphql/subscriptionTransport'
import type { FileRouteTypes } from '../routeTree.gen'
import { AmbientScope } from '../media/AmbientScope'
import { AmbientThemeProvider, useAmbientTheme } from '../media/ambientThemeContext'
import type { DecodingAnswers } from '../streaming/decodingAnswers'
import { HomeShell } from '../ui/HomeShell'
import { MenuCountsProvider } from '../ui/MenuCountsProvider'
import { SwitchFocusProvider } from '../ui/SwitchFocusProvider'
import { TopBar } from '../ui/TopBar'

interface RouterContext {
  session: SessionStore
  subscriptions: SubscriptionTransport
  decodingAnswers?: DecodingAnswers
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
  const signedIn = useRouterState({
    select: (state) =>
      state.matches.some(
        (match) => match.routeId === '/_authenticated' && match.status === 'success',
      ),
  })
  const ceremony = useRouterState({
    select: (state) => state.matches.some((match) => CEREMONY_ROUTES.has(match.routeId)),
  })
  const me = useQuery(MeDocument, { skip: !signedIn })
  const current = (me.data ?? me.previousData)?.me
  const profileId = current?.selectedProfile?.id
  const pathname = useLocation({ select: (location) => location.pathname })
  const { subscriptions } = Route.useRouteContext()
  return (
    <AmbientThemeProvider>
      <SwitchFocusProvider pathname={pathname}>
        <MenuCountsProvider me={signedIn && !ceremony ? current : undefined}>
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
    </AmbientThemeProvider>
  )
}

function RootFrame() {
  // 'success', not just present: the match exists (with a 'pending' status) the instant the path
  // matches, before beforeLoad's session probe has actually vouched for it — chrome mounted then
  // would fire its own queries against an unconfirmed session and race the guard's own redirect.
  const signedIn = useRouterState({
    select: (state) =>
      state.matches.some(
        (match) => match.routeId === '/_authenticated' && match.status === 'success',
      ),
  })
  const ceremony = useRouterState({
    select: (state) => state.matches.some((match) => CEREMONY_ROUTES.has(match.routeId)),
  })
  const ambient = useRouterState({
    select: (state) => state.matches.some((match) => AMBIENT_ROUTES.has(match.routeId)),
  })
  const theme = useAmbientTheme()
  const player = useRouterState({
    select: (state) => state.matches.some((match) => PLAYER_ROUTES.has(match.routeId)),
  })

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
