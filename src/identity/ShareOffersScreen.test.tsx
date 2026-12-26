import { act, screen, waitFor, within } from '@testing-library/react'
import type { UserEvent } from '@testing-library/user-event'
import { delay, graphql, HttpResponse } from 'msw'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { watchingConnection } from '../test/continueWatchingFixtures'
import { focusesOf, leaveTheConfirmation, type WayOut } from '../test/focus'
import {
  answersInTurn,
  answerWith,
  comeBackOnline,
  comeBackOnlineUntil,
  heldAnswer,
  networkFailure,
  readsThatCanBeHeld,
  refusedWith,
  SERVER_BUSY,
  serverBusy,
  serverFailure,
} from '../test/graphqlResponses'
import { serveGraphqlSocket, SOCKET_RECONNECT_DEADLINE_MS } from '../test/graphqlSocket'
import { HOUSEHOLD_ID, meFixture, profileFixture } from '../test/meFixture'
import { deferred } from '../test/deferred'
import { renderAppAt } from '../test/render'
import {
  leaveForHome,
  leaveForHomeAndReturn,
  openFromTheProfileMenu,
  returnThroughTheProfileMenu,
  type SettingsPage,
} from '../test/returnVisits'
import { server } from '../test/server'
import {
  offer,
  OFFER_ID,
  offeredProfile,
  offersData,
  type OfferNode,
} from '../test/shareOfferFixtures'
import {
  followingShareChanges,
  HIDDEN_ONCE_OVER,
  IN_A_WEEK,
  liveShare,
  shareChanged,
} from '../test/shareChangeFixtures'

const OFFERS = '/settings/household/offers'
const SHARE_OFFERS: SettingsPage = {
  area: 'Household settings',
  heading: 'Pending share requests',
  section: 'Pending share requests',
}
const CODES = '/settings/household/codes'
const CABIN_ID = '55555555-5555-5555-5555-555555555555'
const HOUR = 60 * 60 * 1000

function serve(offers: OfferNode[] = [], me = meFixture()) {
  const socket = serveGraphqlSocket()
  server.use(
    graphql.query('Me', () => HttpResponse.json({ data: { me } })),
    graphql.query('Libraries', () => HttpResponse.json({ data: { libraries: [] } })),
    graphql.query('ShareOffers', ({ variables }) => {
      expect(variables).toEqual({ householdId: HOUSEHOLD_ID })
      return HttpResponse.json({ data: offersData(offers) })
    }),
    // Household settings open on Share codes while no request is pending.
    graphql.query('HouseholdShareCodes', () =>
      HttpResponse.json({
        data: { householdShareCodes: { __typename: 'ShareCodeConnection', edges: [] } },
      }),
    ),
  )
  return socket
}

// The server's answer to how many requests are pending, which decides where Household settings open.
function pendingCount(pendingOfferCount: number) {
  return {
    householdAdministration: { __typename: 'HouseholdAdministration', pendingOfferCount },
  }
}

function serveHomePage() {
  server.use(
    graphql.query('Home', () =>
      HttpResponse.json({ data: { continueWatching: watchingConnection([]), libraries: [] } }),
    ),
  )
}

// The offers the server holds at each read, and whether it fails to read them: a test changes
// them where the server would. The page reads them again once it follows share changes, so no test
// counts on how often it reads.
function serveOffers(offers: OfferNode[]) {
  const held = { offers, reads: 0, failing: false }
  serve()
  server.use(
    graphql.query('ShareOffers', () => {
      held.reads += 1
      if (held.failing) return serverFailure()
      return HttpResponse.json({ data: offersData(held.offers) })
    }),
  )
  return held
}

// Opens Household settings a second time, with `account` as the server's answer to the access
// check. The first arrival also confirms the session, and a failure there never reaches the check.
async function returnToHouseholdSettings(account: () => Response | Promise<Response>) {
  serve()
  const { user } = renderAppAt(OFFERS)
  await screen.findByRole('heading', { level: 1, name: 'Pending share requests' })
  await leaveForHome(user, SHARE_OFFERS)
  server.use(graphql.query('Me', account))
  await openFromTheProfileMenu(user, SHARE_OFFERS.area)
  return user
}

function acceptedPayload() {
  return {
    __typename: 'AcceptProfileSharePayload',
    share: { __typename: 'ProfileShare', id: OFFER_ID, status: 'ACTIVE' },
    userErrors: [],
  }
}

function refusedAcceptance(error: { __typename: string; message: string }) {
  return { __typename: 'AcceptProfileSharePayload', share: null, userErrors: [error] }
}

const NAME_IN_USE = {
  __typename: 'ShareNameConflictError',
  message: 'Another Profile in that Household already uses this name.',
}

function refuseToAccept() {
  server.use(
    graphql.mutation('AcceptProfileShare', () =>
      HttpResponse.json({ data: { acceptProfileShare: refusedAcceptance(NAME_IN_USE) } }),
    ),
  )
}

// The two decisions on an offer, by the confirm button's label.
const DECISIONS = {
  Accept: {
    mutation: 'AcceptProfileShare',
    answer: () => ({ acceptProfileShare: acceptedPayload() }),
    notice: "Alex's Profile is now shared with Smith Family.",
  },
  Decline: {
    mutation: 'RejectProfileShare',
    answer: () => ({ rejectProfileShare: declinedPayload() }),
    notice: "You declined the request to share Alex's Profile.",
  },
}
type DecisionLabel = keyof typeof DECISIONS

function declinedPayload() {
  return {
    __typename: 'RejectProfileSharePayload',
    share: { __typename: 'ProfileShare', id: OFFER_ID, status: 'REJECTED' },
    userErrors: [],
  }
}

function notPendingPayload() {
  return {
    __typename: 'RejectProfileSharePayload',
    share: null,
    userErrors: [{ __typename: 'ShareNotPendingError', message: 'That offer is not pending.' }],
  }
}

function refuseToDecline() {
  server.use(graphql.mutation('RejectProfileShare', serverBusy))
}

/** Decline asks before it sends, and Accept does not. */
async function confirmIfAsked(user: UserEvent) {
  const dialog = screen.queryByRole('dialog')
  if (dialog) await user.click(within(dialog).getByRole('button', { name: 'Decline' }))
}

/** The button that sends the decision on Mara's request: Accept itself, or Decline's confirmation. */
async function deciderOf(user: UserEvent, decision: DecisionLabel) {
  const button = screen.getByRole('button', { name: `${decision} Mara's Profile` })
  if (decision === 'Accept') return button
  await user.click(button)
  return within(screen.getByRole('dialog')).getByRole('button', { name: 'Decline' })
}

