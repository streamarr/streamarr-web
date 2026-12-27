import { act, screen, waitFor } from '@testing-library/react'
import { graphql, HttpResponse, http } from 'msw'
import { describe, expect, it, onTestFinished } from 'vitest'
import { LibrariesDocument } from '../../graphql/generated/graphql'
import { watchingConnection } from '../../test/continueWatchingFixtures'
import { deferred } from '../../test/deferred'
import {
  answersInTurn,
  answersThenHolds,
  answerWith,
  comeBackOnline,
  comeBackOnlineUntil,
  heldAnswer,
  networkFailure,
} from '../../test/graphqlResponses'
import { meFixture, profileFixture } from '../../test/meFixture'
import { renderAppAt } from '../../test/render'
import { server } from '../../test/server'
import { signIn } from '../../test/signIn'

const TOKENS = {
  accessToken: 'access',
  accessTokenExpiresAt: new Date(Date.now() + 600_000).toISOString(),
  scope: 'profile',
}

/** Alex, and Toni with a PIN; the server selects whichever of them is chosen. */
function serveAlexAndToni() {
  server.use(
    graphql.query('Me', () =>
      HttpResponse.json({
        data: {
          me: meFixture({
            profiles: [
              profileFixture({ id: 'p-alex', name: 'Alex' }),
              profileFixture({ id: 'p-toni', name: 'Toni', personal: false, pinConfigured: true }),
            ],
          }),
        },
      }),
    ),
    graphql.query('Libraries', () => HttpResponse.json({ data: { libraries: [] } })),
    graphql.query('Home', () =>
      HttpResponse.json({ data: { continueWatching: watchingConnection([]), libraries: [] } }),
    ),
    http.post('/api/auth/select-profile', () => HttpResponse.json(TOKENS)),
  )
}

/** Settles once the server has answered the next request to `path`. */
function responseTo(path: string): Promise<void> {
  return new Promise((resolve) => {
    const answered = ({ request }: { request: Request }) => {
      if (new URL(request.url).pathname !== path) return
      server.events.removeListener('response:mocked', answered)
      resolve()
    }
    server.events.on('response:mocked', answered)
  })
}

