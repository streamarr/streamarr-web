import { act, screen, waitFor } from '@testing-library/react'
import { graphql, http, HttpResponse } from 'msw'
import { describe, expect, it } from 'vitest'
import { MeDocument } from '../graphql/generated/graphql'
import { watchingConnection } from '../test/continueWatchingFixtures'
import { comeBackOnline, comeBackOnlineUntil } from '../test/graphqlResponses'
import { serveGraphqlSocket, SOCKET_RECONNECT_DEADLINE_MS } from '../test/graphqlSocket'
import { meFixture, profileFixture } from '../test/meFixture'
import { renderAppAt } from '../test/render'
import { settledAddress } from '../test/settledAddress'
import { menuCountReads, server } from '../test/server'
import { signIn } from '../test/signIn'
import { inactiveRenewalBridge, type PageRenewalResult, type RenewalBridge } from './renewalBridge'

const SHARING = '/settings/profile/sharing'
const EXPIRED = 'Your sign-in expired, so this page has stopped updating.'
const SHARE_CODE = 'Share code from the other Household'

/**
 * A server that knows one person, and answers for their sign-in as a test sets it. Without a
 * selected Profile their pages open no live connection.
 */
function serveOnePerson({ profileSelected = false } = {}) {
  const signedIn = {
    as: 'Sam',
    state: 'valid' as 'valid' | 'expired' | 'ended' | 'unreachable',
    /** How often a page asked who is signed in. */
    calls: 0,
  }
  const me = () => ({
    ...meFixture({ profiles: [profileFixture({ selected: profileSelected })] }),
    displayName: signedIn.as,
  })
  server.use(
    http.post('/graphql', async ({ request }) => {
      const { operationName } = (await request.clone().json()) as { operationName: string }
      if (operationName === 'Me') signedIn.calls += 1
      if (signedIn.state === 'unreachable') return HttpResponse.error()
      if (signedIn.state === 'expired')
        return HttpResponse.json({ code: 'EXPIRED_TOKEN' }, { status: 401 })
      if (signedIn.state === 'ended')
        return HttpResponse.json({ code: 'AUTHENTICATION_REQUIRED' }, { status: 401 })
      return undefined
    }),
    http.post('/api/auth/login', () => {
      signedIn.state = 'valid'
      return HttpResponse.json({ accessTokenExpiresAt: '2030-01-01T00:00:00Z', scope: 'account' })
    }),
    graphql.query('Me', () => HttpResponse.json({ data: { me: me() } })),
    graphql.query('Libraries', () => HttpResponse.json({ data: { libraries: [] } })),
    graphql.query('Home', () =>
      HttpResponse.json({ data: { continueWatching: watchingConnection([]), libraries: [] } }),
    ),
    graphql.query('ProfileShares', () =>
      HttpResponse.json({
        data: {
          profileShares: {
            __typename: 'ProfileShareConnection',
            edges: [],
            pageInfo: { endCursor: null, hasNextPage: false },
          },
        },
      }),
    ),
    graphql.mutation('CreatePlaybackSession', () =>
      HttpResponse.json({
        data: {
          createPlaybackSession: {
            playbackSession: null,
            userErrors: [
              { __typename: 'TranscodeCapacityUnavailableError', message: 'Every slot is busy.' },
            ],
          },
        },
      }),
    ),
    ...menuCountReads,
  )
  return signedIn
}

function browserThatAnswers(result: PageRenewalResult): RenewalBridge {
  return { ...inactiveRenewalBridge, refreshNow: () => Promise.resolve(result) }
}

/** Opens the app in a browser that can't renew a sign-in, unless the test names another one. */
function openApp(path: string, renewal: RenewalBridge = inactiveRenewalBridge) {
  return renderAppAt(path, { renewal })
}

async function typeAShareCode(user: ReturnType<typeof openApp>['user'], text: string) {
  await user.click(await screen.findByRole('button', { name: 'Share with another Household' }))
  const field = screen.getByRole('textbox', { name: SHARE_CODE })
  await user.type(field, text)
  return field
}

/** Lets the page read again twice, so that it has taken in the first answer, whatever it was. */
async function readAgain(signedIn: { calls: number }) {
  await comeBackOnlineUntil(signedIn, signedIn.calls + 2)
}

