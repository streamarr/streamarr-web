import { act, screen, waitFor } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { describe, expect, it, vi } from 'vitest'
import { MarkWatchedDocument, MeDocument } from '../graphql/generated/graphql'
import { deferred } from '../test/deferred'
import { comeBackOnline } from '../test/graphqlResponses'
import { profileFixture } from '../test/meFixture'
import { serveOnePerson, sessionEnded } from '../test/onePerson'
import { renderAppAt } from '../test/render'
import { server } from '../test/server'
import { settledAddress } from '../test/settledAddress'
import { signIn } from '../test/signIn'
import { inactiveRenewalBridge } from './renewalBridge'

const SHARING = '/settings/profile/sharing'
const SAM = profileFixture({ id: 'p-sam', name: 'Sam', personal: false })

const share = () => screen.findByRole('button', { name: 'Share with another Household' })
const profileMenu = () => screen.findByRole('button', { name: /^Profile menu/ })
const signInPage = () => screen.findByRole('heading', { name: 'Sign in' })

type App = ReturnType<typeof renderAppAt>

/** Waits for the sign-in page, and for every navigation that the refusals began. */
async function settleOnSignIn({ router }: App) {
  await signInPage()
  await waitFor(() => expect(router.state.status).toBe('idle'))
  expect(router.state.location.pathname).toBe('/login')
}

