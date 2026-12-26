import type { ApolloClient } from '@apollo/client'
import { createRouter, type RouterHistory } from '@tanstack/react-router'
import {
  inactiveRenewalBridge,
  type PageRenewalResult,
  type RenewalBridge,
} from './auth/renewalBridge'
import { backTo } from './auth/resume'
import { createSessionStore, probeSession } from './auth/session'
import { AFTER_SESSION_CHANGE } from './auth/sessionChange'
import { createSignInWatch } from './auth/signInWatch'
import { type AuthRoute, createApolloClient } from './graphql/client'
import { MeDocument } from './graphql/generated/graphql'
import { createSubscriptionTransport } from './graphql/subscriptionTransport'
import { routeTree } from './routeTree.gen'
import type { DecodingAnswers } from './streaming/decodingAnswers'

/**
 * The guard probes over the client, and the error link's routing is a navigation. `history` is
 * passed only by tests. `decodingAnswers`, where the page keeps them, serve every playback session
 * of the page; without them, each playback session sends the browser every question.
 */
export function createAppRouter({
  history,
  renewal = inactiveRenewalBridge,
  decodingAnswers,
}: {
  history?: RouterHistory
  renewal?: Pick<RenewalBridge, 'refreshNow'>
  decodingAnswers?: DecodingAnswers
} = {}) {
  // The probe closes over the client assigned below: the only order the circular wiring allows.
  let apolloClient: ApolloClient
  const session = createSessionStore(async () => {
    const answer = await probeSession(apolloClient)
    if (answer === 'authenticated') {
      void renewal.refreshNow()
    }
    return answer
  })
  // A browser reports a refused handshake as it reports an absent server. Where nothing renews the
  // sign-in, the page asks over HTTP, and the client's links act on the answer as on any other.
  const refreshForSocket = async (): Promise<PageRenewalResult> => {
    const result = await renewal.refreshNow()
    if (result.kind === 'unsupported' && !session.isExpired()) {
      void apolloClient.query({ query: MeDocument, fetchPolicy: 'network-only' }).catch(() => {})
    }
    return result
  }
  const subscriptions = createSubscriptionTransport({
    url: graphqlSocketUrl(window.location),
    renewal: { refreshNow: refreshForSocket },
    onSignedOut: () => routeAuth('/login'),
  })
  // An expired sign-in that works again, as after a sign-in in another tab, makes the page live too.
  session.onExpiryChange(() => {
    if (!session.isExpired() && session.peek() === 'authenticated') subscriptions.reconnectNow()
  })
  // Back returns to where the reader was: the window on ambient pages and any scrolled panel.
  const router = createRouter({
    routeTree,
    history,
    context: {
      session,
      subscriptions,
      decodingAnswers,
      signInAgain: (returnTo) => signInAgain(returnTo),
    },
    scrollRestoration: true,
  })
  const routeAuth = (route: AuthRoute): void => {
    if (route === '/select-profile') {
      const { pathname, href } = router.latestLocation
      // The picker already knows whose PIN it asks for and where it leads.
      if (pathname === route) return
      // It takes the place of the page, which takes its place again: Back leads past both.
      void router.navigate({
        to: route,
        search: backTo(href),
        replace: true,
        ...AFTER_SESSION_CHANGE,
      })
      return
    }
    signInAgain()
  }
  // Every end of a session comes through here: a refused request, and a person who signs in again.
  const signInAgain = (returnTo = router.state.location.href): void => {
    // An eviction ends the socket with the session. Recording it stops the guard from waving a
    // back-navigation through on a stale answer, and the bounce carries the way back.
    const alreadyEnded = session.peek() === 'anonymous'
    subscriptions.stop()
    session.markAnonymous()
    // Whatever ended this session opened sign-in too, and the address there may hold the way back.
    if (alreadyEnded) return
    void router.navigate({
      to: '/login',
      search: { redirect: returnTo },
      // The picker's address holds any code that the page it leads to carries, so it leaves no entry.
      replace: router.latestLocation.pathname === '/select-profile',
      ...AFTER_SESSION_CHANGE,
    })
  }
  const signInWatch = createSignInWatch({ session, renewal })
  apolloClient = createApolloClient(routeAuth, subscriptions.link, signInWatch)
  return { router, apolloClient, session, subscriptions }
}

// Same origin as the page, so the handshake carries the session cookie.
function graphqlSocketUrl(location: Location): string {
  const url = new URL('/graphql', location.href)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  return url.href
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof createAppRouter>['router']
  }
}