describe('an expired sign-in', () => {
  it('shouldSaySoOverThePageAndKeepWhatThePersonTypedAndTheirFocus', async () => {
    const signedIn = serveOnePerson()
    const { user } = openApp(SHARING)
    const field = await typeAShareCode(user, 'BCD')

    signedIn.state = 'expired'
    comeBackOnline()

    expect(await screen.findByText(EXPIRED)).toBeVisible()
    expect(screen.getByRole('button', { name: 'Sign in again' })).toBeEnabled()
    expect(field).toHaveValue('BCD')
    expect(field).toHaveFocus()
  })

  it('shouldAnnounceItInAPartOfThePageThatWasThereBefore', async () => {
    const signedIn = serveOnePerson()
    openApp(SHARING)
    await screen.findByRole('button', { name: 'Share with another Household' })
    const announcers = document.querySelectorAll('[aria-live="polite"]')

    signedIn.state = 'expired'
    comeBackOnline()

    const sentence = await screen.findByText(EXPIRED)
    expect([...announcers].filter((announcer) => announcer.contains(sentence))).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'Sign in again' }).closest('[aria-live]')).toBeNull()
  })

  it.each([
    { cause: 'the server is away', state: 'unreachable', renewal: inactiveRenewalBridge },
    {
      cause: 'the browser renews it',
      state: 'expired',
      renewal: browserThatAnswers({ kind: 'renewed', expiresAt: '2030-01-01T00:00:00Z' }),
    },
    {
      cause: 'the browser cannot reach the server to renew it',
      state: 'expired',
      renewal: browserThatAnswers({ kind: 'unavailable' }),
    },
  ] as const)('shouldSayNothingWhen $cause', async ({ state, renewal }) => {
    const signedIn = serveOnePerson()
    openApp(SHARING, renewal)
    await screen.findByRole('button', { name: 'Share with another Household' })

    signedIn.state = state
    await readAgain(signedIn)

    expect(screen.queryByText(EXPIRED)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Sign in again' })).not.toBeInTheDocument()
  })

  it('shouldStopSayingSoOnceTheServerAcceptsThePageAgain', async () => {
    const signedIn = serveOnePerson()
    openApp(SHARING)
    await screen.findByRole('button', { name: 'Share with another Household' })
    signedIn.state = 'expired'
    comeBackOnline()
    await screen.findByText(EXPIRED)

    // As after a sign-in in another tab, which shares its cookies.
    signedIn.state = 'valid'
    await readAgain(signedIn)

    await waitFor(() => expect(screen.queryByText(EXPIRED)).not.toBeInTheDocument())
    expect(screen.queryByRole('button', { name: 'Sign in again' })).not.toBeInTheDocument()
  })

  it('shouldReturnToTheSamePageOnceThePersonSignsInAgain', async () => {
    const signedIn = serveOnePerson()
    const { user, router } = openApp(`${SHARING}?from=menu`)
    await screen.findByRole('button', { name: 'Share with another Household' })
    const address = await settledAddress(router)
    signedIn.state = 'expired'
    comeBackOnline()

    await user.click(await screen.findByRole('button', { name: 'Sign in again' }))

    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeVisible()
    expect(router.state.location.search).toEqual({ redirect: address })
    expect(screen.queryByText(EXPIRED)).not.toBeInTheDocument()

    await signIn(user)

    expect(
      await screen.findByRole('button', { name: 'Share with another Household' }),
    ).toBeVisible()
    expect(await settledAddress(router)).toBe(address)
    expect(router.state.location.search).toMatchObject({ from: 'menu' })
    expect(screen.queryByText(EXPIRED)).not.toBeInTheDocument()
  })

  it('shouldSayNothingOnTheSignInPageWhenThePageBeforeItSendsOneMoreRequest', async () => {
    const signedIn = serveOnePerson()
    const { user, apolloClient } = openApp(SHARING)
    await screen.findByRole('button', { name: 'Share with another Household' })
    signedIn.state = 'expired'
    comeBackOnline()
    await user.click(await screen.findByRole('button', { name: 'Sign in again' }))
    await screen.findByRole('heading', { name: 'Sign in' })

    await act(() =>
      expect(
        apolloClient.query({ query: MeDocument, fetchPolicy: 'network-only' }),
      ).rejects.toThrow(),
    )

    expect(screen.queryByText(EXPIRED)).not.toBeInTheDocument()
  })

  it('shouldShowNothingOfTheEarlierPersonWhenAnotherOneSignsIn', async () => {
    const signedIn = serveOnePerson()
    const { user } = openApp('/')
    await screen.findByRole('button', { name: /^Profile menu \(Sam\)/ })
    signedIn.state = 'expired'
    comeBackOnline()
    await user.click(await screen.findByRole('button', { name: 'Sign in again' }))

    signedIn.as = 'Mara'
    await signIn(user)

    expect(await screen.findByRole('button', { name: /^Profile menu \(Mara\)/ })).toBeVisible()
    expect(screen.queryByRole('button', { name: /^Profile menu \(Sam\)/ })).not.toBeInTheDocument()
  })

  it.each([
    { page: '/invite', title: 'Create your account' },
    { page: '/reset', title: 'Choose a new password' },
  ])('shouldSayNothingOn $page, which anyone may open', async ({ page, title }) => {
    const signedIn = serveOnePerson()
    const { router } = openApp(page)
    await screen.findByRole('heading', { name: title })
    await act(() => router.navigate({ to: SHARING }))
    await screen.findByRole('button', { name: 'Share with another Household' })
    signedIn.state = 'expired'
    comeBackOnline()
    await screen.findByText(EXPIRED)

    act(() => router.history.back())

    expect(await screen.findByRole('heading', { name: title })).toBeVisible()
    expect(screen.queryByText(EXPIRED)).not.toBeInTheDocument()

    act(() => router.history.forward())

    expect(await screen.findByText(EXPIRED)).toBeVisible()
  })

  it('shouldLeaveThePlayerClearAndSaySoOnThePageAfterIt', async () => {
    const signedIn = serveOnePerson()
    const { router } = openApp('/play/file-1')
    await screen.findByRole('alert')

    signedIn.state = 'expired'
    await readAgain(signedIn)
    expect(screen.queryByText(EXPIRED)).not.toBeInTheDocument()

    await act(() => router.navigate({ to: SHARING }))
    expect(await screen.findByText(EXPIRED)).toBeVisible()
  })
})

