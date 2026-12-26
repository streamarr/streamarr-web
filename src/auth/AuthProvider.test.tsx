import type { ApolloClient } from '@apollo/client'
import { ApolloProvider } from '@apollo/client/react'
import { render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import userEvent from '@testing-library/user-event'
import { graphql, HttpResponse, http } from 'msw'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { server } from '../test/server'
import { createApolloClient } from '../graphql/client'
import {
  LibrariesDocument,
  MeDocument,
  SetLanguageOverrideDocument,
  type SetLanguageOverrideMutation,
  type SetLanguageOverrideMutationVariables,
  UnreadNotificationCountDocument,
} from '../graphql/generated/graphql'
import { refuseCsrfToken } from '../test/csrfCookie'
import { deferred } from '../test/deferred'
import { meFixture } from '../test/meFixture'
import { AuthProvider, useAuth } from './AuthProvider'
import { CSRF_HEADER, CSRF_REJECTION_CODE, readCsrfCookie } from './csrf'
import { AuthApiError } from './api'
import { createSessionStore, type SessionStore } from './session'

const TOKENS = {
  accessTokenExpiresAt: '2026-08-06T12:10:00Z',
  scope: 'profile',
}

const NEXT_TOKENS = { ...TOKENS, accessTokenExpiresAt: '2026-08-06T13:00:00Z' }

/** Settles once the server has answered the next request to `path`. */
function responseTo(path: string): Promise<void> {
  return new Promise((resolve) => {
    const onResponse = ({ request }: { request: Request }) => {
      if (new URL(request.url).pathname !== path) return
      server.events.removeListener('response:mocked', onResponse)
      resolve()
    }
    server.events.on('response:mocked', onResponse)
  })
}

function LoginHarness() {
  const auth = useAuth()
  return (
    <button
      onClick={() => void auth.login({ email: 'user@example.com', password: 'correct password' })}
    >
      Sign in
    </button>
  )
}

function PasswordHarness() {
  const auth = useAuth()
  const [refusal, setRefusal] = useState<string | null>(null)
  const confirm = () =>
    auth.confirmPassword('correct password').catch((error: Error) => setRefusal(error.name))
  return (
    <>
      <button onClick={() => void confirm()}>Confirm password</button>
      {refusal && <p>{refusal}</p>}
    </>
  )
}

function LogoutHarness() {
  const auth = useAuth()
  const [outcome, setOutcome] = useState('')
  return (
    <>
      <button
        onClick={() =>
          void auth.logout().then(
            () => setOutcome('Signed out'),
            () => setOutcome('Sign-out refused'),
          )
        }
      >
        Sign out
      </button>
      <p>{outcome}</p>
    </>
  )
}

function SwitchHarness() {
  const auth = useAuth()
  return (
    <>
      <button onClick={() => void auth.selectProfile('profile-2')}>Switch profile</button>
      <button onClick={() => void auth.selectHousehold('household-2')}>Switch household</button>
    </>
  )
}

function PinHarness() {
  const auth = useAuth()
  return (
    <button onClick={() => void auth.selectProfile('profile-2', '0000').catch(() => {})}>
      Enter PIN
    </button>
  )
}

function SwitchOutcomeHarness() {
  const auth = useAuth()
  const [outcome, setOutcome] = useState('')
  return (
    <>
      <button
        onClick={() =>
          void auth.selectProfile('profile-3', '1111').then(
            () => setOutcome('Switched'),
            () => setOutcome('Switch refused'),
          )
        }
      >
        Select with PIN
      </button>
      <p>{outcome}</p>
    </>
  )
}

function subscriptionsFake() {
  return { stop: vi.fn(), replaceSocket: vi.fn() }
}

describe('AuthProvider renewal', () => {
  it('shouldAdoptEveryCredentialIssuingResponseIntoRenewal', async () => {
    server.use(http.post('/api/auth/login', () => HttpResponse.json(TOKENS)))
    const renewal = {
      adoptExpiry: vi.fn(),
      refreshNow: vi.fn(),
      stop: vi.fn(),
    }
    const session = createSessionStore(async () => 'anonymous')
    const subscriptions = subscriptionsFake()
    render(
      <ApolloProvider client={createApolloClient(() => {})}>
        <AuthProvider sessionStore={session} renewal={renewal} subscriptions={subscriptions}>
          <LoginHarness />
        </AuthProvider>
      </ApolloProvider>,
    )

    await userEvent.setup().click(screen.getByRole('button', { name: 'Sign in' }))

    await waitFor(() => {
      expect(renewal.adoptExpiry).toHaveBeenCalledWith(TOKENS.accessTokenExpiresAt)
    })
  })

  it('shouldAdoptTheSessionOfAConfirmedPasswordAndKeepWhatIsCached', async () => {
    const sent: unknown[] = []
    server.use(
      http.post('/api/auth/reauth', async ({ request }) => {
        sent.push(await request.json())
        return HttpResponse.json(TOKENS)
      }),
    )
    const renewal = { adoptExpiry: vi.fn(), refreshNow: vi.fn(), stop: vi.fn() }
    const session = createSessionStore(async () => 'authenticated')
    const client = createApolloClient(() => {})
    client.writeQuery({ query: MeDocument, data: { me: meFixture() } })
    render(
      <ApolloProvider client={client}>
        <AuthProvider sessionStore={session} renewal={renewal} subscriptions={subscriptionsFake()}>
          <PasswordHarness />
        </AuthProvider>
      </ApolloProvider>,
    )

    await userEvent.setup().click(screen.getByRole('button', { name: 'Confirm password' }))

    await waitFor(() =>
      expect(renewal.adoptExpiry).toHaveBeenCalledWith(TOKENS.accessTokenExpiresAt),
    )
    expect(sent).toEqual([{ password: 'correct password' }])
    expect(client.readQuery({ query: MeDocument })?.me.displayName).toBe('Owner')
  })

  it.each([
    ['confirms the password', () => HttpResponse.json(TOKENS)],
    [
      'asks for the CSRF token again',
      () => HttpResponse.json({ code: CSRF_REJECTION_CODE }, { status: 403 }),
    ],
    [
      'says that the session has ended',
      () => HttpResponse.json({ code: 'SESSION_REVOKED' }, { status: 401 }),
    ],
  ])('shouldHeedNoAnswerThat(%s)AfterTheSignOut', async (_, answer) => {
    const held = deferred()
    let asked = 0
    server.use(
      http.post('/api/auth/reauth', async () => {
        asked += 1
        await held.promise
        return answer()
      }),
      http.post('/api/auth/refresh/revoke', () => new HttpResponse(null, { status: 204 })),
    )
    const renewal = { adoptExpiry: vi.fn(), refreshNow: vi.fn(), stop: vi.fn() }
    const session = createSessionStore(async () => 'anonymous')
    render(
      <ApolloProvider client={createApolloClient(() => {})}>
        <AuthProvider sessionStore={session} renewal={renewal} subscriptions={subscriptionsFake()}>
          <PasswordHarness />
          <LogoutHarness />
        </AuthProvider>
      </ApolloProvider>,
    )
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Confirm password' }))
    await user.click(screen.getByRole('button', { name: 'Sign out' }))
    await waitFor(() => expect(renewal.stop).toHaveBeenCalled())

    held.resolve()

    // Not the server's refusal, which would send the person who signs in next to sign in again.
    expect(await screen.findByText('OperationOfEarlierIdentityError')).toBeVisible()
    expect(asked).toBe(1)
    expect(renewal.adoptExpiry).not.toHaveBeenCalled()
    expect(await session.ensure()).toBe('anonymous')
  })

  it('shouldStopRenewalAfterLogoutCompletes', async () => {
    server.use(http.post('/api/auth/refresh/revoke', () => new HttpResponse(null, { status: 204 })))
    const renewal = {
      adoptExpiry: vi.fn(),
      refreshNow: vi.fn(),
      stop: vi.fn(),
    }
    const session = createSessionStore(async () => 'authenticated')
    const subscriptions = subscriptionsFake()
    render(
      <ApolloProvider client={createApolloClient(() => {})}>
        <AuthProvider sessionStore={session} renewal={renewal} subscriptions={subscriptions}>
          <LogoutHarness />
        </AuthProvider>
      </ApolloProvider>,
    )

    await userEvent.setup().click(screen.getByRole('button', { name: 'Sign out' }))

    await waitFor(() => expect(renewal.stop).toHaveBeenCalledOnce())
  })

  it('shouldClearLocalSessionWhenServerRevocationFails', async () => {
    server.use(
      http.post('/api/auth/logout', () => HttpResponse.json({}, { status: 503 })),
      http.post('/api/auth/refresh/revoke', () => HttpResponse.json({}, { status: 503 })),
    )
    const renewal = {
      adoptExpiry: vi.fn(),
      refreshNow: vi.fn(),
      stop: vi.fn(),
    }
    const session = createSessionStore(async () => 'authenticated')
    session.markAuthenticated()
    const subscriptions = subscriptionsFake()
    render(
      <ApolloProvider client={createApolloClient(() => {})}>
        <AuthProvider sessionStore={session} renewal={renewal} subscriptions={subscriptions}>
          <LogoutHarness />
        </AuthProvider>
      </ApolloProvider>,
    )

    await userEvent.setup().click(screen.getByRole('button', { name: 'Sign out' }))

    await waitFor(() => expect(session.peek()).toBe('anonymous'))
    expect(renewal.stop).toHaveBeenCalledOnce()
  })
})

describe('AuthProvider identity cache', () => {
  function renderWithSeededIdentity(session: SessionStore) {
    const client = createApolloClient(() => {})
    client.writeQuery({
      query: MeDocument,
      data: { me: meFixture({ scope: 'profile' }) },
    })
    const renewal = { adoptExpiry: vi.fn(), refreshNow: vi.fn(), stop: vi.fn() }
    const subscriptions = subscriptionsFake()
    render(
      <ApolloProvider client={client}>
        <AuthProvider sessionStore={session} renewal={renewal} subscriptions={subscriptions}>
          <LoginHarness />
          <LogoutHarness />
          <SwitchHarness />
        </AuthProvider>
      </ApolloProvider>,
    )
    return { client, subscriptions }
  }

  it('shouldForgetTheCachedIdentityOnSignOut', async () => {
    server.use(http.post('/api/auth/refresh/revoke', () => new HttpResponse(null, { status: 204 })))
    const { client } = renderWithSeededIdentity(createSessionStore(async () => 'authenticated'))
    expect(client.readQuery({ query: MeDocument })).not.toBeNull()

    await userEvent.setup().click(screen.getByRole('button', { name: 'Sign out' }))

    await waitFor(() => expect(client.readQuery({ query: MeDocument })).toBeNull())
  })

  it('shouldCloseTheSubscriptionSocketOnSignOut', async () => {
    server.use(http.post('/api/auth/refresh/revoke', () => new HttpResponse(null, { status: 204 })))
    const { subscriptions } = renderWithSeededIdentity(
      createSessionStore(async () => 'authenticated'),
    )

    await userEvent.setup().click(screen.getByRole('button', { name: 'Sign out' }))

    await waitFor(() => expect(subscriptions.stop).toHaveBeenCalledOnce())
    expect(subscriptions.replaceSocket).not.toHaveBeenCalled()
  })

  it.each([
    { button: 'Switch profile', endpoint: '/api/auth/select-profile' },
    { button: 'Switch household', endpoint: '/api/auth/select-household' },
  ])(
    'shouldReplaceTheSocketBeforeForgettingTheEarlierIdentityOn$button',
    async ({ button, endpoint }) => {
      server.use(http.post(endpoint, () => HttpResponse.json(TOKENS)))
      const { client, subscriptions } = renderWithSeededIdentity(
        createSessionStore(async () => 'authenticated'),
      )
      let cachedWhenReplaced: unknown
      subscriptions.replaceSocket.mockImplementation(() => {
        cachedWhenReplaced = client.readQuery({ query: MeDocument })
      })

      await userEvent.setup().click(screen.getByRole('button', { name: button }))

      await waitFor(() => expect(client.readQuery({ query: MeDocument })).toBeNull())
      expect(subscriptions.replaceSocket).toHaveBeenCalledOnce()
      expect(cachedWhenReplaced).not.toBeNull()
      expect(subscriptions.stop).not.toHaveBeenCalled()
    },
  )

  it('shouldForgetTheCachedIdentityOnSignIn', async () => {
    server.use(http.post('/api/auth/login', () => HttpResponse.json(TOKENS)))
    const { client } = renderWithSeededIdentity(createSessionStore(async () => 'anonymous'))
    expect(client.readQuery({ query: MeDocument })).not.toBeNull()

    await userEvent.setup().click(screen.getByRole('button', { name: 'Sign in' }))

    await waitFor(() => expect(client.readQuery({ query: MeDocument })).toBeNull())
  })
})

// The browser installs the new identity's cookie when the switch's response arrives, before the
// client has read the response, so the cookie names a profile here and the server reads it.
describe('AuthProvider operations during an identity switch', () => {
  const SWITCHES = [
    { button: 'Switch profile', endpoint: '/api/auth/select-profile' },
    { button: 'Switch household', endpoint: '/api/auth/select-household' },
  ]

  function renderSwitchable() {
    const client = createApolloClient(() => {})
    client.writeQuery({ query: MeDocument, data: { me: meFixture({ scope: 'profile' }) } })
    render(
      <ApolloProvider client={client}>
        <AuthProvider
          sessionStore={createSessionStore(async () => 'authenticated')}
          renewal={{ adoptExpiry: vi.fn(), stop: vi.fn() }}
          subscriptions={subscriptionsFake()}
        >
          <SwitchHarness />
          <PinHarness />
        </AuthProvider>
      </ApolloProvider>,
    )
    return client
  }

  function serveOverridesUnder(cookie: { profile: string }): string[] {
    const storedUnder: string[] = []
    server.use(
      graphql.mutation<SetLanguageOverrideMutation, SetLanguageOverrideMutationVariables>(
        'SetLanguageOverride',
        () => {
          storedUnder.push(cookie.profile)
          return HttpResponse.json({
            data: { setLanguageOverride: { item: null, userErrors: [] } },
          })
        },
      ),
    )
    return storedUnder
  }

  // Settles to 'stored' or to the refusal, so a refusal before the test awaits it is not unhandled.
  function storeOverride(client: ApolloClient): Promise<'stored' | Error> {
    return client
      .mutate({
        mutation: SetLanguageOverrideDocument,
        variables: { input: { itemId: 'episode-1', audioLanguage: 'JA' } },
      })
      .then(
        () => 'stored' as const,
        (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
      )
  }

  it.each(SWITCHES)(
    'shouldSendNothingUnderTheNewIdentityWhenTheEarlierOneSendsAsTheSwitchArrivesOn$button',
    async ({ button, endpoint }) => {
      const cookie = { profile: 'profile-1' }
      const storedUnder = serveOverridesUnder(cookie)
      const client = renderSwitchable()
      let lateStore: Promise<'stored' | Error> | undefined
      server.use(
        http.post(endpoint, () => {
          cookie.profile = 'profile-2'
          lateStore = storeOverride(client)
          return HttpResponse.json(TOKENS)
        }),
      )

      await userEvent.setup().click(screen.getByRole('button', { name: button }))

      await waitFor(() => expect(lateStore).toBeDefined())
      expect(await lateStore).toBeInstanceOf(Error)
      expect(storedUnder).toEqual([])
    },
  )

  it('shouldSendTheHeldOperationUnderTheEarlierIdentityWhenTheSwitchFails', async () => {
    const cookie = { profile: 'profile-1' }
    const storedUnder = serveOverridesUnder(cookie)
    const client = renderSwitchable()
    let heldStore: Promise<'stored' | Error> | undefined
    server.use(
      http.post('/api/auth/select-profile', () => {
        heldStore = storeOverride(client)
        return HttpResponse.json({ status: 403, title: 'Forbidden' }, { status: 403 })
      }),
    )

    await userEvent.setup().click(screen.getByRole('button', { name: 'Enter PIN' }))

    await waitFor(() => expect(heldStore).toBeDefined())
    expect(await heldStore).toBe('stored')
    expect(storedUnder).toEqual(['profile-1'])
  })

  it.each(SWITCHES)(
    'shouldSendUnderTheNewIdentityWhenTheSwitchHasResetTheStoreOn$button',
    async ({ button, endpoint }) => {
      const cookie = { profile: 'profile-1' }
      const storedUnder = serveOverridesUnder(cookie)
      const client = renderSwitchable()
      server.use(
        http.post(endpoint, () => {
          cookie.profile = 'profile-2'
          return HttpResponse.json(TOKENS)
        }),
      )

      await userEvent.setup().click(screen.getByRole('button', { name: button }))
      await waitFor(() => expect(client.readQuery({ query: MeDocument })).toBeNull())

      expect(await storeOverride(client)).toBe('stored')
      expect(storedUnder).toEqual(['profile-2'])
    },
  )
})

describe('AuthProvider identity fence beyond the first send', () => {
  function renderSwitchable() {
    const client = createApolloClient(() => {})
    const renewal = { adoptExpiry: vi.fn(), stop: vi.fn() }
    client.writeQuery({ query: MeDocument, data: { me: meFixture({ scope: 'profile' }) } })
    render(
      <ApolloProvider client={client}>
        <AuthProvider
          sessionStore={createSessionStore(async () => 'authenticated')}
          renewal={renewal}
          subscriptions={subscriptionsFake()}
        >
          <SwitchHarness />
          <PinHarness />
          <LoginHarness />
          <LogoutHarness />
          <SwitchOutcomeHarness />
        </AuthProvider>
      </ApolloProvider>,
    )
    return { client, renewal }
  }

  function storeOverride(client: ApolloClient): Promise<'stored' | Error> {
    return client
      .mutate({
        mutation: SetLanguageOverrideDocument,
        variables: { input: { itemId: 'episode-1', audioLanguage: 'JA' } },
      })
      .then(
        () => 'stored' as const,
        (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
      )
  }

  it('shouldSendNoCsrfRetryUnderTheNewIdentityWhenTheRejectionArrivesAfterTheSwitch', async () => {
    const cookie = { profile: 'profile-1' }
    const sentUnder: string[] = []
    let releaseRejection: () => void = () => {}
    const rejectionHeld = new Promise<void>((resolve) => {
      releaseRejection = resolve
    })
    server.use(
      // A CSRF rejection is the server's REST error body, not a GraphQL response.
      http.post('/graphql', async ({ request }) => {
        const { operationName } = (await request.clone().json()) as { operationName?: string }
        if (operationName !== 'SetLanguageOverride') return undefined
        sentUnder.push(cookie.profile)
        if (sentUnder.length === 1) {
          await rejectionHeld
          return HttpResponse.json({ code: CSRF_REJECTION_CODE }, { status: 403 })
        }
        return HttpResponse.json({
          data: { setLanguageOverride: { item: null, userErrors: [] } },
        })
      }),
      http.post('/api/auth/select-profile', () => {
        cookie.profile = 'profile-2'
        return HttpResponse.json(TOKENS)
      }),
    )
    const { client } = renderSwitchable()
    const store = storeOverride(client)
    await waitFor(() => expect(sentUnder).toEqual(['profile-1']))

    await userEvent.setup().click(screen.getByRole('button', { name: 'Switch profile' }))
    await waitFor(() => expect(client.readQuery({ query: MeDocument })).toBeNull())
    releaseRejection()

    expect(await store).toBeInstanceOf(Error)
    expect(sentUnder).toEqual(['profile-1'])
  })

  it('shouldEchoTheCurrentCsrfCookieWhenAFailedSwitchReleasesAHeldCsrfRetry', async () => {
    const issueCsrfToken = (token: string) => {
      document.cookie = `__Host-XSRF-TOKEN=${token}; Secure; Path=/`
    }
    issueCsrfToken('token-1')
    onTestFinished(() => {
      document.cookie = '__Host-XSRF-TOKEN=; Max-Age=0; Secure; Path=/'
    })
    const overrideHeaders: (string | null)[] = []
    const overrideRejected = deferred()
    const switchRejected = deferred()
    let switchAttempts = 0
    server.use(
      // The server's double-submit check: the header must echo the cookie the browser holds now.
      http.post('/graphql', async ({ request }) => {
        const { operationName } = (await request.clone().json()) as { operationName?: string }
        if (operationName !== 'SetLanguageOverride') return undefined
        const header = request.headers.get(CSRF_HEADER)
        overrideHeaders.push(header)
        if (overrideHeaders.length === 1) {
          await overrideRejected.promise
          issueCsrfToken('token-2')
          return HttpResponse.json({ code: CSRF_REJECTION_CODE }, { status: 403 })
        }
        if (header !== readCsrfCookie()) {
          return HttpResponse.json({ code: CSRF_REJECTION_CODE }, { status: 403 })
        }
        return HttpResponse.json({
          data: { setLanguageOverride: { item: null, userErrors: [] } },
        })
      }),
      http.post('/api/auth/select-profile', async () => {
        switchAttempts += 1
        if (switchAttempts === 1) {
          await switchRejected.promise
          issueCsrfToken('token-3')
          return HttpResponse.json({ code: CSRF_REJECTION_CODE }, { status: 403 })
        }
        return HttpResponse.json({ status: 403, title: 'Forbidden' }, { status: 403 })
      }),
    )
    const { client } = renderSwitchable()
    const store = storeOverride(client)
    await waitFor(() => expect(overrideHeaders).toEqual(['token-1']))
    await userEvent.setup().click(screen.getByRole('button', { name: 'Select with PIN' }))
    await waitFor(() => expect(switchAttempts).toBe(1))

    overrideRejected.resolve()
    // A bounded settle before asserting that the CSRF retry stays held while the switch is underway.
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(overrideHeaders).toEqual(['token-1'])
    switchRejected.resolve()

    expect(await screen.findByText('Switch refused')).toBeInTheDocument()
    expect(await store).toBe('stored')
    expect(overrideHeaders).toEqual(['token-1', 'token-3'])
  })

  it('shouldRefuseHeldOperationsAndResetTheStoreWhenTheSwitchAnswerCannotBeRead', async () => {
    const cookie = { profile: 'profile-1' }
    const sentUnder: string[] = []
    let heldStore: Promise<'stored' | Error> | undefined
    const { client } = renderSwitchable()
    server.use(
      graphql.mutation<SetLanguageOverrideMutation, SetLanguageOverrideMutationVariables>(
        'SetLanguageOverride',
        () => {
          sentUnder.push(cookie.profile)
          return HttpResponse.json({
            data: { setLanguageOverride: { item: null, userErrors: [] } },
          })
        },
      ),
      http.post('/api/auth/select-profile', () => {
        cookie.profile = 'profile-2'
        heldStore = storeOverride(client)
        return new HttpResponse('{"accessTokenExpiresAt":', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }),
    )

    await userEvent.setup().click(screen.getByRole('button', { name: 'Enter PIN' }))

    await waitFor(() => expect(heldStore).toBeDefined())
    expect(await heldStore).toBeInstanceOf(Error)
    expect(sentUnder).toEqual([])
    await waitFor(() => expect(client.readQuery({ query: MeDocument })).toBeNull())
  })

  it('shouldReportTheSwitchAsMadeWhenAPageStopsReadingAfterIt', async () => {
    const answer = deferred()
    onTestFinished(answer.resolve)
    let reads = 0
    server.use(
      graphql.query('Me', async () => {
        reads += 1
        await answer.promise
        return HttpResponse.json({ data: { me: meFixture({ scope: 'profile' }) } })
      }),
      http.post('/api/auth/select-profile', () => HttpResponse.json(TOKENS)),
    )
    const { client } = renderSwitchable()
    const page = client.watchQuery({ query: MeDocument }).subscribe({})

    await userEvent.setup().click(screen.getByRole('button', { name: 'Select with PIN' }))
    await waitFor(() => expect(reads).toBe(1))
    page.unsubscribe()

    expect(await screen.findByText('Switched')).toBeInTheDocument()
  })

  it('shouldReportTheSwitchAsMadeWhenAPageCannotReadAfterIt', async () => {
    server.use(
      graphql.query('Me', () => HttpResponse.error()),
      http.post('/api/auth/select-profile', () => HttpResponse.json(TOKENS)),
    )
    const { client } = renderSwitchable()
    const page = client.watchQuery({ query: MeDocument }).subscribe({ error: () => undefined })
    onTestFinished(() => page.unsubscribe())

    await userEvent.setup().click(screen.getByRole('button', { name: 'Select with PIN' }))

    expect(await screen.findByText('Switched')).toBeInTheDocument()
  })

  it('shouldLetTheNextAccountSendWhenASignOutAndSignInFollowASwitchThatHasNotAnswered', async () => {
    const cookie = { profile: 'profile-1' }
    const sentUnder: string[] = []
    let answerSwitch: (answer: Response) => void = () => {}
    const switchAnswer = new Promise<Response>((resolve) => {
      answerSwitch = resolve
    })
    server.use(
      graphql.mutation<SetLanguageOverrideMutation, SetLanguageOverrideMutationVariables>(
        'SetLanguageOverride',
        () => {
          sentUnder.push(cookie.profile)
          return HttpResponse.json({
            data: { setLanguageOverride: { item: null, userErrors: [] } },
          })
        },
      ),
      http.post('/api/auth/select-profile', () => switchAnswer),
      http.post('/api/auth/refresh/revoke', () => new HttpResponse(null, { status: 204 })),
      http.post('/api/auth/login', () => {
        cookie.profile = 'account-2'
        return HttpResponse.json(TOKENS)
      }),
    )
    const { client, renewal } = renderSwitchable()
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Enter PIN' }))
    const earlier = storeOverride(client)

    await user.click(screen.getByRole('button', { name: 'Sign out' }))
    await user.click(screen.getByRole('button', { name: 'Sign in' }))
    await waitFor(() => expect(renewal.adoptExpiry).toHaveBeenCalled())

    expect(await storeOverride(client)).toBe('stored')
    answerSwitch(HttpResponse.json({ status: 403, title: 'Forbidden' }, { status: 403 }))
    expect(await earlier).toBeInstanceOf(Error)
    expect(sentUnder).toEqual(['account-2'])
  })

  it('shouldNotSendTheSwitchAgainWhenItsCsrfRejectionArrivesAfterASignOutAndSignIn', async () => {
    let selections = 0
    let releaseRejection: () => void = () => {}
    const rejectionHeld = new Promise<void>((resolve) => {
      releaseRejection = resolve
    })
    server.use(
      http.post('/api/auth/select-profile', async () => {
        selections += 1
        if (selections === 1) {
          await rejectionHeld
          return HttpResponse.json({ code: CSRF_REJECTION_CODE }, { status: 403 })
        }
        return HttpResponse.json(TOKENS)
      }),
      http.post('/api/auth/refresh/revoke', () => new HttpResponse(null, { status: 204 })),
      http.post('/api/auth/login', () => HttpResponse.json(TOKENS)),
    )
    const { renewal } = renderSwitchable()
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Select with PIN' }))
    await waitFor(() => expect(selections).toBe(1))

    await user.click(screen.getByRole('button', { name: 'Sign out' }))
    await user.click(screen.getByRole('button', { name: 'Sign in' }))
    await waitFor(() => expect(renewal.adoptExpiry).toHaveBeenCalled())
    const refused = responseTo('/api/auth/select-profile')
    releaseRejection()
    await refused

    // A bounded settle, as nothing shows that the late refusal has been read.
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(screen.queryByText('Switch refused')).not.toBeInTheDocument()
    expect(selections).toBe(1)
  })

  it('shouldNotSendASignOutAgainWhenItsCsrfRejectionArrivesAfterTheNextSignIn', async () => {
    const rejection = deferred()
    onTestFinished(rejection.resolve)
    let revocations = 0
    server.use(
      http.post('/api/auth/refresh/revoke', async () => {
        revocations += 1
        if (revocations > 1) return new HttpResponse(null, { status: 204 })
        await rejection.promise
        return refuseCsrfToken()
      }),
      http.post('/api/auth/login', () => HttpResponse.json(TOKENS)),
    )
    const { renewal } = renderSwitchable()
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Sign out' }))
    await waitFor(() => expect(revocations).toBe(1))

    await user.click(screen.getByRole('button', { name: 'Sign in' }))
    await waitFor(() => expect(renewal.adoptExpiry).toHaveBeenCalled())
    rejection.resolve()

    expect(await screen.findByText('Sign-out refused')).toBeInTheDocument()
    expect(revocations).toBe(1)
  })

  it('shouldSendASignOutAgainAfterItsCsrfRejectionWhenNobodyHasSignedIn', async () => {
    let revocations = 0
    server.use(
      http.post('/api/auth/refresh/revoke', () => {
        revocations += 1
        return revocations > 1 ? new HttpResponse(null, { status: 204 }) : refuseCsrfToken()
      }),
    )
    renderSwitchable()

    await userEvent.setup().click(screen.getByRole('button', { name: 'Sign out' }))

    expect(await screen.findByText('Signed out')).toBeInTheDocument()
    expect(revocations).toBe(2)
  })

  it('shouldNotSendASwitchAgainWhenAnotherSwitchSucceededBeforeItsCsrfRejection', async () => {
    const selected: string[] = []
    let releaseRejection: () => void = () => {}
    const rejectionHeld = new Promise<void>((resolve) => {
      releaseRejection = resolve
    })
    server.use(
      http.post('/api/auth/select-profile', async ({ request }) => {
        const { profileId } = (await request.json()) as { profileId: string }
        selected.push(profileId)
        if (profileId === 'profile-3' && selected.length === 1) {
          await rejectionHeld
          return HttpResponse.json({ code: CSRF_REJECTION_CODE }, { status: 403 })
        }
        return HttpResponse.json(TOKENS)
      }),
    )
    renderSwitchable()
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Select with PIN' }))
    await waitFor(() => expect(selected).toEqual(['profile-3']))

    await user.click(screen.getByRole('button', { name: 'Switch profile' }))
    await waitFor(() => expect(selected).toEqual(['profile-3', 'profile-2']))
    releaseRejection()

    expect(await screen.findByText('Switch refused')).toBeInTheDocument()
    expect(selected).toEqual(['profile-3', 'profile-2'])
  })

  it('shouldResetTheStoreAndSendAgainWhenASwitchAnswersWithoutTokens', async () => {
    const cookie = { profile: 'profile-1' }
    const sentUnder: string[] = []
    server.use(
      graphql.mutation<SetLanguageOverrideMutation, SetLanguageOverrideMutationVariables>(
        'SetLanguageOverride',
        () => {
          sentUnder.push(cookie.profile)
          return HttpResponse.json({
            data: { setLanguageOverride: { item: null, userErrors: [] } },
          })
        },
      ),
      http.post('/api/auth/select-profile', () => {
        cookie.profile = 'profile-2'
        return HttpResponse.json(null)
      }),
    )
    const { client } = renderSwitchable()

    await userEvent.setup().click(screen.getByRole('button', { name: 'Enter PIN' }))
    await waitFor(() => expect(client.readQuery({ query: MeDocument })).toBeNull())

    expect(await storeOverride(client)).toBe('stored')
    expect(sentUnder).toEqual(['profile-2'])
  })
})

// One session on the server: each accepted request changes it, and every GraphQL read is recorded
// with the Household and the Profile that it was made as.
describe('AuthProvider Household switch that keeps the Profile', () => {
  function serveSession() {
    const session = { household: 'household-1', profile: 'profile-1' as string | null }
    const readAs: string[] = []
    const requests: string[] = []
    server.use(
      graphql.query('Me', () => {
        readAs.push(`${session.household} ${session.profile ?? 'no Profile'}`)
        return HttpResponse.json({ data: { me: meFixture() } })
      }),
      http.post('/api/auth/select-household', () => {
        requests.push('select-household')
        session.household = 'household-2'
        session.profile = null
        return HttpResponse.json({ ...TOKENS, scope: 'account' })
      }),
      http.post('/api/auth/select-profile', () => {
        requests.push('select-profile')
        session.profile = 'profile-1'
        return HttpResponse.json(TOKENS)
      }),
    )
    return { session, readAs, requests }
  }

  type OpenNext = (arrival: { profileSelected: boolean }) => Promise<void> | undefined

  function KeepProfileHarness({ openNext }: { openNext?: OpenNext }) {
    const auth = useAuth()
    const [outcome, setOutcome] = useState('')
    return (
      <>
        <button
          onClick={() =>
            void auth.selectHousehold('household-2', { profileId: 'profile-1', openNext }).then(
              ({ scope }) => setOutcome(`Switched with ${scope} scope`),
              (error: unknown) =>
                setOutcome(
                  `Not switched: ${error instanceof AuthApiError ? error.code : 'unknown'}`,
                ),
            )
          }
        >
          Switch Household
        </button>
        <p>{outcome}</p>
      </>
    )
  }

  function renderKeepingProfile(openNext?: OpenNext) {
    const client = createApolloClient(() => {})
    client.writeQuery({ query: MeDocument, data: { me: meFixture() } })
    const page = client.watchQuery({ query: MeDocument }).subscribe({ error: () => undefined })
    onTestFinished(() => page.unsubscribe())
    const subscriptions = subscriptionsFake()
    const renewal = { adoptExpiry: vi.fn(), stop: vi.fn() }
    render(
      <ApolloProvider client={client}>
        <AuthProvider
          sessionStore={createSessionStore(async () => 'authenticated')}
          renewal={renewal}
          subscriptions={subscriptions}
        >
          <KeepProfileHarness openNext={openNext} />
          <LoginHarness />
          <LogoutHarness />
        </AuthProvider>
      </ApolloProvider>,
    )
    return { client, subscriptions, renewal, user: userEvent.setup() }
  }

  const refusal = (code: string, status: number) => () => HttpResponse.json({ code }, { status })

  it('shouldLetNoPageReadBetweenTheHouseholdAndTheProfile', async () => {
    const { readAs, requests } = serveSession()
    const { client, subscriptions, user } = renderKeepingProfile()
    let readBetween: Promise<unknown> | undefined
    server.use(
      http.post(
        '/api/auth/select-profile',
        () => {
          readBetween = client
            .query({ query: MeDocument, fetchPolicy: 'network-only' })
            .catch((error: unknown) => error)
          return undefined
        },
        { once: true },
      ),
    )

    await user.click(screen.getByRole('button', { name: 'Switch Household' }))

    expect(await screen.findByText('Switched with profile scope')).toBeInTheDocument()
    expect(await readBetween).toBeInstanceOf(Error)
    expect(requests).toEqual(['select-household', 'select-profile'])
    expect(readAs).toEqual(['household-2 profile-1'])
    expect(subscriptions.replaceSocket).toHaveBeenCalledOnce()
  })

  it('shouldOpenWhatComesNextBeforeAnyPageReadsAgain', async () => {
    const { readAs } = serveSession()
    const opened = deferred()
    onTestFinished(opened.resolve)
    const openNext = vi.fn(() => opened.promise)
    const { user } = renderKeepingProfile(openNext)

    await user.click(screen.getByRole('button', { name: 'Switch Household' }))
    await waitFor(() => expect(openNext).toHaveBeenCalledWith({ profileSelected: true }))
    // A bounded settle before asserting that no page reads until the next one is open.
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(readAs).toEqual([])
    opened.resolve()

    await screen.findByText('Switched with profile scope')
    expect(readAs).toEqual(['household-2 profile-1'])
    expect(openNext).toHaveBeenCalledOnce()
  })

  it('shouldNeverSendAReadOfAPageThatClosesWhileTheNextOneOpens', async () => {
    serveSession()
    const sent: string[] = []
    server.use(
      graphql.query('Libraries', () => {
        sent.push('Libraries')
        return HttpResponse.json({ data: { libraries: [] } })
      }),
      graphql.query('UnreadNotificationCount', () => {
        sent.push('UnreadNotificationCount')
        return HttpResponse.json({ data: { unreadNotificationCount: 0 } })
      }),
    )
    const opened = deferred()
    onTestFinished(opened.resolve)
    const openNext = vi.fn(() => opened.promise)
    const { client, user } = renderKeepingProfile(openNext)
    await user.click(screen.getByRole('button', { name: 'Switch Household' }))
    await waitFor(() => expect(openNext).toHaveBeenCalled())

    const closing = client.watchQuery({ query: LibrariesDocument }).subscribe({})
    const opening = client.query({ query: UnreadNotificationCountDocument })
    // A bounded settle before asserting that both reads wait for the next page.
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(sent).toEqual([])
    closing.unsubscribe()
    opened.resolve()

    expect((await opening).data).toEqual({ unreadNotificationCount: 0 })
    expect(sent).toEqual(['UnreadNotificationCount'])
  })

  it.each([
    { answer: 'is refused', respond: refusal('PROFILE_ACCESS_DENIED', 403) },
    { answer: 'cannot be read', respond: () => HttpResponse.error() },
  ])('shouldStayInTheHouseholdWithoutAProfileWhenTheProfileThere $answer', async ({ respond }) => {
    const { readAs } = serveSession()
    server.use(http.post('/api/auth/select-profile', respond))
    const openNext = vi.fn(() => undefined)
    const { subscriptions, renewal, user } = renderKeepingProfile(openNext)

    await user.click(screen.getByRole('button', { name: 'Switch Household' }))

    expect(await screen.findByText('Switched with account scope')).toBeInTheDocument()
    expect(openNext).toHaveBeenCalledExactlyOnceWith({ profileSelected: false })
    expect(readAs).toEqual(['household-2 no Profile'])
    expect(subscriptions.replaceSocket).toHaveBeenCalledOnce()
    expect(renewal.adoptExpiry).toHaveBeenCalledExactlyOnceWith(TOKENS.accessTokenExpiresAt)
  })

  it('shouldChangeNothingWhenTheHouseholdIsRefused', async () => {
    const { readAs, requests } = serveSession()
    server.use(http.post('/api/auth/select-household', refusal('HOUSEHOLD_ACCESS_DENIED', 403)))
    const openNext = vi.fn(() => undefined)
    const { client, subscriptions, user } = renderKeepingProfile(openNext)

    await user.click(screen.getByRole('button', { name: 'Switch Household' }))

    expect(await screen.findByText('Not switched: HOUSEHOLD_ACCESS_DENIED')).toBeInTheDocument()
    expect(requests).toEqual([])
    expect(readAs).toEqual([])
    expect(openNext).not.toHaveBeenCalled()
    expect(subscriptions.replaceSocket).not.toHaveBeenCalled()
    expect(client.readQuery({ query: MeDocument })).not.toBeNull()
  })

  it('shouldForgetTheEarlierHouseholdWhenTheSessionEndsBeforeTheProfileIsSelected', async () => {
    serveSession()
    server.use(http.post('/api/auth/select-profile', refusal('AUTHENTICATION_REQUIRED', 401)))
    const openNext = vi.fn(() => undefined)
    const { subscriptions, user } = renderKeepingProfile(openNext)

    await user.click(screen.getByRole('button', { name: 'Switch Household' }))

    expect(await screen.findByText('Not switched: AUTHENTICATION_REQUIRED')).toBeInTheDocument()
    expect(openNext).not.toHaveBeenCalled()
    expect(subscriptions.replaceSocket).toHaveBeenCalledOnce()
  })

  it.each([
    { next: 'a sign-out', button: 'Sign out', expiries: [] },
    { next: 'a sign-in', button: 'Sign in', expiries: [NEXT_TOKENS.accessTokenExpiresAt] },
  ])(
    'shouldChangeNothingMoreWhenTheHouseholdIsAnsweredAfter $next',
    async ({ button, expiries }) => {
      const { requests } = serveSession()
      const answer = deferred()
      onTestFinished(answer.resolve)
      server.use(
        http.post('/api/auth/select-household', async () => {
          requests.push('select-household')
          await answer.promise
          return HttpResponse.json(TOKENS)
        }),
        http.post('/api/auth/login', () => HttpResponse.json(NEXT_TOKENS)),
        http.post('/api/auth/refresh/revoke', () => new HttpResponse(null, { status: 204 })),
      )
      const openNext = vi.fn(() => undefined)
      const { client, renewal, subscriptions, user } = renderKeepingProfile(openNext)
      await user.click(screen.getByRole('button', { name: 'Switch Household' }))
      await waitFor(() => expect(requests).toEqual(['select-household']))
      await user.click(screen.getByRole('button', { name: button }))
      await waitFor(() => expect(client.readQuery({ query: MeDocument })).toBeNull())
      const answered = responseTo('/api/auth/select-household')

      answer.resolve()
      await answered
      // A bounded settle before asserting that the late answer changes nothing.
      await new Promise((resolve) => setTimeout(resolve, 50))

      expect(requests).toEqual(['select-household'])
      expect(renewal.adoptExpiry.mock.calls.flat()).toEqual(expiries)
      expect(subscriptions.replaceSocket).not.toHaveBeenCalled()
      expect(openNext).not.toHaveBeenCalled()
      expect(screen.queryByText(/^(Switched|Not switched)/)).not.toBeInTheDocument()
    },
  )

  it('shouldSendTheReadsOfThePageWhenTheNextOneCannotOpen', async () => {
    serveSession()
    const { client, user } = renderKeepingProfile(() => Promise.reject(new Error('Not opened.')))

    await user.click(screen.getByRole('button', { name: 'Switch Household' }))

    await screen.findByText('Switched with profile scope')
    const read = await client.query({ query: MeDocument, fetchPolicy: 'network-only' })
    expect(read.data?.me).toBeDefined()
  })
})