describe('Household settings', () => {
  it('shouldOpenOnShareCodesWhenNoShareRequestIsPending', async () => {
    serve()
    const { router } = renderAppAt('/settings/household')

    const page = await screen.findByRole('region', { name: 'Share codes' })
    expect(
      await within(page).findByRole('heading', { level: 1, name: 'Share codes' }),
    ).toBeVisible()
    const menu = screen.getByRole('navigation', { name: 'Household settings' })
    expect(within(menu).getByRole('link', { name: 'Share codes' })).toHaveAttribute(
      'aria-current',
      'page',
    )
    expect(router.state.location.pathname).toBe(CODES)
  })

  it('shouldOpenOnPendingShareRequestsWhenOneIsPending', async () => {
    serve([offer()])
    server.use(graphql.query('PendingOfferCount', answerWith(pendingCount(1))))
    const { router } = renderAppAt('/settings/household')

    const page = await screen.findByRole('region', { name: 'Pending share requests' })
    expect(await within(page).findByRole('button', { name: "Accept Alex's Profile" })).toBeVisible()
    const menu = screen.getByRole('navigation', { name: 'Household settings' })
    expect(within(menu).getByRole('link', { name: 'Pending share requests' })).toHaveAttribute(
      'aria-current',
      'page',
    )
    expect(router.state.location.pathname).toBe(OFFERS)
  })

  it('shouldOpenNoPageUntilTheServerCountsThePendingShareRequests', async () => {
    serve([offer()])
    const counted = heldAnswer(pendingCount(1))
    server.use(graphql.query('PendingOfferCount', counted.answer))
    const { router } = renderAppAt('/settings/household')

    expect(
      await screen.findByRole('status', { name: 'Loading Household settings' }),
    ).toBeInTheDocument()
    expect(router.state.location.pathname).toBe('/settings/household')
    counted.release()

    await waitFor(() => expect(router.state.location.pathname).toBe(OFFERS))
  })

  it('shouldOpenOnShareCodesWhenThePendingShareRequestsCannotBeCounted', async () => {
    serve([offer()])
    server.use(graphql.query('PendingOfferCount', serverFailure))
    const { router } = renderAppAt('/settings/household')

    expect(await screen.findByRole('heading', { level: 1, name: 'Share codes' })).toBeVisible()
    expect(router.state.location.pathname).toBe(CODES)
  })

  it.each([
    { pending: 0, opens: CODES },
    { pending: 2, opens: OFFERS },
  ])(
    'shouldOpenWhereTheProfileMenusCountPointsWhenTheAdminOpensThemFromThere($pending)',
    async ({ pending, opens }) => {
      serve([offer()])
      serveHomePage()
      server.use(graphql.query('PendingOfferCount', answerWith(pendingCount(pending))))
      const { user, router } = renderAppAt('/')
      await screen.findByRole('button', { name: /^Profile menu/ })

      await openFromTheProfileMenu(user, 'Household settings')
      await waitFor(() => expect(router.state.location.pathname).toBe(opens))

      // The page that chose is not one to come back to: Back leaves Household settings.
      act(() => router.history.back())
      await waitFor(() => expect(router.state.location.pathname).toBe('/'))
    },
  )

  it('shouldSayHouseholdSettingsAreForAdminsWhenAHouseholdMemberOpensThem', async () => {
    serve([], meFixture({ householdRole: 'MEMBER' }))
    renderAppAt(OFFERS)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Household settings are available to Household admins using an account session.',
    )
    expect(screen.queryByRole('navigation', { name: 'Household settings' })).not.toBeInTheDocument()
  })

  it('shouldSayHouseholdSettingsAreForAccountSessionsWhenATvSessionOpensThem', async () => {
    serve([], meFixture({ deviceBound: true }))
    renderAppAt(OFFERS)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Household settings are available to Household admins using an account session.',
    )
  })

  it('shouldShowNoSectionUntilTheServerConfirmsAccessAgainWhenTheAdminReturns', async () => {
    const demoted = heldAnswer({ me: meFixture({ householdRole: 'MEMBER' }) })
    await returnToHouseholdSettings(demoted.answer)

    expect(
      await screen.findByRole('status', { name: 'Checking Household settings access' }),
    ).toBeInTheDocument()
    expect(screen.queryByRole('navigation', { name: 'Household settings' })).not.toBeInTheDocument()
    demoted.release()

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Household settings are available to Household admins using an account session.',
    )
    expect(screen.queryByRole('navigation', { name: 'Household settings' })).not.toBeInTheDocument()
  })

  it('shouldStopOfferingHouseholdSettingsOnceTheServerSaysTheAccountIsNoAdmin', async () => {
    const demoted = answerWith({ me: meFixture({ householdRole: 'MEMBER' }) })
    const user = await returnToHouseholdSettings(demoted)
    await screen.findByRole('alert')

    await user.click(screen.getByRole('button', { name: /^Profile menu/ }))

    expect(await screen.findByTestId('profile-menu')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Household settings' })).not.toBeInTheDocument()
  })

  it('shouldRetryWhenAccessToHouseholdSettingsCannotBeConfirmed', async () => {
    const user = await returnToHouseholdSettings(serverFailure)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't confirm your access to Household settings.",
    )

    serve()
    await user.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByRole('heading', { level: 1, name: 'Share codes' })).toBeVisible()
  })

  it('shouldShowTheServersWordsWhenTheServerRefusesTheAccessCheck', async () => {
    await returnToHouseholdSettings(() => refusedWith('This session may not read its account.'))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /^This session may not read its account\.$/,
    )
  })
})

