import { watchingConnection } from '../test/continueWatchingFixtures'
import { screen, waitFor } from '@testing-library/react'
import { HttpResponse, graphql, http } from 'msw'
import { describe, expect, it } from 'vitest'
import { CSRF_HEADER } from '../auth/csrf'
import { refuseCsrfToken, refuseCsrfTokenLate } from '../test/csrfCookie'
import { renderAppAt } from '../test/render'
import { server } from '../test/server'
import { meFixture } from '../test/meFixture'
import { signIn } from '../test/signIn'

const ME = meFixture({ scope: 'account' })

function serverAcceptsCredentials(scope: 'account' | 'profile') {
  server.use(
    http.post('/api/auth/login', () =>
      HttpResponse.json({ accessTokenExpiresAt: '2026-08-05T12:00:00Z', scope }),
    ),
    graphql.query('Me', () => HttpResponse.json({ data: { me: { ...ME, scope } } })),
    graphql.query('Libraries', () => HttpResponse.json({ data: { libraries: [] } })),
    graphql.query('Home', () =>
      HttpResponse.json({ data: { continueWatching: watchingConnection([]), libraries: [] } }),
    ),
  )
}

const HOME = { path: '/', shows: () => screen.findByRole('banner') }
const PROFILE_SELECTION = {
  path: '/select-profile',
  shows: () => screen.findByRole('heading', { name: /who's watching\?/i }),
}

describe('/login gate', () => {
  it('shouldBounceAKnownSignedInVisitorAwayFromSignIn', async () => {
    server.use(
      graphql.query('Me', () => HttpResponse.json({ data: { me: ME } })),
      graphql.query('Libraries', () => HttpResponse.json({ data: { libraries: [] } })),
      graphql.query('Home', () =>
        HttpResponse.json({ data: { continueWatching: watchingConnection([]), libraries: [] } }),
      ),
    )
    const { router } = renderAppAt('/')
    await screen.findByRole('banner')

    await router.navigate({ to: '/login' })

    expect(router.state.location.pathname).toBe('/')
  })
})

describe('the first sign-in of a browser', () => {
  it('shouldListTheProfilesWhenThePageReadsTheCsrfCookieLate', async () => {
    serverAcceptsCredentials('account')
    let refusals = 0
    server.use(
      http.post('/graphql', ({ request }) => {
        if (request.headers.get(CSRF_HEADER) === 'first-token') return undefined
        refusals += 1
        return refusals === 1 ? refuseCsrfTokenLate('first-token') : refuseCsrfToken()
      }),
    )
    const { user } = renderAppAt('/login')

    await signIn(user)

    expect(await PROFILE_SELECTION.shows()).toBeInTheDocument()
    expect(refusals).toBe(1)
  })
})

describe('/login resume', () => {
  it('shouldResumeTheInterruptedDestinationAfterSigningIn', async () => {
    serverAcceptsCredentials('account')
    const { router, user } = renderAppAt('/login?redirect=/link')

    await signIn(user)

    await waitFor(() => expect(router.state.location.pathname).toBe('/link'))
    expect(await screen.findByLabelText(/pairing code/i)).toBeInTheDocument()
  })

  it('shouldResumeAnyInAppDestination', async () => {
    // The resumable destination is wherever the visitor was interrupted — not a whitelist.
    serverAcceptsCredentials('account')
    const { router, user } = renderAppAt('/login?redirect=/')

    await signIn(user)

    await waitFor(() => expect(router.state.location.pathname).toBe('/'))
    expect(await screen.findByRole('banner')).toBeInTheDocument()
  })

  it('shouldCarryAPendingPairingCodeThroughSignIn', async () => {
    serverAcceptsCredentials('account')
    const { router, user } = renderAppAt('/login?redirect=%2Flink%3Fcode%3DBCDF-GHJK')

    await signIn(user)

    await waitFor(() => expect(router.state.location.pathname).toBe('/link'))
    expect(await screen.findByLabelText(/pairing code/i)).toHaveValue('BCDFGHJK')
  })

  it.each([
    ['TheResumeTargetIsExternal', 'profile', '/login?redirect=https://evil.example/phish', HOME],
    ['TheResumeTargetIsProtocolRelative', 'profile', '/login?redirect=//evil.example/phish', HOME],
    ['ThereIsNothingToResume', 'account', '/login', PROFILE_SELECTION],
  ] as const)('shouldLandWhereTheSessionScopeLeadsWhen%s', async (_case, scope, path, landing) => {
    serverAcceptsCredentials(scope)
    const { router, user } = renderAppAt(path)

    await signIn(user)

    await waitFor(() => expect(router.state.location.pathname).toBe(landing.path))
    expect(await landing.shows()).toBeInTheDocument()
  })
})