describe('/select-profile', () => {
  it('shouldOpenTheGateDirectlyFromTheMenuChoice', async () => {
    server.use(
      graphql.query('Me', () =>
        HttpResponse.json({
          data: {
            me: meFixture({
              profiles: [
                profileFixture({ id: 'p-alex', name: 'Alex', selected: true }),
                profileFixture({
                  id: 'p-toni',
                  name: 'Toni',
                  personal: false,
                  pinConfigured: true,
                }),
              ],
            }),
          },
        }),
      ),
    )
    const { router, user } = renderAppAt('/')

    await user.click(await screen.findByRole('button', { name: /profile menu \(alex\)/i }))
    await user.click(await screen.findByRole('button', { name: /toni \(pin protected\)/i }))

    expect(await screen.findByRole('heading', { name: /enter toni/i })).toBeInTheDocument()
    expect(router.state.location.pathname).toBe('/select-profile')
    expect(router.state.location.search).toEqual({ profile: 'p-toni' })
  })

  it('shouldReturnToThePickerWithBrowserBack', async () => {
    server.use(
      graphql.query('Me', () =>
        HttpResponse.json({
          data: {
            me: meFixture({
              profiles: [
                profileFixture({ id: 'p-alex', name: 'Alex' }),
                profileFixture({
                  id: 'p-toni',
                  name: 'Toni',
                  personal: false,
                  pinConfigured: true,
                }),
              ],
            }),
          },
        }),
      ),
    )
    const { router, user } = renderAppAt('/select-profile')

    await user.click(await screen.findByRole('button', { name: /toni \(pin protected\)/i }))
    expect(await screen.findByRole('heading', { name: /enter toni/i })).toBeInTheDocument()

    router.history.back()

    expect(await screen.findByRole('heading', { name: /who's watching\?/i })).toBeInTheDocument()
    expect(screen.queryByTestId('pin-input')).not.toBeInTheDocument()
  })

  it('shouldTakeNoOtherChoiceWithBrowserBackWhileThePinIsOnItsWay', async () => {
    serveAlexAndToni()
    const chosen: string[] = []
    const answer = deferred()
    onTestFinished(answer.resolve)
    server.use(
      http.post('/api/auth/select-profile', async ({ request }) => {
        chosen.push(((await request.json()) as { profileId: string }).profileId)
        await answer.promise
        return HttpResponse.json(TOKENS)
      }),
    )
    const { router, user } = renderAppAt('/select-profile')
    await user.click(await screen.findByRole('button', { name: /toni \(pin protected\)/i }))
    await user.type(await screen.findByLabelText('PIN'), '4242')
    await user.click(screen.getByRole('button', { name: 'Unlock' }))
    await waitFor(() => expect(chosen).toEqual(['p-toni']))
    router.history.back()

    await user.click(await screen.findByRole('button', { name: 'Alex' }))

    answer.resolve()
    await waitFor(() => expect(router.state.location.pathname).toBe('/'))
    expect(chosen).toEqual(['p-toni'])
  })

  it('shouldNotReopenTheGateWithBackAfterSwitchingProfile', async () => {
    server.use(
      graphql.query('Me', () =>
        HttpResponse.json({
          data: {
            me: meFixture({
              profiles: [
                profileFixture({ id: 'p-alex', name: 'Alex' }),
                profileFixture({
                  id: 'p-toni',
                  name: 'Toni',
                  personal: false,
                  pinConfigured: true,
                }),
              ],
            }),
          },
        }),
      ),
    )
    const { router, user } = renderAppAt('/select-profile')

    await user.click(await screen.findByRole('button', { name: /toni \(pin protected\)/i }))
    expect(await screen.findByRole('heading', { name: /enter toni/i })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Switch Profile' }))
    expect(await screen.findByRole('heading', { name: /who's watching\?/i })).toBeInTheDocument()

    router.history.back()

    await waitFor(() => expect(router.state.location.search).toEqual({}))
    expect(screen.queryByRole('heading', { name: /enter toni/i })).not.toBeInTheDocument()
  })

  it('shouldOpenTheGateOnAFreshDeepLink', async () => {
    server.use(
      graphql.query('Me', () =>
        HttpResponse.json({
          data: {
            me: meFixture({
              profiles: [
                profileFixture({ id: 'p-alex', name: 'Alex' }),
                profileFixture({
                  id: 'p-toni',
                  name: 'Toni',
                  personal: false,
                  pinConfigured: true,
                }),
              ],
            }),
          },
        }),
      ),
    )
    renderAppAt('/select-profile?profile=p-toni')

    expect(await screen.findByRole('heading', { name: /enter toni/i })).toBeInTheDocument()
  })

  it('shouldKeepTheTypedPinWhileTheProfilesAreReadAgain', async () => {
    const data = {
      me: meFixture({
        profiles: [
          profileFixture({ id: 'p-alex', name: 'Alex' }),
          profileFixture({ id: 'p-toni', name: 'Toni', personal: false, pinConfigured: true }),
        ],
      }),
    }
    const me = answersThenHolds(data, data)
    server.use(graphql.query('Me', me.resolver))
    const { user } = renderAppAt('/select-profile?profile=p-toni')
    const pinInput = await screen.findByTestId('pin-input')
    await user.type(pinInput, '12')

    comeBackOnline()
    await waitFor(() => expect(me.calls).toBeGreaterThan(1))
    expect(pinInput).toBeInTheDocument()
    me.release()

    expect(await screen.findByRole('heading', { name: /enter toni/i })).toBeInTheDocument()
    expect(pinInput).toBeInTheDocument()
    await user.type(pinInput, '34')
    expect(screen.getByRole('button', { name: 'Unlock' })).toBeEnabled()
  })

  it('shouldKeepTheTypedPinWhenReadingTheProfilesAgainFails', async () => {
    const profiles = [
      profileFixture({ id: 'p-alex', name: 'Alex' }),
      profileFixture({ id: 'p-toni', name: 'Toni', personal: false, pinConfigured: true }),
    ]
    const fresh = heldAnswer({
      me: meFixture({
        profiles: [
          profiles[0],
          profileFixture({ id: 'p-toni', name: 'Toni R', personal: false, pinConfigured: true }),
        ],
      }),
    })
    const me = answersInTurn(
      answerWith({ me: meFixture({ profiles }) }),
      networkFailure,
      fresh.answer,
    )
    server.use(graphql.query('Me', me.resolver))
    const { user } = renderAppAt('/select-profile?profile=p-toni')
    const pinInput = await screen.findByTestId('pin-input')
    await user.type(pinInput, '12')
    expect(me.calls).toBe(1)

    await comeBackOnlineUntil(me, 3)
    expect(pinInput).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    fresh.release()

    expect(await screen.findByRole('heading', { name: /enter toni r/i })).toBeInTheDocument()
    expect(pinInput).toBeInTheDocument()
    await user.type(pinInput, '34')
    expect(screen.getByRole('button', { name: 'Unlock' })).toBeEnabled()
  })

  it('shouldFallBackToTheGridWhenTheGatedProfileIsLocked', async () => {
    server.use(
      graphql.query('Me', () =>
        HttpResponse.json({
          data: {
            me: meFixture({
              profiles: [
                profileFixture({ id: 'p-alex', name: 'Alex' }),
                profileFixture({
                  id: 'p-toni',
                  name: 'Toni',
                  personal: false,
                  pinConfigured: true,
                  locked: true,
                }),
              ],
            }),
          },
        }),
      ),
    )
    renderAppAt('/select-profile?profile=p-toni')

    expect(await screen.findByRole('heading', { name: /who's watching\?/i })).toBeInTheDocument()
    expect(screen.queryByTestId('pin-input')).not.toBeInTheDocument()
  })

  it('shouldSendADeadSessionBackToSignInFromTheGate', async () => {
    server.use(
      graphql.query('Me', () =>
        HttpResponse.json({
          data: {
            me: meFixture({
              profiles: [
                profileFixture({ id: 'p-alex', name: 'Alex' }),
                profileFixture({
                  id: 'p-toni',
                  name: 'Toni',
                  personal: false,
                  pinConfigured: true,
                }),
              ],
            }),
          },
        }),
      ),
      http.post('/api/auth/select-profile', () =>
        HttpResponse.json(
          { code: 'AUTHENTICATION_REQUIRED', message: 'Authentication is required.' },
          { status: 401 },
        ),
      ),
    )
    const { router, user } = renderAppAt('/select-profile')

    await user.click(await screen.findByRole('button', { name: /toni \(pin protected\)/i }))
    await user.type(await screen.findByLabelText('PIN'), '4242')
    await user.click(screen.getByRole('button', { name: 'Unlock' }))

    await waitFor(() => expect(router.state.location.pathname).toBe('/login'))
    expect(router.state.location.search).toEqual({ redirect: '/select-profile?profile=p-toni' })
  })

  it('shouldShowTheNewProfileAsActiveAfterAPinSwitch', async () => {
    let selectedId = 'p-alex'
    server.use(
      graphql.query('Me', () =>
        HttpResponse.json({
          data: {
            me: meFixture({
              profiles: [
                profileFixture({ id: 'p-alex', name: 'Alex', selected: selectedId === 'p-alex' }),
                profileFixture({
                  id: 'p-toni',
                  name: 'Toni',
                  personal: false,
                  pinConfigured: true,
                  selected: selectedId === 'p-toni',
                }),
              ],
            }),
          },
        }),
      ),
      http.post('/api/auth/select-profile', () => {
        selectedId = 'p-toni'
        return HttpResponse.json(TOKENS)
      }),
    )
    const { router, user } = renderAppAt('/select-profile')

    await user.click(await screen.findByRole('button', { name: /toni \(pin protected\)/i }))
    await user.type(await screen.findByLabelText('PIN'), '4242')
    await user.click(screen.getByRole('button', { name: 'Unlock' }))

    await waitFor(() => expect(router.state.location.pathname).toBe('/'))
    expect(
      await screen.findByRole('button', { name: /profile menu \(toni\)/i }),
    ).toBeInTheDocument()
  })

  it.each([
    { target: '/link', opens: '/link' },
    { target: 'https://evil.example/phish', opens: '/' },
    { target: '//evil.example/phish', opens: '/' },
  ])('shouldOpenThePageTheChoiceIsForOnlyWhenItIsInTheApp($target)', async ({ target, opens }) => {
    serveAlexAndToni()
    const { router, user } = renderAppAt(`/select-profile?redirect=${encodeURIComponent(target)}`)

    await user.click(await screen.findByRole('button', { name: 'Alex' }))

    await waitFor(() => expect(router.state.location.href).toBe(opens))
  })

  it('shouldKeepThePageTheChoiceIsForWhenThePersonLeavesTheGateAndComesBack', async () => {
    serveAlexAndToni()
    const { router, user } = renderAppAt('/select-profile?profile=p-toni&redirect=%2Flink')
    await screen.findByRole('heading', { name: /enter toni/i })

    await user.click(screen.getByRole('button', { name: 'Switch Profile' }))
    await user.click(await screen.findByRole('button', { name: /toni \(pin protected\)/i }))
    await user.type(await screen.findByLabelText('PIN'), '4242')
    await user.click(screen.getByRole('button', { name: 'Unlock' }))

    await waitFor(() => expect(router.state.location.pathname).toBe('/link'))
  })

  it('shouldNotComeBackToThePickerWithBrowserBackFromThePageTheChoiceWasFor', async () => {
    serveAlexAndToni()
    const { router, user } = renderAppAt('/')
    await screen.findByRole('banner')
    await router.navigate({ to: '/select-profile', search: { redirect: '/link' } })
    await user.click(await screen.findByRole('button', { name: 'Alex' }))
    await waitFor(() => expect(router.state.location.href).toBe('/link'))

    router.history.back()

    await waitFor(() => expect(router.state.location.href).toBe('/'))
    await screen.findByRole('banner')
  })

  it.each(['/select-profile/', '/Select-Profile'])(
    'shouldGoOnWithTheChosenProfileFromEachAddressThatOpensThePicker(%s)',
    async (address) => {
      serveAlexAndToni()
      const { router, user } = renderAppAt(address)

      await user.click(await screen.findByRole('button', { name: 'Alex' }))

      await waitFor(() => expect(router.state.location.pathname).toBe('/'))
    },
  )

  it('shouldLeaveThePersonWhereTheyWentBackToWhileThePinWasOnItsWay', async () => {
    serveAlexAndToni()
    const answer = deferred()
    server.use(
      http.post('/api/auth/select-profile', async () => {
        await answer.promise
        return HttpResponse.json(TOKENS)
      }),
    )
    const { router, user } = renderAppAt('/invite')
    await screen.findByLabelText(/^invitation code/i)
    await act(() => router.navigate({ to: '/select-profile', search: { redirect: '/link' } }))
    await user.click(await screen.findByRole('button', { name: /toni \(pin protected\)/i }))
    await user.type(await screen.findByLabelText('PIN'), '4242')
    await user.click(screen.getByRole('button', { name: 'Unlock' }))
    act(() => router.history.back())
    await screen.findByLabelText(/^invitation code/i)

    const delivered = responseTo('/api/auth/select-profile')
    answer.resolve()
    await act(() => delivered)

    await waitFor(() => expect(router.state.status).toBe('idle'))
    expect(router.state.location.href).toBe('/invite')
  })

  it('shouldLeadBackToWhereThePersonWentWhenTheSessionEndsWhileThePinWasOnItsWay', async () => {
    serveAlexAndToni()
    const answer = deferred()
    server.use(
      http.post('/api/auth/select-profile', async () => {
        await answer.promise
        return HttpResponse.json({ code: 'AUTHENTICATION_REQUIRED' }, { status: 401 })
      }),
    )
    const { router, user } = renderAppAt('/invite')
    await screen.findByLabelText(/^invitation code/i)
    await act(() => router.navigate({ to: '/select-profile', search: { redirect: '/link' } }))
    await user.click(await screen.findByRole('button', { name: /toni \(pin protected\)/i }))
    await user.type(await screen.findByLabelText('PIN'), '4242')
    await user.click(screen.getByRole('button', { name: 'Unlock' }))
    act(() => router.history.back())
    await screen.findByLabelText(/^invitation code/i)

    answer.resolve()

    await waitFor(() => expect(router.state.location.pathname).toBe('/login'))
    expect(router.state.location.search).toEqual({ redirect: '/invite' })
  })

  it('shouldLeaveNoAddressOfThePickerBehindWhenThePersonHasToSignInAgainAtTheGate', async () => {
    serveAlexAndToni()
    server.use(
      http.post(
        '/api/auth/select-profile',
        () => HttpResponse.json({ code: 'AUTHENTICATION_REQUIRED' }, { status: 401 }),
        { once: true },
      ),
      http.post('/api/auth/login', () => HttpResponse.json({ ...TOKENS, scope: 'account' })),
    )
    const { router, user } = renderAppAt('/invite')
    await screen.findByLabelText(/^invitation code/i)
    await act(() => router.navigate({ to: '/select-profile', search: { redirect: '/link' } }))
    await user.click(await screen.findByRole('button', { name: /toni \(pin protected\)/i }))
    const enterThePin = async () => {
      await user.type(await screen.findByLabelText('PIN'), '4242')
      await user.click(screen.getByRole('button', { name: 'Unlock' }))
    }
    await enterThePin()
    await signIn(user)
    await enterThePin()
    await waitFor(() => expect(router.state.location.href).toBe('/link'))

    act(() => router.history.back())

    await screen.findByLabelText(/^invitation code/i)
    expect(router.state.location.href).toBe('/invite')
  })

  it('shouldStayAtTheGateWhenAnotherReadSaysAProfileIsRequired', async () => {
    serveAlexAndToni()
    server.use(
      graphql.query('Libraries', () =>
        HttpResponse.json({
          errors: [{ message: 'profile required', extensions: { code: 'PROFILE_REQUIRED' } }],
        }),
      ),
    )
    const { router, apolloClient } = renderAppAt('/select-profile?profile=p-toni&redirect=%2Flink')
    await screen.findByRole('heading', { name: /enter toni/i })

    await apolloClient.query({ query: LibrariesDocument }).catch(() => undefined)

    expect(router.latestLocation.search).toEqual({ profile: 'p-toni', redirect: '/link' })
    expect(screen.getByRole('heading', { name: /enter toni/i })).toBeInTheDocument()
  })
})