describe('Pending share requests', () => {
  it('shouldSayNoShareRequestIsPendingWhenTheHouseholdHasNone', async () => {
    serve()
    renderAppAt(OFFERS)

    expect(await screen.findByText('No pending share requests.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Accept/ })).not.toBeInTheDocument()
  })

  it('shouldListEachOfferWhenOffersWait', async () => {
    serve([offer()])
    renderAppAt(OFFERS)

    const offered = await screen.findByRole('region', {
      name: 'Pending share requests',
    })
    expect(within(offered).getAllByRole('listitem')).toHaveLength(1)
    expect(within(offered).getByRole('button', { name: "Accept Alex's Profile" })).toBeEnabled()
  })

  it('shouldReadTheOffersOfTheAccountsOwnHouseholdWhenTheSessionUsesAnother', async () => {
    serve([offer()], meFixture({ contextHouseholdId: CABIN_ID, contextHouseholdName: 'Cabin' }))
    renderAppAt(OFFERS)

    expect(await screen.findByRole('region', { name: 'Pending share requests' })).toBeVisible()
  })

  it('shouldListAnOfferThatArrivedWhileTheAdminWasAwayWhenTheyReturn', async () => {
    const held = serveOffers([])
    const { user } = renderAppAt(OFFERS)
    await screen.findByText('No pending share requests.')

    await leaveForHome(user, SHARE_OFFERS)
    held.offers = [offer()]
    await returnThroughTheProfileMenu(user, SHARE_OFFERS)

    expect(await screen.findByRole('button', { name: "Accept Alex's Profile" })).toBeEnabled()
  })

  it('shouldDropAnOfferTheServerNoLongerListsWhenTheAdminReturns', async () => {
    const held = serveOffers([offer()])
    const { user } = renderAppAt(OFFERS)
    await screen.findByRole('button', { name: "Accept Alex's Profile" })

    await leaveForHome(user, SHARE_OFFERS)
    held.offers = []
    await returnThroughTheProfileMenu(user, SHARE_OFFERS)

    expect(await screen.findByText('No pending share requests.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Accept/ })).not.toBeInTheDocument()
  })

  it('shouldShowTheOffersAsLoadingUntilTheServerAnswersWhenTheAdminReturns', async () => {
    serve()
    const { user } = renderAppAt(OFFERS)
    await screen.findByText('No pending share requests.')
    server.use(graphql.query('ShareOffers', () => delay('infinite')))

    await leaveForHomeAndReturn(user, SHARE_OFFERS)

    expect(
      await screen.findByRole('status', { name: 'Loading pending share requests' }),
    ).toBeInTheDocument()
    expect(screen.queryByText('No pending share requests.')).not.toBeInTheDocument()
  })

  it('shouldSayTheOffersCouldNotLoadWhenReadingThemFailsAsTheAdminReturns', async () => {
    serve([offer()])
    const { user } = renderAppAt(OFFERS)
    await screen.findByRole('button', { name: "Accept Alex's Profile" })
    server.use(graphql.query('ShareOffers', serverFailure))

    await leaveForHomeAndReturn(user, SHARE_OFFERS)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't load pending share requests.",
    )
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: /^Accept/ })).not.toBeInTheDocument()
  })

  it('shouldKeepTheOffersOnScreenWhenReadingThemAgainFails', async () => {
    serve()
    const fresh = heldAnswer(offersData([]))
    const listed = answerWith(offersData([offer()]))
    // The Profile menu's count of waiting offers reads them too, so the visit opens with two reads.
    const offers = answersInTurn(listed, listed, serverFailure, fresh.answer)
    server.use(graphql.query('ShareOffers', offers.resolver))
    renderAppAt(OFFERS)
    await screen.findByRole('button', { name: "Accept Alex's Profile" })

    await comeBackOnlineUntil(offers, 4)
    expect(screen.getByRole('button', { name: "Accept Alex's Profile" })).toBeEnabled()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    fresh.release()

    expect(await screen.findByText('No pending share requests.')).toBeInTheDocument()
  })

  it('shouldRetryWhenTheOffersFailToLoad', async () => {
    const held = serveOffers([offer()])
    held.failing = true
    const { user } = renderAppAt(OFFERS)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't load pending share requests.",
    )
    const retry = screen.getByRole('button', { name: 'Retry' })

    held.failing = false
    await user.click(retry)

    expect(await screen.findByRole('button', { name: "Accept Alex's Profile" })).toBeEnabled()
  })

  it('shouldShowTheServersWordsWhenTheServerRefusesToListTheOffers', async () => {
    serve()
    server.use(
      graphql.query('ShareOffers', () =>
        refusedWith('You may not see the offers to Smith Family.'),
      ),
    )
    renderAppAt(OFFERS)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /^You may not see the offers to Smith Family\.$/,
    )
  })

  it('shouldAcceptAtOnceWhenTheAdminPressesAccept', async () => {
    serve([offer()])
    const held = heldAnswer({ acceptProfileShare: acceptedPayload() })
    server.use(graphql.mutation('AcceptProfileShare', held.answer))
    const { user } = renderAppAt(OFFERS)

    await user.click(await screen.findByRole('button', { name: "Accept Alex's Profile" }))

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: "Accept Alex's Profile" })).toBeDisabled()
    held.release()
    await noticed("Alex's Profile is now shared with Smith Family.")
  })

  it('shouldAcceptTheOfferSaySoAndMoveFocusToTheHeadingWhenTheAdminAccepts', async () => {
    const held = serveOffers([offer()])
    server.use(
      graphql.mutation('AcceptProfileShare', ({ variables }) => {
        expect(variables).toEqual({ input: { shareId: OFFER_ID } })
        held.offers = []
        return HttpResponse.json({ data: { acceptProfileShare: acceptedPayload() } })
      }),
    )
    const { user } = renderAppAt(OFFERS)

    await user.click(await screen.findByRole('button', { name: "Accept Alex's Profile" }))

    await noticed("Alex's Profile is now shared with Smith Family.")
    expect(await screen.findByText('No pending share requests.')).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 1, name: 'Pending share requests' })).toHaveFocus()
  })

  it('shouldSayTheOfferWasAcceptedWhenReadingTheOffersAgainFails', async () => {
    const held = serveOffers([offer()])
    server.use(
      graphql.mutation('AcceptProfileShare', () => {
        held.failing = true
        return HttpResponse.json({ data: { acceptProfileShare: acceptedPayload() } })
      }),
    )
    const { user } = renderAppAt(OFFERS)

    await user.click(await screen.findByRole('button', { name: "Accept Alex's Profile" }))

    await noticed("Alex's Profile is now shared with Smith Family.")
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load pending share requests.")
    expect(screen.getByRole('heading', { level: 1, name: 'Pending share requests' })).toHaveFocus()
  })

  it('shouldShowTheServersWordsAndReturnFocusToAcceptWhenAcceptingIsRefused', async () => {
    serve([offer()])
    refuseToAccept()
    const { user } = renderAppAt(OFFERS)
    const accept = await screen.findByRole('button', { name: "Accept Alex's Profile" })

    await user.click(accept)

    expect(await screen.findByRole('alert')).toHaveTextContent(NAME_IN_USE.message)
    await waitFor(() => expect(accept).toHaveFocus())
    expect(accept).toBeEnabled()
  })

  it('shouldLeaveFocusWhereThePersonMovedItWhenAcceptingIsRefused', async () => {
    serve([offer()])
    const held = heldAnswer({ acceptProfileShare: refusedAcceptance(NAME_IN_USE) })
    server.use(graphql.mutation('AcceptProfileShare', held.answer))
    const { user } = renderAppAt(OFFERS)
    const accept = await screen.findByRole('button', { name: "Accept Alex's Profile" })
    await user.click(accept)
    const elsewhere = screen.getByRole('link', { name: 'Share codes' })
    act(() => elsewhere.focus())

    held.release()

    expect(await screen.findByRole('alert')).toHaveTextContent(NAME_IN_USE.message)
    await waitFor(() => expect(accept).toBeEnabled())
    expect(elsewhere).toHaveFocus()
  })

  it('shouldConfirmADeclineWithTheProfilesCurrentNameWhenTheOffersReadAfterARefusalHaveChanged', async () => {
    const held = serveOffers([offer()])
    server.use(
      graphql.mutation('RejectProfileShare', () => {
        held.offers = [offer({ profile: offeredProfile({ name: 'Robin' }) })]
        return serverBusy()
      }),
    )
    const { user } = renderAppAt(OFFERS)

    await user.click(await screen.findByRole('button', { name: "Decline Alex's Profile" }))
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Decline' }))

    expect(await screen.findByRole('dialog', { name: "Decline Robin's Profile?" })).toBeVisible()
  })

  it('shouldSayTheProfilesCurrentNameWhenAcceptingSucceedsAfterARefusal', async () => {
    const held = serveOffers([offer()])
    const answers = [
      {
        offers: [offer({ profile: offeredProfile({ name: 'Robin' }) })],
        payload: refusedAcceptance(NAME_IN_USE),
      },
      { offers: [], payload: acceptedPayload() },
    ]
    let readsWhenRefused = Infinity
    server.use(
      graphql.mutation('AcceptProfileShare', () => {
        const answer = answers.shift()!
        held.offers = answer.offers
        readsWhenRefused = held.reads
        return HttpResponse.json({ data: { acceptProfileShare: answer.payload } })
      }),
    )
    const { user } = renderAppAt(OFFERS)

    await user.click(await screen.findByRole('button', { name: "Accept Alex's Profile" }))
    await screen.findByRole('alert')
    // The page takes a second Accept only once the offers have been read again.
    const again = await screen.findByRole('button', { name: "Accept Robin's Profile" })
    await waitFor(() => expect(again).toBeEnabled())
    expect(held.reads).toBeGreaterThan(readsWhenRefused)
    await user.click(again)

    await noticed("Robin's Profile is now shared with Smith Family.")
  })

  it('shouldShowTheServersWordsAndReadTheOffersAgainWhenTheOfferTheAdminAcceptsIsGone', async () => {
    const held = serveOffers([offer()])
    server.use(
      graphql.mutation('AcceptProfileShare', () => {
        held.offers = []
        return HttpResponse.json({
          data: {
            acceptProfileShare: refusedAcceptance({
              __typename: 'ShareNotPendingError',
              message: 'That offer is not pending.',
            }),
          },
        })
      }),
    )
    const { user } = renderAppAt(OFFERS)

    await user.click(await screen.findByRole('button', { name: "Accept Alex's Profile" }))

    expect(await screen.findByText('No pending share requests.')).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('That offer is not pending.')
    await waitFor(() =>
      expect(
        screen.getByRole('heading', { level: 1, name: 'Pending share requests' }),
      ).toHaveFocus(),
    )
  })

  it('shouldCloseTheDeclineConfirmationAndKeepTheServersWordsWhenARefusedOfferIsNoLongerListed', async () => {
    const held = serveOffers([offer()])
    server.use(
      graphql.mutation('RejectProfileShare', () => {
        held.offers = []
        return HttpResponse.json({ data: { rejectProfileShare: notPendingPayload() } })
      }),
    )
    const { user } = renderAppAt(OFFERS)

    await user.click(await screen.findByRole('button', { name: "Decline Alex's Profile" }))
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Decline' }))

    expect(await screen.findByText('No pending share requests.')).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('That offer is not pending.')
    await waitFor(() =>
      expect(
        screen.getByRole('heading', { level: 1, name: 'Pending share requests' }),
      ).toHaveFocus(),
    )
  })

  it('shouldSayTheNextAcceptCouldNotBeSentWhenARefusedDeclinesOfferIsGone', async () => {
    const held = serveOffers([offer(), offerOfMara()])
    server.use(
      graphql.mutation('RejectProfileShare', () => {
        held.offers = [offerOfMara()]
        return HttpResponse.json({ data: { rejectProfileShare: notPendingPayload() } })
      }),
      graphql.mutation('AcceptProfileShare', () => HttpResponse.error()),
    )
    const { user } = renderAppAt(OFFERS)
    await user.click(await screen.findByRole('button', { name: "Decline Alex's Profile" }))
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Decline' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    const accept = screen.getByRole('button', { name: "Accept Mara's Profile" })
    await waitFor(() => expect(accept).toBeEnabled())

    await user.click(accept)

    expect(await screen.findByText("Couldn't update sharing.")).toBeVisible()
    await waitFor(() => expect(accept).toBeEnabled())
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't update sharing.")
    expect(screen.queryByText('That request is no longer pending.')).not.toBeInTheDocument()
  })

  it('shouldOfferAnAcceptedProfileInTheProfileMenuWithoutAReload', async () => {
    const held = serveOffers([offer()])
    const own = profileFixture({ id: 'own', name: 'Sam', selected: true })
    const watching = { me: meFixture({ scope: 'profile', profiles: [own] }) }
    server.use(
      graphql.query('Me', () => HttpResponse.json({ data: watching })),
      graphql.mutation('AcceptProfileShare', () => {
        held.offers = []
        const alex = profileFixture({ id: 'alex', name: 'Alex', personal: false })
        watching.me = meFixture({ scope: 'profile', profiles: [own, alex] })
        return HttpResponse.json({ data: { acceptProfileShare: acceptedPayload() } })
      }),
    )
    const { user } = renderAppAt(OFFERS)
    await user.click(await screen.findByRole('button', { name: "Accept Alex's Profile" }))
    await screen.findByText(DECISIONS.Accept.notice)

    await user.click(screen.getByRole('button', { name: /^Profile menu/ }))

    const menu = within(await screen.findByTestId('profile-menu'))
    expect(await menu.findByRole('button', { name: 'Alex' })).toBeVisible()
  })

  // The server counts the time when it stores the answer, a moment after the admin confirmed.
  it('shouldNotSayTheOfferWasDeclinedWhenItsTimeRanOutFirst', async () => {
    const held = serveOffers([offer()])
    server.use(
      graphql.mutation('RejectProfileShare', () => {
        held.offers = []
        const share = { __typename: 'ProfileShare', id: OFFER_ID, status: 'EXPIRED' }
        return HttpResponse.json({ data: { rejectProfileShare: { ...declinedPayload(), share } } })
      }),
    )
    const { user } = renderAppAt(OFFERS)

    await user.click(await screen.findByRole('button', { name: "Decline Alex's Profile" }))
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Decline' }))

    expect(await screen.findByText('That request is no longer pending.')).toBeVisible()
    expect(screen.queryByText(DECISIONS.Decline.notice)).not.toBeInTheDocument()
  })

  it('shouldKeepADecidedOfferAwayWhenAReadFromBeforeTheDecisionAnswersAfterIt', async () => {
    const held = serveOffers([offer()])
    server.use(
      graphql.mutation('AcceptProfileShare', () => {
        held.offers = []
        return HttpResponse.json({ data: { acceptProfileShare: acceptedPayload() } })
      }),
    )
    const { user } = renderAppAt(OFFERS)
    await screen.findByRole('button', { name: "Accept Alex's Profile" })
    const readBefore = { asked: false, answer: deferred() }
    onTestFinished(readBefore.answer.resolve)
    server.use(
      graphql.query(
        'ShareOffers',
        async () => {
          readBefore.asked = true
          await readBefore.answer.promise
          return HttpResponse.json({ data: offersData([offer()]) })
        },
        { once: true },
      ),
    )
    comeBackOnline()
    await waitFor(() => expect(readBefore.asked).toBe(true))

    await user.click(screen.getByRole('button', { name: "Accept Alex's Profile" }))
    await screen.findByText(DECISIONS.Accept.notice)
    const reads = held.reads
    readBefore.answer.resolve()

    await waitFor(() => expect(held.reads).toBeGreaterThan(reads))
    await waitFor(() => {
      expect(screen.getByText('No pending share requests.')).toBeVisible()
      expect(
        screen.queryByRole('button', { name: "Accept Alex's Profile" }),
      ).not.toBeInTheDocument()
    })
  })

  // The page reads the newest requests, so newer ones can push the open one past its end.
  it('shouldKeepTheConfirmationWhenTheListHasMoreThanItShows', async () => {
    serveOffers([offer()])
    const { user } = renderAppAt(OFFERS)
    await user.click(await screen.findByRole('button', { name: "Decline Alex's Profile" }))
    server.use(graphql.query('ShareOffers', answerWith(firstOfMany([offerOfMara()]))))

    comeBackOnline()

    await screen.findByRole('button', { name: "Accept Mara's Profile", hidden: true })
    expect(screen.getByRole('dialog', { name: "Decline Alex's Profile?" })).toBeVisible()
    expect(screen.queryByText('That request is no longer pending.')).not.toBeInTheDocument()
  })

  it('shouldCloseTheConfirmationAndSaySoWhenTheOfferRunsOutInAListThatHasMoreThanItShows', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true })
    onTestFinished(() => void vi.useRealTimers())
    const alexs = offer({ expiresAt: new Date(Date.now() + HOUR).toISOString() })
    serve()
    server.use(graphql.query('ShareOffers', answerWith(firstOfMany([offerOfMara(), alexs]))))
    const { user } = renderAppAt(OFFERS)
    await user.click(await screen.findByRole('button', { name: "Decline Alex's Profile" }))

    await act(() => vi.advanceTimersByTimeAsync(HOUR))

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await noticed('That request is no longer pending.')
    expect(screen.getByRole('button', { name: "Accept Mara's Profile" })).toBeEnabled()
  })

  it('shouldMoveFocusToTheHeadingWhenTheAdminClosesTheConfirmationOfAnOfferThatIsNoLongerShown', async () => {
    serveOffers([offer()])
    const { user } = renderAppAt(OFFERS)
    await user.click(await screen.findByRole('button', { name: "Decline Alex's Profile" }))
    server.use(graphql.query('ShareOffers', answerWith(firstOfMany([offerOfMara()]))))
    comeBackOnline()
    await screen.findByRole('button', { name: "Accept Mara's Profile", hidden: true })

    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await waitFor(() =>
      expect(
        screen.getByRole('heading', { level: 1, name: 'Pending share requests' }),
      ).toHaveFocus(),
    )
  })

  it('shouldNotAskAgainAboutARefusedOfferOnceTheListHasMoreThanItShows', async () => {
    const held = serveOffers([offer()])
    server.use(
      graphql.mutation('RejectProfileShare', () => {
        held.offers = []
        return HttpResponse.json({ data: { rejectProfileShare: notPendingPayload() } })
      }),
    )
    const { user } = renderAppAt(OFFERS)
    await user.click(await screen.findByRole('button', { name: "Decline Alex's Profile" }))
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Decline' }))
    await screen.findByText('No pending share requests.')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    server.use(graphql.query('ShareOffers', answerWith(firstOfMany([offerOfMara()]))))

    comeBackOnline()

    expect(await screen.findByRole('button', { name: "Accept Mara's Profile" })).toBeVisible()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('shouldSettleALostAcceptWhenTheOfferRunsOutInAListThatHasMoreThanItShows', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true })
    onTestFinished(() => void vi.useRealTimers())
    const alexs = offer({ expiresAt: new Date(Date.now() + HOUR).toISOString() })
    serve()
    const reads = { offers: [offerOfMara(), alexs] }
    server.use(
      graphql.query('ShareOffers', () => HttpResponse.json({ data: firstOfMany(reads.offers) })),
      graphql.mutation('AcceptProfileShare', () => {
        reads.offers = [offerOfMara()]
        return networkFailure()
      }),
    )
    const { user } = renderAppAt(OFFERS)
    await user.click(await screen.findByRole('button', { name: "Accept Alex's Profile" }))
    expect(await screen.findByText("Couldn't update sharing.")).toBeVisible()

    await act(() => vi.advanceTimersByTimeAsync(HOUR))

    await noticed('That request is no longer pending.')
    expect(screen.queryByText("Couldn't update sharing.")).not.toBeInTheDocument()
  })

  it('shouldTakeTheServersWordsAwayWhenTheAdminClosesTheConfirmation', async () => {
    serve([offer()])
    refuseToDecline()
    const { user } = renderAppAt(OFFERS)
    await user.click(await screen.findByRole('button', { name: "Decline Alex's Profile" }))
    const dialog = screen.getByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: 'Decline' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(SERVER_BUSY)
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeEnabled(),
    )

    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shouldShowTheServersWordsAgainWhenRetryBringsTheOffersBackAfterARefusedAccept', async () => {
    const held = serveOffers([offer()])
    server.use(
      graphql.mutation('AcceptProfileShare', () => {
        held.failing = true
        return HttpResponse.json({ data: { acceptProfileShare: refusedAcceptance(NAME_IN_USE) } })
      }),
    )
    const { user } = renderAppAt(OFFERS)

    await user.click(await screen.findByRole('button', { name: "Accept Alex's Profile" }))
    expect(await screen.findByText("Couldn't load pending share requests.")).toBeVisible()

    held.failing = false
    await user.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByRole('button', { name: "Accept Alex's Profile" })).toBeEnabled()
    expect(screen.getByRole('alert')).toHaveTextContent(NAME_IN_USE.message)
  })

  it('shouldShowTheServersWordsWhenTheServerRejectsTheDecision', async () => {
    serve([offer()])
    server.use(
      graphql.mutation('AcceptProfileShare', () =>
        refusedWith('Only an admin of Smith Family may accept this offer.'),
      ),
    )
    const { user } = renderAppAt(OFFERS)

    await user.click(await screen.findByRole('button', { name: "Accept Alex's Profile" }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /^Only an admin of Smith Family may accept this offer\.$/,
    )
  })

  it('shouldSayTheDecisionCouldNotBeSentWhenTheServerCannotBeReached', async () => {
    serve([offer()])
    server.use(graphql.mutation('AcceptProfileShare', () => HttpResponse.error()))
    const { user } = renderAppAt(OFFERS)

    await user.click(await screen.findByRole('button', { name: "Accept Alex's Profile" }))

    expect(await screen.findByRole('alert')).toHaveTextContent(/^Couldn't update sharing\.$/)
  })

  it.each(['Accept', 'Decline'] as const)(
    'shouldSayTheRequestIsNoLongerPendingWhenTheServerTookThe(%s)ButItsAnswerIsLost',
    async (decision) => {
      const held = serveOffers([offer()])
      server.use(
        graphql.mutation(DECISIONS[decision].mutation, () => {
          held.offers = []
          return networkFailure()
        }),
      )
      const { user } = renderAppAt(OFFERS)

      await user.click(await screen.findByRole('button', { name: `${decision} Alex's Profile` }))
      await confirmIfAsked(user)

      expect(await screen.findByText('That request is no longer pending.')).toBeVisible()
      expect(screen.getByText('No pending share requests.')).toBeVisible()
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      await waitFor(() =>
        expect(
          screen.getByRole('heading', { level: 1, name: 'Pending share requests' }),
        ).toHaveFocus(),
      )
    },
  )

  it.each(['Accept', 'Decline'] as const)(
    'shouldKeepTheRequestAndSayTheDecisionFailedWhenAnOutageTakesTheAnswerTo(%s)',
    async (decision) => {
      const held = serveOffers([offer()])
      let readsBefore = Infinity
      server.use(
        graphql.mutation(DECISIONS[decision].mutation, () => {
          held.failing = true
          readsBefore = held.reads
          return networkFailure()
        }),
      )
      const { user } = renderAppAt(OFFERS)
      await user.click(await screen.findByRole('button', { name: `${decision} Alex's Profile` }))
      await confirmIfAsked(user)

      expect(await screen.findByRole('alert')).toHaveTextContent(/^Couldn't update sharing\.$/)
      await waitFor(() => expect(held.reads).toBeGreaterThan(readsBefore))
      await waitFor(() =>
        expect(screen.getByRole('button', { name: "Accept Alex's Profile" })).toBeEnabled(),
      )
      expect(screen.getByRole('alert')).toHaveTextContent(/^Couldn't update sharing\.$/)
    },
  )

  it('shouldNotSayTheOfferWasAcceptedWhenTheAnswerSaysNothingOfTheAcceptance', async () => {
    serve([offer()])
    server.use(
      graphql.mutation('AcceptProfileShare', () =>
        HttpResponse.json({ data: { acceptProfileShare: null } }),
      ),
    )
    const { user } = renderAppAt(OFFERS)

    await user.click(await screen.findByRole('button', { name: "Accept Alex's Profile" }))

    expect(await screen.findByRole('alert')).toHaveTextContent(/^Couldn't update sharing\.$/)
    expect(
      screen.queryByText("Alex's Profile is now shared with Smith Family."),
    ).not.toBeInTheDocument()
  })

  it('shouldNotSayTheOfferWasDeclinedWhenTheAnswerSaysNothingOfTheDecline', async () => {
    serve([offer()])
    server.use(
      graphql.mutation('RejectProfileShare', () =>
        HttpResponse.json({ data: { rejectProfileShare: null } }),
      ),
    )
    const { user } = renderAppAt(OFFERS)

    await user.click(await screen.findByRole('button', { name: "Decline Alex's Profile" }))
    const dialog = screen.getByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: 'Decline' }))

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      /^Couldn't update sharing\.$/,
    )
    expect(
      screen.queryByText("You declined the request to share Alex's Profile."),
    ).not.toBeInTheDocument()
  })

  it('shouldSayWhatDecliningLosesBeforeItDeclinesWhenTheAdminDeclinesAnOffer', async () => {
    serve([offer()])
    let declined = false
    server.use(
      graphql.mutation('RejectProfileShare', () => {
        declined = true
        return HttpResponse.json({ data: { rejectProfileShare: declinedPayload() } })
      }),
    )
    const { user } = renderAppAt(OFFERS)

    await user.click(await screen.findByRole('button', { name: "Decline Alex's Profile" }))

    const dialog = screen.getByRole('dialog', { name: "Decline Alex's Profile?" })
    expect(dialog).toHaveTextContent(
      /^Decline Alex's Profile\?Whoever asked needs a new share code from Smith Family to ask again\./,
    )
    expect(declined).toBe(false)

    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(declined).toBe(false)
  })

  it.each<WayOut>(['Cancel', 'Escape'])(
    'shouldReturnFocusToDeclineWhenTheAdminLeavesItsConfirmation(%s)',
    async (way) => {
      serve([offer()])
      const { user } = renderAppAt(OFFERS)
      const decline = await screen.findByRole('button', { name: "Decline Alex's Profile" })
      const heading = focusesOf(
        screen.getByRole('heading', { level: 1, name: 'Pending share requests' }),
      )

      await user.click(decline)
      await leaveTheConfirmation(user, way)

      await waitFor(() => expect(decline).toHaveFocus())
      expect(heading.count).toBe(0)
    },
  )

  it('shouldDeclineTheOfferAndSaySoWhenTheAdminConfirms', async () => {
    const held = serveOffers([offer()])
    server.use(
      graphql.mutation('RejectProfileShare', ({ variables }) => {
        expect(variables).toEqual({ input: { shareId: OFFER_ID } })
        held.offers = []
        return HttpResponse.json({ data: { rejectProfileShare: declinedPayload() } })
      }),
    )
    const { user } = renderAppAt(OFFERS)

    await user.click(await screen.findByRole('button', { name: "Decline Alex's Profile" }))
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Decline' }))

    await noticed("You declined the request to share Alex's Profile.")
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(await screen.findByText('No pending share requests.')).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 1, name: 'Pending share requests' })).toHaveFocus()
    expect(screen.queryByRole('button', { name: /reject/i })).not.toBeInTheDocument()
  })
  it('shouldKeepTheConfirmationOpenWithTheServersWordsAndReadTheOffersAgainWhenDecliningIsRefused', async () => {
    const held = serveOffers([offer()])
    let readsWhenRefused = Infinity
    server.use(
      graphql.mutation('RejectProfileShare', () => {
        readsWhenRefused = held.reads
        return serverBusy()
      }),
    )
    const { user } = renderAppAt(OFFERS)

    await user.click(await screen.findByRole('button', { name: "Decline Alex's Profile" }))
    const dialog = screen.getByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: 'Decline' }))

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(SERVER_BUSY)
    await waitFor(() => expect(held.reads).toBeGreaterThan(readsWhenRefused))
    expect(within(dialog).getByRole('button', { name: 'Decline' })).toBeEnabled()
  })
  it('shouldCloseTheDeclineConfirmationAndSaySoWhenTheOffersAreStillBeingReadAgain', async () => {
    const held = { offers: [offer()] }
    const socket = serve()
    const reads = readsThatCanBeHeld(() => offersData(held.offers))
    server.use(
      graphql.query('ShareOffers', reads.resolver),
      graphql.mutation('RejectProfileShare', () => {
        held.offers = []
        return HttpResponse.json({ data: { rejectProfileShare: declinedPayload() } })
      }),
    )
    const { user } = renderAppAt(OFFERS)
    await user.click(await screen.findByRole('button', { name: "Decline Alex's Profile" }))
    await followingShareChanges(socket)
    const reread = reads.holdNext()

    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Decline' }))
    await reread.arrived

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await noticed("You declined the request to share Alex's Profile.")
    expect(screen.queryByRole('button', { name: "Decline Alex's Profile" })).not.toBeInTheDocument()
    reread.release()
  })

  it.each<[DecisionLabel, DecisionLabel]>([
    ['Accept', 'Decline'],
    ['Decline', 'Accept'],
  ])(
    'shouldHoldBackAnotherDecisionWhenTheOffersAreStillBeingReadAgain(%s, then %s)',
    async (first, then) => {
      const decision = DECISIONS[first]
      const mara = offer({
        id: '77777777-7777-7777-7777-777777777778',
        profile: offeredProfile({ id: '22222222-2222-2222-2222-222222222223', name: 'Mara' }),
      })
      const held = { offers: [offer(), mara] }
      const socket = serve()
      const reads = readsThatCanBeHeld(() => offersData(held.offers))
      server.use(
        graphql.query('ShareOffers', reads.resolver),
        graphql.mutation(decision.mutation, () => {
          held.offers = [mara]
          return HttpResponse.json({ data: decision.answer() })
        }),
      )
      const { user } = renderAppAt(OFFERS)
      await screen.findByRole('button', { name: `${first} Alex's Profile` })
      await followingShareChanges(socket)
      const reread = reads.holdNext()
      await user.click(screen.getByRole('button', { name: `${first} Alex's Profile` }))
      await confirmIfAsked(user)
      await reread.arrived
      await noticed(decision.notice)

      const second = await deciderOf(user, then)
      expect(second).toBeDisabled()
      reread.release()
      await waitFor(() => expect(second).toBeEnabled())
      expect(screen.queryByText('Alex')).not.toBeInTheDocument()
    },
  )

  it('shouldNotSayTheOfferWasDeclinedWhenDecliningIsRefused', async () => {
    serve([offer()])
    refuseToDecline()
    const { user } = renderAppAt(OFFERS)

    await user.click(await screen.findByRole('button', { name: "Decline Alex's Profile" }))
    const dialog = screen.getByRole('dialog')

    await user.click(within(dialog).getByRole('button', { name: 'Decline' }))

    await within(dialog).findByRole('alert')
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: 'Decline' })).toBeEnabled(),
    )
    // The confirmation has a status of its own; the page's notice is the one outside it.
    const notice = screen.getAllByRole('status').find((status) => !dialog.contains(status))
    expect(notice).toBeEmptyDOMElement()
  })

  it('shouldSayTheOfferWasDeclinedWhenReadingTheOffersAgainFails', async () => {
    const held = serveOffers([offer()])
    server.use(
      graphql.mutation('RejectProfileShare', () => {
        held.failing = true
        return HttpResponse.json({ data: { rejectProfileShare: declinedPayload() } })
      }),
    )
    const { user } = renderAppAt(OFFERS)

    await user.click(await screen.findByRole('button', { name: "Decline Alex's Profile" }))
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Decline' }))

    await noticed("You declined the request to share Alex's Profile.")
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load pending share requests.")
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: /^Decline/ })).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 1, name: 'Pending share requests' })).toHaveFocus()
  })

  it('shouldTakeTheServersWordsAwayWhenTheNextDeclineIsTaken', async () => {
    const held = serveOffers([offer()])
    refuseToDecline()
    const { user } = renderAppAt(OFFERS)
    await user.click(await screen.findByRole('button', { name: "Decline Alex's Profile" }))
    const dialog = screen.getByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: 'Decline' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(SERVER_BUSY)
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: 'Decline' })).toBeEnabled(),
    )

    server.use(
      graphql.mutation('RejectProfileShare', () => {
        held.offers = []
        return HttpResponse.json({ data: { rejectProfileShare: declinedPayload() } })
      }),
    )
    await user.click(within(dialog).getByRole('button', { name: 'Decline' }))

    await noticed("You declined the request to share Alex's Profile.")
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shouldTakeTheRefusalOfAnAcceptAwayWhenTheAdminAsksToDecline', async () => {
    serve([offer()])
    refuseToAccept()
    const { user } = renderAppAt(OFFERS)
    await user.click(await screen.findByRole('button', { name: "Accept Alex's Profile" }))
    expect(await screen.findByRole('alert')).toHaveTextContent(NAME_IN_USE.message)

    await user.click(screen.getByRole('button', { name: "Decline Alex's Profile" }))

    expect(screen.getByRole('dialog', { name: "Decline Alex's Profile?" })).toBeVisible()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shouldShowWhoOfferedEachProfileAndWhatItIsWhenOffersAreWaiting', async () => {
    serve([offer({ profile: offeredProfile({ personalProfile: true, restricted: true }) })])
    renderAppAt(OFFERS)

    const row = await screen.findByRole('listitem')
    expect(within(row).getByText('Alex')).toBeVisible()
    expect(within(row).getByText('Requested by Sam')).toBeVisible()
    expect(within(row).getByText('Personal Profile')).toBeVisible()
    expect(within(row).getByText('Restricted')).toBeVisible()
  })

  it('shouldSayOnlyWhatIsTrueOfAnOfferWhenTheServerNamesNoOfferer', async () => {
    serve([offer({ offeredByDisplayName: null })])
    renderAppAt(OFFERS)

    const row = await screen.findByRole('listitem')
    expect(within(row).getByText('Alex')).toBeVisible()
    expect(within(row).queryByText(/^Requested by/)).not.toBeInTheDocument()
    expect(within(row).queryByText('Personal Profile')).not.toBeInTheDocument()
    expect(within(row).queryByText('Restricted')).not.toBeInTheDocument()
  })

  it('shouldLeaveAnOfferOutWhenItCarriesNoProfile', async () => {
    serve([
      offer({ id: '88888888-8888-8888-8888-888888888888', profile: null }),
      offer({ profile: offeredProfile({ name: 'Sam' }) }),
    ])
    renderAppAt(OFFERS)

    const offered = await screen.findByRole('region', {
      name: 'Pending share requests',
    })
    expect(within(offered).getAllByRole('listitem')).toHaveLength(1)
    expect(within(offered).getByRole('button', { name: "Accept Sam's Profile" })).toBeEnabled()
  })

  it('shouldTakeOutAnOfferWhenItsTimeRunsOutWithThePageOpen', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true })
    onTestFinished(() => void vi.useRealTimers())
    serve([
      offer({ expiresAt: new Date(Date.now() + HOUR).toISOString() }),
      offer({
        id: 'mara',
        profileId: 'mara',
        expiresAt: new Date(Date.now() + 2 * HOUR).toISOString(),
        profile: offeredProfile({ id: 'mara', name: 'Mara' }),
      }),
    ])
    renderAppAt(OFFERS)
    await screen.findByRole('button', { name: "Accept Alex's Profile" })

    await act(() => vi.advanceTimersByTimeAsync(HOUR))

    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: "Accept Alex's Profile" }),
      ).not.toBeInTheDocument(),
    )
    expect(screen.getByRole('button', { name: "Accept Mara's Profile" })).toBeEnabled()

    await act(() => vi.advanceTimersByTimeAsync(HOUR))

    expect(await screen.findByText('No pending share requests.')).toBeVisible()
  })

  it('shouldSayHowLongAnOfferHasLeftWhenItIsListed', async () => {
    const inSixDays = new Date(Date.now() + 6 * 24 * 60 * 60 * 1000 + 60 * 60 * 1000)
    serve([offer({ expiresAt: inSixDays.toISOString() })])
    renderAppAt(OFFERS)

    expect(await screen.findByText('Expires in 6 days')).toBeInTheDocument()
  })

  it('shouldSayTheShareInvitationsCouldNotLoadAndReadThemAgainOnRetry', async () => {
    const held = serveOffers([])
    held.failing = true
    const { user } = renderAppAt(OFFERS)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't load pending share requests.",
    )
    const retry = screen.getByRole('button', { name: 'Retry' })

    held.failing = false
    await user.click(retry)

    expect(await screen.findByText('No pending share requests.')).toBeInTheDocument()
  })
})

