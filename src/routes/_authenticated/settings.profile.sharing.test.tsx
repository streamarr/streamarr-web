import { act, screen, waitFor } from '@testing-library/react'
import { graphql, http, HttpResponse } from 'msw'
import { describe, expect, it } from 'vitest'
import { shareCodeLink } from '../../identity/shareCode'
import { meFixture, PROFILE_ID, profileFixture } from '../../test/meFixture'
import { renderAppAt } from '../../test/render'
import { managedProfilesRead, menuCountReads, server } from '../../test/server'
import { SENT_SHARE_CODE, serveShareCodeQuestions, SHARE_CODE } from '../../test/shareCodeFixtures'
import { signIn } from '../../test/signIn'

const SHARING = '/settings/profile/sharing'
const LINK = new URL(shareCodeLink(SHARE_CODE, 'https://streamarr.test'))
const ARRIVAL = `${LINK.pathname}${LINK.search}`

// An account session with no selected Profile: a link can arrive before anyone picks one.
function serveSharing() {
  server.use(
    graphql.query('Me', () =>
      HttpResponse.json({ data: { me: meFixture({ profiles: [profileFixture()] }) } }),
    ),
    graphql.query('Libraries', () => HttpResponse.json({ data: { libraries: [] } })),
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
  it('shouldReviewTheOfferOfALinksCodeAndTakeTheCodeOutOfTheAddressWhenASignedInPersonArrives', async () => {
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

    const asked = serveSharing()
    server.use(
      http.post('/api/auth/login', () =>
        HttpResponse.json({ accessTokenExpiresAt: '2026-08-05T12:00:00Z', scope: 'account' }),
      ),
    )
    await signIn(user)

    expect(
      await screen.findByRole('heading', { name: 'Share your Profile with Cabin?' }),
    ).toBeVisible()
    expect(asked.lookUps).toEqual([{ input: { code: SENT_SHARE_CODE } }])
    await waitFor(() => expect(router.state.location.search).toEqual({ profile: PROFILE_ID }))
  })

  it('shouldGoBackToThePageBeforeTheLinkWhenThePersonHadToSignIn', async () => {
    server.use(
      http.post('/graphql', () =>
        HttpResponse.json({ code: 'AUTHENTICATION_REQUIRED' }, { status: 401 }),
      ),
    )
    const { router, user } = renderAppAt('/invite')
    await screen.findByLabelText(/^invitation code/i)
    act(() => router.history.push(ARRIVAL))
    await waitFor(() => expect(router.state.location.pathname).toBe('/login'))
    serveSharing()
    server.use(
      http.post('/api/auth/login', () =>
        HttpResponse.json({ accessTokenExpiresAt: '2026-08-05T12:00:00Z', scope: 'account' }),
      ),
    )
    await signIn(user)
    await screen.findByRole('heading', { name: 'Share your Profile with Cabin?' })
    await waitFor(() => expect(router.state.location.search).toEqual({ profile: PROFILE_ID }))

    const visited: string[] = []
    router.history.subscribe(({ location }) => visited.push(location.href))
    act(() => router.history.back())

    expect(await screen.findByLabelText(/^invitation code/i)).toBeVisible()
    // The address of the sign-in page holds the code in ?redirect=, so Back must not visit it.
    expect(visited).toEqual(['/invite'])
  })
})