describe('an expired sign-in on a page that sends no request', () => {
  /** Opens a page whose live connection then ends, because the access token expired. */
  async function openUntilTheTokenExpires(state: 'expired' | 'ended', renewal?: RenewalBridge) {
    const signedIn = serveOnePerson({ profileSelected: true })
    const socket = serveGraphqlSocket()
    const { router } = openApp(SHARING, renewal)
    await screen.findByRole('button', { name: 'Share with another Household' })
    await waitFor(() => expect(socket.isLive('WatchStateChanged')).toBe(true))
    const address = await settledAddress(router)
    signedIn.state = state
    const callsBefore = signedIn.calls
    socket.expireAccess()
    return { signedIn, socket, router, address, callsSince: () => signedIn.calls - callsBefore }
  }
  const withinTheReconnect = { timeout: SOCKET_RECONNECT_DEADLINE_MS }

  it('shouldSaySoOnceTheServerClosesTheLiveConnection', async () => {
    await openUntilTheTokenExpires('expired')

    expect(await screen.findByText(EXPIRED, {}, withinTheReconnect)).toBeVisible()
  })

  it('shouldBeLiveAgainAtOnceWhenThePersonReturnsFromASignInInAnotherTab', async () => {
    const { signedIn, socket } = await openUntilTheTokenExpires('expired')
    await screen.findByText(EXPIRED, {}, withinTheReconnect)
    // The next retries are seconds apart, and get further apart.
    await waitFor(() => expect(socket.state.connections).toBe(3), { timeout: 4_000 })

    signedIn.state = 'valid'
    socket.renewAccess()
    comeBackOnline()

    await waitFor(() => expect(socket.isLive('WatchStateChanged')).toBe(true))
    expect(screen.queryByText(EXPIRED)).not.toBeInTheDocument()
  })

  it('shouldOpenSignInWhenThePersonHasSignedOutMeanwhile', async () => {
    const { router, address } = await openUntilTheTokenExpires('ended')

    await waitFor(() => expect(router.state.location.pathname).toBe('/login'), withinTheReconnect)
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeVisible()
    expect(router.state.location.search).toEqual({ redirect: address })
  })

  it('shouldAskTheServerNothingWhenTheBrowserCanRenew', async () => {
    const { socket, callsSince } = await openUntilTheTokenExpires(
      'expired',
      browserThatAnswers({ kind: 'unavailable' }),
    )

    // Two retries, at most one and two seconds after the connection before each ended.
    await waitFor(() => expect(socket.state.connections).toBe(3), { timeout: 4_000 })
    expect(callsSince()).toBe(0)
  })

  it('shouldAskTheServerOnceForAllRetriesOfTheConnection', async () => {
    const { socket, callsSince } = await openUntilTheTokenExpires('expired')
    await screen.findByText(EXPIRED, {}, withinTheReconnect)

    await waitFor(() => expect(socket.state.connections).toBe(3), { timeout: 4_000 })

    expect(callsSince()).toBe(1)
  })
})