describe('Share offers as they change elsewhere', () => {
  const robin = liveShare({
    id: '99999999-9999-9999-9999-999999999999',
    profileId: 'robin',
    profile: offeredProfile({ id: 'robin', name: 'Robin' }),
    expiresAt: IN_A_WEEK,
  })

  async function openWithAnOfferOfAlex() {
    const socket = serve([offer({ expiresAt: IN_A_WEEK })])
    const rendered = renderAppAt(OFFERS)
    await screen.findByRole('button', { name: "Accept Alex's Profile" })
    await followingShareChanges(socket)
    return { socket, ...rendered }
  }

  // The colour of the mark, its initials, beside a Profile's name in its row.
  function markColour(name: string, initials: string) {
    const row = screen
      .getAllByRole('listitem')
      .find((item) => within(item).queryByText(name, { exact: true }))
    expect(row).toBeDefined()
    return within(row!).getByText(initials).style.background
  }

  function offeredNames() {
    return screen
      .getAllByRole('button', { name: /^Accept / })
      .map((accept) => accept.getAttribute('aria-label'))
  }

  it('shouldListAnOfferFirstWhenItArrivesWhileThePageIsOpen', async () => {
    const { socket } = await openWithAnOfferOfAlex()

    socket.publish('ProfileShareChanged', shareChanged(robin.id, robin))

    await waitFor(() =>
      expect(offeredNames()).toEqual(["Accept Robin's Profile", "Accept Alex's Profile"]),
    )
  })

  it('shouldKeepEachProfilesColourWhenAnOfferArrivesAboveIt', async () => {
    const { socket } = await openWithAnOfferOfAlex()
    const before = markColour('Alex', 'AL')

    socket.publish('ProfileShareChanged', shareChanged(robin.id, robin))

    await waitFor(() =>
      expect(offeredNames()).toEqual(["Accept Robin's Profile", "Accept Alex's Profile"]),
    )
    expect(markColour('Alex', 'AL')).toBe(before)
  })

  it('shouldTakeOutAnOfferWhenItIsAcceptedElsewhere', async () => {
    const { socket } = await openWithAnOfferOfAlex()

    socket.publish('ProfileShareChanged', shareChanged(OFFER_ID, liveShare({ status: 'ACTIVE' })))

    expect(await screen.findByText('No pending share requests.')).toBeVisible()
  })

  it('shouldTakeOutAnOfferWhenItsOffererWithdrawsIt', async () => {
    const { socket } = await openWithAnOfferOfAlex()

    socket.publish(
      'ProfileShareChanged',
      shareChanged(OFFER_ID, liveShare({ status: 'CANCELED', ...HIDDEN_ONCE_OVER })),
    )

    expect(await screen.findByText('No pending share requests.')).toBeVisible()
  })

  it('shouldLeaveOutAnOfferToAnotherHouseholdWhenItsChangeArrives', async () => {
    const { socket } = await openWithAnOfferOfAlex()

    socket.publish(
      'ProfileShareChanged',
      shareChanged('elsewhere', liveShare({ id: 'elsewhere', householdId: 'cabin' })),
    )
    socket.publish('ProfileShareChanged', shareChanged(robin.id, robin))

    await waitFor(() =>
      expect(offeredNames()).toEqual(["Accept Robin's Profile", "Accept Alex's Profile"]),
    )
  })

  it('shouldKeepFocusWhereThePersonIsWhenAnOfferArrives', async () => {
    const { socket } = await openWithAnOfferOfAlex()
    const decline = screen.getByRole('button', { name: "Decline Alex's Profile" })
    act(() => decline.focus())

    socket.publish('ProfileShareChanged', shareChanged(robin.id, robin))

    await screen.findByRole('button', { name: "Accept Robin's Profile" })
    expect(decline).toHaveFocus()
  })

  // The connection can fail before the server commits, and then the reads after it come too early.
  it.each([
    { change: 'starts', status: 'ACTIVE', shown: { before: 0, after: 1 } },
    { change: 'ends', status: 'ENDED', shown: { before: 1, after: 0 } },
  ] as const)('shouldBringTheProfileMenuUpToDateWhenAShare$change', async ({ status, shown }) => {
    const sam = profileFixture({ id: 'sam', name: 'Sam', selected: true })
    const alex = profileFixture({ name: 'Alex', personal: false })
    const watching = (alexs: number) =>
      meFixture({ scope: 'profile', profiles: [sam, ...(alexs ? [alex] : [])] })
    const pending = status === 'ACTIVE' ? [offer({ expiresAt: IN_A_WEEK })] : []
    const socket = serve(pending, watching(shown.before))
    const { user } = renderAppAt(OFFERS)
    await user.click(await screen.findByRole('button', { name: /^Profile menu \(Sam\)/ }))
    const menu = within(screen.getByTestId('profile-menu'))
    await followingShareChanges(socket)
    expect(menu.queryAllByRole('button', { name: 'Alex' })).toHaveLength(shown.before)
    server.use(graphql.query('Me', answerWith({ me: watching(shown.after) })))

    const over = status === 'ENDED' ? HIDDEN_ONCE_OVER : {}
    socket.publish('ProfileShareChanged', shareChanged(OFFER_ID, liveShare({ status, ...over })))

    await waitFor(() =>
      expect(menu.queryAllByRole('button', { name: 'Alex' })).toHaveLength(shown.after),
    )
  })

  it('shouldCloseTheConfirmationAndSaySoWhenTheOfferIsAcceptedElsewhereMeanwhile', async () => {
    const { socket, user } = await openWithAnOfferOfAlex()
    await user.click(screen.getByRole('button', { name: "Decline Alex's Profile" }))

    socket.publish('ProfileShareChanged', shareChanged(OFFER_ID, liveShare({ status: 'ACTIVE' })))

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await noticed('That request is no longer pending.')
    expect(screen.getByRole('heading', { level: 1, name: 'Pending share requests' })).toHaveFocus()
  })

  it('shouldCloseTheDeclineConfirmationAndSaySoWhenTheOfferIsWithdrawnElsewhereMeanwhile', async () => {
    const { socket, user } = await openWithAnOfferOfAlex()
    await user.click(screen.getByRole('button', { name: "Decline Alex's Profile" }))

    socket.publish(
      'ProfileShareChanged',
      shareChanged(OFFER_ID, liveShare({ status: 'CANCELED', ...HIDDEN_ONCE_OVER })),
    )

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await noticed('That request is no longer pending.')
    expect(screen.getByRole('heading', { level: 1, name: 'Pending share requests' })).toHaveFocus()
  })

  it('shouldMoveFocusToTheHeadingWhenTheOfferThePersonIsOnLeaves', async () => {
    const { socket } = await openWithAnOfferOfAlex()
    act(() => screen.getByRole('button', { name: "Accept Alex's Profile" }).focus())

    socket.publish('ProfileShareChanged', shareChanged(OFFER_ID, liveShare({ status: 'ACTIVE' })))

    await screen.findByText('No pending share requests.')
    await waitFor(() =>
      expect(
        screen.getByRole('heading', { level: 1, name: 'Pending share requests' }),
      ).toHaveFocus(),
    )
  })

  it('shouldFollowAgainAndListWhatItMissedWhenTheServerEndsTheChangesWithAnOverflow', async () => {
    const { socket } = await openWithAnOfferOfAlex()
    const missed = offer({
      id: robin.id,
      profileId: 'robin',
      profile: offeredProfile({ id: 'robin', name: 'Robin' }),
      expiresAt: IN_A_WEEK,
    })
    const alex = offer({ expiresAt: IN_A_WEEK })
    const subscribes = () =>
      socket.state.subscribes.filter((name) => name === 'ProfileShareChanged').length
    const before = subscribes()
    server.use(
      // Only a read sent after the page has subscribed again lists what it missed.
      graphql.query('ShareOffers', () =>
        HttpResponse.json({ data: offersData(subscribes() > before ? [missed, alex] : [alex]) }),
      ),
    )

    socket.reject('ProfileShareChanged', {
      message: 'Too many changes',
      extensions: { code: 'SUBSCRIPTION_OVERFLOW' },
    })

    await waitFor(
      () => expect(offeredNames()).toEqual(["Accept Robin's Profile", "Accept Alex's Profile"]),
      {
        timeout: SOCKET_RECONNECT_DEADLINE_MS,
      },
    )
    socket.publish('ProfileShareChanged', shareChanged(OFFER_ID, liveShare({ status: 'ACTIVE' })))
    await waitFor(() => expect(offeredNames()).toEqual(["Accept Robin's Profile"]))
  })

  describe('while a read of the offers is on its way', () => {
    const mara = offer({
      id: 'mara',
      profileId: 'mara',
      expiresAt: IN_A_WEEK,
      profile: offeredProfile({ id: 'mara', name: 'Mara' }),
    })
    const leo = liveShare({
      id: 'leo',
      profileId: 'leo',
      profile: offeredProfile({ id: 'leo', name: 'Leo' }),
    })

    // The offers the server holds; each read answers with them as they stood when it arrived.
    async function openWithAReadOnItsWay() {
      const held = { offers: [offer({ expiresAt: IN_A_WEEK })] }
      const socket = serve()
      const reads = readsThatCanBeHeld(() => offersData(held.offers))
      server.use(graphql.query('ShareOffers', reads.resolver))
      const { user } = renderAppAt(OFFERS)
      await screen.findByRole('button', { name: "Accept Alex's Profile" })
      await followingShareChanges(socket)
      // Mara's offer shows that the held read has answered.
      held.offers = [mara, ...held.offers]
      const read = reads.holdNext()
      comeBackOnline()
      await read.arrived
      return { held, socket, release: read.release, user }
    }

    it('shouldKeepAnOfferThatArrivedWhenAReadSentBeforeItAnswers', async () => {
      const { held, socket, release } = await openWithAReadOnItsWay()

      held.offers = [leo, ...held.offers]
      socket.publish('ProfileShareChanged', shareChanged(leo.id, leo))
      await screen.findByRole('button', { name: "Accept Leo's Profile" })
      release()

      await screen.findByRole('button', { name: "Accept Mara's Profile" })
      expect(offeredNames()).toEqual([
        "Accept Leo's Profile",
        "Accept Mara's Profile",
        "Accept Alex's Profile",
      ])
    })

    it('shouldKeepAnOfferThatArrivedAfterTheAdminReturnedWhenAReadSentBeforeTheyLeftAnswers', async () => {
      const { held, socket, release, user } = await openWithAReadOnItsWay()
      await leaveForHome(user, SHARE_OFFERS)
      await returnThroughTheProfileMenu(user, SHARE_OFFERS)
      await followingShareChanges(socket)

      held.offers = [leo, ...held.offers]
      socket.publish('ProfileShareChanged', shareChanged(leo.id, leo))
      // Every read after Leo's offer arrived fails, so the list comes from the held read's answer.
      server.use(graphql.query('ShareOffers', () => HttpResponse.error()))
      release()

      await screen.findByRole('button', { name: "Accept Mara's Profile" })
      expect(offeredNames()).toEqual([
        "Accept Leo's Profile",
        "Accept Mara's Profile",
        "Accept Alex's Profile",
      ])
    })

    it('shouldLeaveOutAnOfferAcceptedElsewhereWhenAReadSentBeforeTheAcceptanceAnswers', async () => {
      const { held, socket, release } = await openWithAReadOnItsWay()

      held.offers = [mara]
      socket.publish('ProfileShareChanged', shareChanged(OFFER_ID, liveShare({ status: 'ACTIVE' })))
      await waitFor(() =>
        expect(
          screen.queryByRole('button', { name: "Accept Alex's Profile" }),
        ).not.toBeInTheDocument(),
      )
      release()

      await screen.findByRole('button', { name: "Accept Mara's Profile" })
      expect(offeredNames()).toEqual(["Accept Mara's Profile"])
    })
  })
})

function offerOfMara(): OfferNode {
  const profile = offeredProfile({ id: 'mara', name: 'Mara' })
  return offer({ id: 'offer-of-mara', profileId: 'mara', profile })
}

/** The first page of a list that goes on. */
function firstOfMany(offers: OfferNode[]) {
  const data = offersData(offers)
  data.householdShares.pageInfo.hasNextPage = true
  return data
}

// The confirmation holds a status of its own while a request is on its way, so the page's notice
// is the one status only once the confirmation has closed.
async function noticed(text: string) {
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(text))
}