describe('a session that ended', () => {
  it('shouldOpenSignInOnceAndReturnToThePageWhenTheServerRefusesSeveralRequests', async () => {
    const signedIn = serveOnePerson()
    const app = renderAppAt(`${SHARING}?from=menu`)
    await share()
    const address = await settledAddress(app.router)

    signedIn.state = 'ended'
    comeBackOnline()
    await settleOnSignIn(app)

    expect(signedIn.refused.length).toBeGreaterThan(1)
    expect(app.router.state.location.search).toEqual({ redirect: address })
    expect(app.router.history).toHaveLength(2)

    await signIn(app.user)

    expect(await share()).toBeVisible()
    expect(await settledAddress(app.router)).toBe(address)
    expect(app.router.state.location.search).toMatchObject({ from: 'menu' })
  })

  it('shouldLeaveThePersonOnAnInvitationWhenAChangeIsRefusedAfterTheyLeftSignIn', async () => {
    const signedIn = serveOnePerson()
    const app = renderAppAt(SHARING)
    await share()
    const received = deferred()
    const refusal = deferred()
    server.use(
      http.post('/graphql', async ({ request }) => {
        const { operationName } = (await request.clone().json()) as { operationName: string }
        if (operationName !== 'MarkWatched') return undefined
        received.resolve()
        await refusal.promise
        return sessionEnded()
      }),
      http.post('/api/auth/invitation/lookup', () =>
        HttpResponse.json({ code: 'INVALID_CODE' }, { status: 404 }),
      ),
    )
    const change = app.apolloClient
      .mutate({ mutation: MarkWatchedDocument, variables: { input: { itemId: 'movie-1' } } })
      .catch((error: unknown) => error)
    await received.promise
    signedIn.state = 'ended'
    comeBackOnline()
    await settleOnSignIn(app)
    await act(() => app.router.navigate({ to: '/invite', search: { code: 'ABCD-EFGH' } }))
    expect(app.router.state.location.pathname).toBe('/invite')

    refusal.resolve()
    await act(() => change)

    await waitFor(() => expect(app.router.state.status).toBe('idle'))
    expect(app.router.state.location.pathname).toBe('/invite')
  })

  it('shouldLeadBackToThePageOfEachSessionThatEnds', async () => {
    const signedIn = serveOnePerson()
    const app = renderAppAt(SHARING)
    await share()
    signedIn.state = 'ended'
    comeBackOnline()
    await settleOnSignIn(app)
    await signIn(app.user)
    await share()
    await act(() => app.router.navigate({ to: '/' }))
    await profileMenu()

    signedIn.state = 'ended'
    comeBackOnline()
    await settleOnSignIn(app)

    expect(app.router.state.location.search).toEqual({ redirect: '/' })
  })

  it('shouldLeaveNoWayBackAfterASignOutWhenThePageBeforeItSendsOneMoreRequest', async () => {
    const signedIn = serveOnePerson()
    server.use(http.post('/api/auth/refresh/revoke', () => new HttpResponse(null, { status: 204 })))
    const app = renderAppAt('/')
    await app.user.click(await profileMenu())

    signedIn.state = 'ended'
    await app.user.click(screen.getByRole('button', { name: /sign out/i }))
    await settleOnSignIn(app)
    await act(() =>
      expect(
        app.apolloClient.query({ query: MeDocument, fetchPolicy: 'network-only' }),
      ).rejects.toThrow(),
    )

    await waitFor(() => expect(app.router.state.status).toBe('idle'))
    expect(app.router.state.location.href).toBe('/login')
  })

  it('shouldStaySignedInWhenAChangeFromTheEndedSessionIsRefusedAfterTheNextSignIn', async () => {
    const signedIn = serveOnePerson()
    const received = deferred()
    const refusal = deferred()
    server.use(
      http.post('/graphql', async ({ request }) => {
        const { operationName } = (await request.clone().json()) as { operationName: string }
        if (operationName !== 'MarkWatched') return undefined
        received.resolve()
        await refusal.promise
        return sessionEnded()
      }),
    )
    const app = renderAppAt(SHARING)
    await share()
    const change = app.apolloClient.mutate({
      mutation: MarkWatchedDocument,
      variables: { input: { itemId: 'movie-1' } },
    })
    await received.promise
    signedIn.state = 'ended'
    comeBackOnline()
    await settleOnSignIn(app)
    await signIn(app.user)
    await share()

    refusal.resolve()
    await act(() => expect(change).rejects.toThrow())

    await waitFor(() => expect(app.router.state.status).toBe('idle'))
    expect(app.router.state.location.pathname).toBe(SHARING)
    expect(await share()).toBeVisible()
  })

  it.each([
    { how: 'the person signs in again from the toast', state: 'expired' },
    { how: 'the server ended the session', state: 'ended' },
  ] as const)('shouldOpenSignInWithoutAskingAPageThatHoldsTextWhen $how', async ({ state }) => {
    const signedIn = serveOnePerson()
    const app = renderAppAt(SHARING, { renewal: inactiveRenewalBridge })
    await share()
    const address = await settledAddress(app.router)
    const holdsThePerson = vi.fn(() => true)
    app.router.history.block({ blockerFn: holdsThePerson })
    await app.user.click(screen.getByRole('link', { name: 'Languages' }))
    await waitFor(() => expect(holdsThePerson).toHaveBeenCalledOnce())
    expect(app.router.state.location.href).toBe(address)

    signedIn.state = state
    comeBackOnline()
    if (state === 'expired')
      await app.user.click(await screen.findByRole('button', { name: 'Sign in again' }))
    await settleOnSignIn(app)

    expect(app.router.state.location.search).toEqual({ redirect: address })
    expect(holdsThePerson).toHaveBeenCalledOnce()
  })

  describe.each([
    {
      what: 'Profile',
      path: '/api/auth/select-profile',
      choose: ({ user }: App) => user.click(screen.getByRole('button', { name: 'Sam' })),
    },
    {
      what: 'Household',
      path: '/api/auth/select-household',
      choose: async ({ user }: App) => {
        await user.click(screen.getByRole('button', { name: 'Switch Household' }))
        await user.click(screen.getByRole('button', { name: /^Cabin/ }))
      },
    },
  ])('while the person switches $what in the menu', ({ path, choose }) => {
    async function openMenu() {
      const signedIn = serveOnePerson({ otherProfiles: [SAM], otherHousehold: 'Cabin' })
      const received = deferred()
      const refusal = deferred()
      server.use(
        http.post(path, async () => {
          received.resolve()
          await refusal.promise
          return sessionEnded()
        }),
      )
      const app = renderAppAt(SHARING)
      await share()
      const address = await settledAddress(app.router)
      await app.user.click(await profileMenu())
      return { signedIn, app, address, received, refusal }
    }

    it('shouldReturnToThePageWhenTheServerRefusesTheSwitch', async () => {
      const { app, address, signedIn, refusal } = await openMenu()
      signedIn.state = 'ended'
      refusal.resolve()

      await choose(app)
      await settleOnSignIn(app)

      expect(app.router.state.location.search).toEqual({ redirect: address })
    })

    it('shouldKeepTheWayBackWhenTheServerRefusesAnotherRequestBeforeTheSwitch', async () => {
      const { app, address, received, refusal } = await openMenu()
      const reading = deferred()
      const readRefusal = deferred()
      server.use(
        http.post(
          '/graphql',
          async () => {
            reading.resolve()
            await readRefusal.promise
            return sessionEnded()
          },
          { once: true },
        ),
      )
      comeBackOnline()
      await reading.promise
      await choose(app)
      await received.promise

      readRefusal.resolve()
      await settleOnSignIn(app)
      refusal.resolve()

      await waitFor(() => expect(app.router.state.status).toBe('idle'))
      expect(app.router.state.location.search).toEqual({ redirect: address })
    })
  })
})
