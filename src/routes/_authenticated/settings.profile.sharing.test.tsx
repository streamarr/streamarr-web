import { act, screen, waitFor } from '@testing-library/react'
import { graphql, http, HttpResponse } from 'msw'
import { describe, expect, it } from 'vitest'
import { shareCodeLink } from '../../identity/shareCode'
import { PROFILE_REQUIRED } from '../../test/graphqlResponses'
import { meFixture, PROFILE_ID, profileFixture } from '../../test/meFixture'
import { renderAppAt } from '../../test/render'
import { managedProfilesRead, menuCountReads, server } from '../../test/server'
import { SENT_SHARE_CODE, serveShareCodeQuestions, SHARE_CODE } from '../../test/shareCodeFixtures'
import { signIn } from '../../test/signIn'

const SHARING = '/settings/profile/sharing'
const LINK = new URL(shareCodeLink(SHARE_CODE, 'https://streamarr.test'))
const ARRIVAL = `${LINK.pathname}${LINK.search}`

// Someone who has just signed in watches as nobody yet, and the server refuses the libraries.
function serveSharing({ watching = true, pinConfigured = false } = {}) {
  const session = { watching }
  server.use(
    graphql.query('Me', () =>
      HttpResponse.json({
        data: {
          me: meFixture({
            scope: session.watching ? 'profile' : 'account',
            profiles: [profileFixture({ selected: session.watching, pinConfigured })],
          }),
        },
      }),
    ),
    graphql.query('Libraries', () =>
      HttpResponse.json(session.watching ? { data: { libraries: [] } } : PROFILE_REQUIRED),
    ),
    http.post('/api/auth/select-profile', () => {
      session.watching = true
      return HttpResponse.json({ accessTokenExpiresAt: '2026-08-05T12:00:00Z', scope: 'profile' })
    }),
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
    ...menuCountReads,
    managedProfilesRead,
  )
  return serveShareCodeQuestions()
}

describe('/settings/profile/sharing', () => {
  it('shouldReviewTheShareRequestOfALinksCodeAndTakeTheCodeOutOfTheAddressWhenASignedInPersonArrives', async () => {
    const asked = serveSharing()
    const { router } = renderAppAt(ARRIVAL)

    const question = await screen.findByRole('heading', { name: 'Share your Profile with Cabin?' })
    // The review takes focus once it has rendered, which a loaded machine can show a moment apart.
    await waitFor(() => expect(question).toHaveFocus())
    expect(asked.lookUps).toEqual([{ input: { code: SENT_SHARE_CODE } }])
    // Taken out through the router, so the history entry keeps its index and key.
    await waitFor(() => expect(router.state.location.search).toEqual({ profile: PROFILE_ID }))
    expect(router.state.location.pathname).toBe(SHARING)
    expect(typeof router.state.location.state.__TSR_index).toBe('number')
    expect(router.history).toHaveLength(1)
  })

  it('shouldLookNothingUpWhenThePersonReloadsThePageTheLinkOpened', async () => {
    const asked = serveSharing()
    const { router, unmount } = renderAppAt(ARRIVAL)
    await screen.findByRole('heading', { name: 'Share your Profile with Cabin?' })
    await waitFor(() => expect(router.state.location.search).toEqual({ profile: PROFILE_ID }))
    const reloaded = router.state.location.href
    unmount()

    renderAppAt(reloaded)

    expect(
      await screen.findByRole('button', { name: 'Share with another Household' }),
    ).toBeVisible()
    expect(
      screen.queryByRole('textbox', { name: 'Share code from the other Household' }),
    ).not.toBeInTheDocument()
    expect(asked.lookUps).toHaveLength(1)
  })

  it('shouldLookALinksCodeUpOnceWhenThePersonOpensTheFormAgain', async () => {
    const asked = serveSharing()
    const { user } = renderAppAt(ARRIVAL)

    await screen.findByRole('heading', { name: 'Share your Profile with Cabin?' })
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    await user.click(screen.getByRole('button', { name: 'Share with another Household' }))

    expect(
      screen.getByRole('textbox', { name: 'Share code from the other Household' }),
    ).toHaveValue('')
    expect(asked.lookUps).toHaveLength(1)
  })

  it('shouldSayALinksCodeIsEightLettersWithoutAskingTheServerWhenItCannotBeOne', async () => {
    const asked = serveSharing()
    renderAppAt(`${SHARING}?code=hello`)

    const field = await screen.findByRole('textbox', {
      name: 'Share code from the other Household',
    })
    await waitFor(() => expect(field).toBeInvalid())
    expect(field).toHaveValue('hello')
    expect(field).toHaveAccessibleDescription(
      expect.stringContaining('A share code is 8 letters, like BCDF-GHJK.'),
    )
    expect(asked.lookUps).toEqual([])
  })

  // The router parses a parameter of digits as a number.
  it.each(['12345678', ''])(
    'shouldOpenThePageWithoutTheFormWhenTheLinksCodeIsNoText(%j)',
    async (code) => {
      const asked = serveSharing()
      renderAppAt(`${SHARING}?code=${code}`)

      expect(
        await screen.findByRole('button', { name: 'Share with another Household' }),
      ).toBeVisible()
      expect(asked.lookUps).toEqual([])
    },
  )

  it('shouldCarryALinksCodeThroughSigningInWhenThePersonIsSignedOut', async () => {
    server.use(
      http.post('/graphql', () =>
        HttpResponse.json({ code: 'AUTHENTICATION_REQUIRED' }, { status: 401 }),
      ),
    )
    const { router, user } = renderAppAt(ARRIVAL)
    await waitFor(() => expect(router.state.location.pathname).toBe('/login'))
    expect(router.state.location.search).toEqual({ redirect: ARRIVAL })

    const asked = serveSharing({ watching: false })
    server.use(
      http.post('/api/auth/login', () =>
        HttpResponse.json({ accessTokenExpiresAt: '2026-08-05T12:00:00Z', scope: 'account' }),
      ),
    )
    await signIn(user)
    await user.click(await screen.findByRole('button', { name: 'Alex' }))

    expect(
      await screen.findByRole('heading', { name: 'Share your Profile with Cabin?' }),
    ).toBeVisible()
    expect(asked.lookUps).toEqual([{ input: { code: SENT_SHARE_CODE } }])
    await waitFor(() => expect(router.state.location.search).toEqual({ profile: PROFILE_ID }))
  })

  it('shouldAskForAProfileBeforeItReviewsALinksCodeWhenTheLibrariesCannotBeRead', async () => {
    const asked = serveSharing({ watching: false })
    server.use(graphql.query('Libraries', () => new HttpResponse(null, { status: 503 })))
    const { router, user } = renderAppAt(ARRIVAL)

    await user.click(await screen.findByRole('button', { name: 'Alex' }))

    expect(
      await screen.findByRole('heading', { name: 'Share your Profile with Cabin?' }),
    ).toBeVisible()
    expect(asked.lookUps).toEqual([{ input: { code: SENT_SHARE_CODE } }])
    expect(router.history).toHaveLength(1)
  })

  it.each([
    ['without a PIN', false],
    ['with a PIN', true],
  ])(
    'shouldGoBackToThePageBeforeTheLinkWhenThePersonHadToSignInAndChoseAProfile(%s)',
    async (_what, pinConfigured) => {
      server.use(
        http.post('/graphql', () =>
          HttpResponse.json({ code: 'AUTHENTICATION_REQUIRED' }, { status: 401 }),
        ),
      )
      const { router, user } = renderAppAt('/invite')
      await screen.findByLabelText(/^invitation code/i)
      act(() => router.history.push(ARRIVAL))
      await waitFor(() => expect(router.state.location.pathname).toBe('/login'))
      serveSharing({ watching: false, pinConfigured })
      server.use(
        http.post('/api/auth/login', () =>
          HttpResponse.json({ accessTokenExpiresAt: '2026-08-05T12:00:00Z', scope: 'account' }),
        ),
      )
      await signIn(user)
      await user.click(await screen.findByRole('button', { name: /^Alex/ }))
      if (pinConfigured) {
        await user.type(await screen.findByLabelText('PIN'), '4242')
        // A reload asks for the PIN again and still leads to the code.
        expect(router.state.location.search).toEqual({ profile: PROFILE_ID, redirect: ARRIVAL })
        await user.click(screen.getByRole('button', { name: 'Unlock' }))
      }
      await screen.findByRole('heading', { name: 'Share your Profile with Cabin?' })
      await waitFor(() => expect(router.state.location.search).toEqual({ profile: PROFILE_ID }))

      const visited: string[] = []
      router.history.subscribe(({ location }) => visited.push(location.href))
      act(() => router.history.back())

      expect(await screen.findByLabelText(/^invitation code/i)).toBeVisible()
      // The addresses of the sign-in page and of the Profile picker hold the code in ?redirect=, so
      // Back must visit neither.
      expect(visited).toEqual(['/invite'])
    },
  )
})
