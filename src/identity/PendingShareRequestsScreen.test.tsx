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
  shareRequest,
  SHARE_REQUEST_ID,
  requestedProfile,
  shareRequestsData,
  type ShareRequestNode,
} from '../test/shareRequestFixtures'
import {
  followingShareChanges,
  HIDDEN_ONCE_OVER,
  IN_A_WEEK,
  liveShare,
  shareChanged,
} from '../test/shareChangeFixtures'
import { devicesData } from '../test/visitorDeviceFixtures'

const PENDING_SHARE_REQUESTS = '/settings/household/pending-share-requests'
const PENDING_SHARE_REQUESTS_PAGE: SettingsPage = {
  area: 'Smith Family settings',
  heading: 'Pending share requests',
  section: 'Pending share requests',
}
const CODES = '/settings/household/codes'
const VISITORS = '/settings/household/visitors'
const HOUR = 60 * 60 * 1000

function serve(shareRequests: ShareRequestNode[] = [], me = meFixture()) {
  const socket = serveGraphqlSocket()
  server.use(
    graphql.query('Me', () => HttpResponse.json({ data: { me } })),
    graphql.query('Libraries', () => HttpResponse.json({ data: { libraries: [] } })),
    graphql.query('PendingShareRequests', ({ variables }) => {
      expect(variables).toEqual({ householdId: HOUSEHOLD_ID })
      return HttpResponse.json({ data: shareRequestsData(shareRequests) })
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
function pendingCount(pendingShareRequestCount: number) {
  return {
    householdAdministration: { __typename: 'HouseholdAdministration', pendingShareRequestCount },
  }
}

function serveHomePage() {
  server.use(
    graphql.query('Home', () =>
      HttpResponse.json({ data: { continueWatching: watchingConnection([]), libraries: [] } }),
    ),
  )
}

// The share requests the server holds at each read, and whether it fails to read them: a test
// changes them where the server would. The page reads them again once it follows share changes, so
// no test counts on how often it reads.
function serveShareRequests(shareRequests: ShareRequestNode[]) {
  const held = { shareRequests, reads: 0, failing: false }
  serve()
  server.use(
    graphql.query('PendingShareRequests', () => {
      held.reads += 1
      if (held.failing) return serverFailure()
      return HttpResponse.json({ data: shareRequestsData(held.shareRequests) })
    }),
  )
  return held
}

// Opens Household settings a second time, with `account` as the server's answer to the access
// check. The first arrival also confirms the session, and a failure there never reaches the check.
async function returnToHouseholdSettings(account: () => Response | Promise<Response>) {
  serve()
  const { user } = renderAppAt(PENDING_SHARE_REQUESTS)
  await screen.findByRole('heading', { level: 1, name: 'Pending share requests' })
  await leaveForHome(user, PENDING_SHARE_REQUESTS_PAGE)
  server.use(graphql.query('Me', account))
  await openFromTheProfileMenu(user, PENDING_SHARE_REQUESTS_PAGE.area)
  return user
}

function acceptedPayload() {
  return {
    __typename: 'AcceptProfileSharePayload',
    share: { __typename: 'ProfileShare', id: SHARE_REQUEST_ID, status: 'ACTIVE' },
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

// The two decisions on a share request, by the confirm button's label.
const DECISIONS = {
  Accept: {
    mutation: 'AcceptProfileShare',
    answer: () => ({ acceptProfileShare: acceptedPayload() }),
    notice: "Alex's Profile is now shared with Smith Family.",
  },
  Decline: {
    mutation: 'DeclineProfileShare',
    answer: () => ({ declineProfileShare: declinedPayload() }),
    notice: "You declined the request to share Alex's Profile.",
  },
}
type DecisionLabel = keyof typeof DECISIONS

function declinedPayload() {
  return {
    __typename: 'DeclineProfileSharePayload',
    share: { __typename: 'ProfileShare', id: SHARE_REQUEST_ID, status: 'DECLINED' },
    userErrors: [],
  }
}

function notPendingPayload() {
  return {
    __typename: 'DeclineProfileSharePayload',
    share: null,
    userErrors: [
      { __typename: 'ShareRequestNotPendingError', message: 'That share request is not pending.' },
    ],
  }
}

function refuseToDecline() {
  server.use(graphql.mutation('DeclineProfileShare', serverBusy))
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
    const menu = screen.getByRole('navigation', { name: 'Smith Family settings' })
    expect(within(menu).getByRole('link', { name: 'Share codes' })).toHaveAttribute(
      'aria-current',
      'page',
    )
    expect(router.state.location.pathname).toBe(CODES)
  })

  it('shouldOpenOnPendingShareRequestsWhenOneIsPending', async () => {
    serve([shareRequest()])
    server.use(graphql.query('PendingShareRequestCount', answerWith(pendingCount(1))))
    const { router } = renderAppAt('/settings/household')

    const page = await screen.findByRole('region', { name: 'Pending share requests' })
    expect(await within(page).findByRole('button', { name: "Accept Alex's Profile" })).toBeVisible()
    const menu = screen.getByRole('navigation', { name: 'Smith Family settings' })
    expect(within(menu).getByRole('link', { name: 'Pending share requests' })).toHaveAttribute(
      'aria-current',
      'page',
    )
    expect(router.state.location.pathname).toBe(PENDING_SHARE_REQUESTS)
  })

  it('shouldOpenNoPageUntilTheServerCountsThePendingShareRequests', async () => {
    serve([shareRequest()])
    const counted = heldAnswer(pendingCount(1))
    server.use(graphql.query('PendingShareRequestCount', counted.answer))
    const { router } = renderAppAt('/settings/household')

    expect(
      await screen.findByRole('status', { name: 'Loading Household settings' }),
    ).toBeInTheDocument()
    expect(router.state.location.pathname).toBe('/settings/household')
    counted.release()

    await waitFor(() => expect(router.state.location.pathname).toBe(PENDING_SHARE_REQUESTS))
  })

  it('shouldOpenOnShareCodesWhenThePendingShareRequestsCannotBeCounted', async () => {
    serve([shareRequest()])
    server.use(graphql.query('PendingShareRequestCount', serverFailure))
    const { router } = renderAppAt('/settings/household')

    expect(await screen.findByRole('heading', { level: 1, name: 'Share codes' })).toBeVisible()
    expect(router.state.location.pathname).toBe(CODES)
  })

  it.each([
    { pending: 0, opens: CODES },
    { pending: 2, opens: PENDING_SHARE_REQUESTS },
  ])(
    'shouldOpenWhereTheProfileMenusCountPointsWhenTheAdminOpensThemFromThere($pending)',
    async ({ pending, opens }) => {
      serve([shareRequest()])
      serveHomePage()
      server.use(graphql.query('PendingShareRequestCount', answerWith(pendingCount(pending))))
      const { user, router } = renderAppAt('/')
      await screen.findByRole('button', { name: /^Profile menu/ })

      await openFromTheProfileMenu(user, 'Smith Family settings')
      await waitFor(() => expect(router.state.location.pathname).toBe(opens))

      // The page that chose is not one to come back to: Back leaves Household settings.
      act(() => router.history.back())
      await waitFor(() => expect(router.state.location.pathname).toBe('/'))
    },
  )

  it('shouldSayHouseholdSettingsAreForAdminsWhenAHouseholdMemberOpensThem', async () => {
    serve([], meFixture({ householdRole: 'MEMBER' }))
    renderAppAt(PENDING_SHARE_REQUESTS)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Household settings are available to Household admins using an account session.',
    )
    expect(
      screen.queryByRole('navigation', { name: 'Smith Family settings' }),
    ).not.toBeInTheDocument()
  })

  it('shouldSayHouseholdSettingsAreForAccountSessionsWhenATvSessionOpensThem', async () => {
    serve([], meFixture({ deviceBound: true }))
    renderAppAt(PENDING_SHARE_REQUESTS)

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
    expect(
      screen.queryByRole('navigation', { name: 'Smith Family settings' }),
    ).not.toBeInTheDocument()
    demoted.release()

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Household settings are available to Household admins using an account session.',
    )
    expect(
      screen.queryByRole('navigation', { name: 'Smith Family settings' }),
    ).not.toBeInTheDocument()
  })

  it('shouldStopOfferingHouseholdSettingsOnceTheServerSaysTheAccountIsNoAdmin', async () => {
    const demoted = answerWith({ me: meFixture({ householdRole: 'MEMBER' }) })
    const user = await returnToHouseholdSettings(demoted)
    await screen.findByRole('alert')

    await user.click(screen.getByRole('button', { name: /^Profile menu/ }))

    expect(await screen.findByTestId('profile-menu')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Smith Family settings' })).not.toBeInTheDocument()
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
    renderAppAt(PENDING_SHARE_REQUESTS)

    expect(await screen.findByText('No pending share requests.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Accept/ })).not.toBeInTheDocument()
  })

  it('shouldListEachShareRequestWhenShareRequestsWait', async () => {
    serve([shareRequest()])
    renderAppAt(PENDING_SHARE_REQUESTS)

    const requested = await screen.findByRole('region', {
      name: 'Pending share requests',
    })
    expect(within(requested).getAllByRole('listitem')).toHaveLength(1)
    expect(within(requested).getByRole('button', { name: "Accept Alex's Profile" })).toBeEnabled()
  })

  it('shouldListAShareRequestThatArrivedWhileTheAdminWasAwayWhenTheyReturn', async () => {
    const held = serveShareRequests([])
    const { user } = renderAppAt(PENDING_SHARE_REQUESTS)
    await screen.findByText('No pending share requests.')

    await leaveForHome(user, PENDING_SHARE_REQUESTS_PAGE)
    held.shareRequests = [shareRequest()]
    await returnThroughTheProfileMenu(user, PENDING_SHARE_REQUESTS_PAGE)

    expect(await screen.findByRole('button', { name: "Accept Alex's Profile" })).toBeEnabled()
  })

  it('shouldDropAShareRequestTheServerNoLongerListsWhenTheAdminReturns', async () => {
    const held = serveShareRequests([shareRequest()])
    const { user } = renderAppAt(PENDING_SHARE_REQUESTS)
    await screen.findByRole('button', { name: "Accept Alex's Profile" })

    await leaveForHome(user, PENDING_SHARE_REQUESTS_PAGE)
    held.shareRequests = []
    await returnThroughTheProfileMenu(user, PENDING_SHARE_REQUESTS_PAGE)

    expect(await screen.findByText('No pending share requests.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Accept/ })).not.toBeInTheDocument()
  })

  it('shouldShowTheShareRequestsAsLoadingUntilTheServerAnswersWhenTheAdminReturns', async () => {
    serve()
    const { user } = renderAppAt(PENDING_SHARE_REQUESTS)
    await screen.findByText('No pending share requests.')
    server.use(graphql.query('PendingShareRequests', () => delay('infinite')))

    await leaveForHomeAndReturn(user, PENDING_SHARE_REQUESTS_PAGE)

    expect(
      await screen.findByRole('status', { name: 'Loading pending share requests' }),
    ).toBeInTheDocument()
    expect(screen.queryByText('No pending share requests.')).not.toBeInTheDocument()
  })

  it('shouldSayTheShareRequestsCouldNotLoadWhenReadingThemFailsAsTheAdminReturns', async () => {
    serve([shareRequest()])
    const { user } = renderAppAt(PENDING_SHARE_REQUESTS)
    await screen.findByRole('button', { name: "Accept Alex's Profile" })
    server.use(graphql.query('PendingShareRequests', serverFailure))

    await leaveForHomeAndReturn(user, PENDING_SHARE_REQUESTS_PAGE)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't load pending share requests.",
    )
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: /^Accept/ })).not.toBeInTheDocument()
  })

  it('shouldKeepTheShareRequestsOnScreenWhenReadingThemAgainFails', async () => {
    serve()
    const fresh = heldAnswer(shareRequestsData([]))
    const listed = answerWith(shareRequestsData([shareRequest()]))
    // The list is read again once the page follows its changes, so the visit opens with two reads.
    const shareRequests = answersInTurn(listed, listed, serverFailure, fresh.answer)
    server.use(graphql.query('PendingShareRequests', shareRequests.resolver))
    renderAppAt(PENDING_SHARE_REQUESTS)
    await screen.findByRole('button', { name: "Accept Alex's Profile" })

    await comeBackOnlineUntil(shareRequests, 4)
    expect(screen.getByRole('button', { name: "Accept Alex's Profile" })).toBeEnabled()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    fresh.release()

    expect(await screen.findByText('No pending share requests.')).toBeInTheDocument()
  })

  it('shouldRetryWhenTheShareRequestsFailToLoad', async () => {
    const held = serveShareRequests([shareRequest()])
    held.failing = true
    const { user } = renderAppAt(PENDING_SHARE_REQUESTS)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't load pending share requests.",
    )
    const retry = screen.getByRole('button', { name: 'Retry' })

    held.failing = false
    await user.click(retry)

    expect(await screen.findByRole('button', { name: "Accept Alex's Profile" })).toBeEnabled()
  })

  it('shouldShowTheServersWordsWhenTheServerRefusesToListTheShareRequests', async () => {
    serve()
    server.use(
      graphql.query('PendingShareRequests', () =>
        refusedWith('You may not see the share requests to Smith Family.'),
      ),
    )
    renderAppAt(PENDING_SHARE_REQUESTS)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /^You may not see the share requests to Smith Family\.$/,
    )
  })

  it('shouldAcceptAtOnceWhenTheAdminPressesAccept', async () => {
    serve([shareRequest()])
    const held = heldAnswer({ acceptProfileShare: acceptedPayload() })
    server.use(graphql.mutation('AcceptProfileShare', held.answer))
    const { user } = renderAppAt(PENDING_SHARE_REQUESTS)

    await user.click(await screen.findByRole('button', { name: "Accept Alex's Profile" }))

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: "Accept Alex's Profile" })).toBeDisabled()
    held.release()
    await noticed("Alex's Profile is now shared with Smith Family.")
  })

  it('shouldAcceptTheShareRequestSaySoAndMoveFocusToTheHeadingWhenTheAdminAccepts', async () => {
    const held = serveShareRequests([shareRequest()])
    server.use(
      graphql.mutation('AcceptProfileShare', ({ variables }) => {
        expect(variables).toEqual({ input: { shareId: SHARE_REQUEST_ID } })
        held.shareRequests = []
        return HttpResponse.json({ data: { acceptProfileShare: acceptedPayload() } })
      }),
    )
    const { user } = renderAppAt(PENDING_SHARE_REQUESTS)

    await user.click(await screen.findByRole('button', { name: "Accept Alex's Profile" }))

    await noticed("Alex's Profile is now shared with Smith Family.")
    expect(await screen.findByText('No pending share requests.')).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 1, name: 'Pending share requests' })).toHaveFocus()
  })

  it('shouldSayTheShareRequestWasAcceptedWhenReadingTheShareRequestsAgainFails', async () => {
    const held = serveShareRequests([shareRequest()])
    server.use(
      graphql.mutation('AcceptProfileShare', () => {
        held.failing = true
        return HttpResponse.json({ data: { acceptProfileShare: acceptedPayload() } })
      }),
    )
    const { user } = renderAppAt(PENDING_SHARE_REQUESTS)

    await user.click(await screen.findByRole('button', { name: "Accept Alex's Profile" }))

    await noticed("Alex's Profile is now shared with Smith Family.")
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load pending share requests.")
    expect(screen.getByRole('heading', { level: 1, name: 'Pending share requests' })).toHaveFocus()
  })

  it('shouldShowTheServersWordsAndReturnFocusToAcceptWhenAcceptingIsRefused', async () => {
    serve([shareRequest()])
    refuseToAccept()
    const { user } = renderAppAt(PENDING_SHARE_REQUESTS)
    const accept = await screen.findByRole('button', { name: "Accept Alex's Profile" })

    await user.click(accept)

    expect(await screen.findByRole('alert')).toHaveTextContent(NAME_IN_USE.message)
    await waitFor(() => expect(accept).toHaveFocus())
    expect(accept).toBeEnabled()
  })

  it('shouldLeaveFocusWhereThePersonMovedItWhenAcceptingIsRefused', async () => {
    serve([shareRequest()])
    const held = heldAnswer({ acceptProfileShare: refusedAcceptance(NAME_IN_USE) })
    server.use(graphql.mutation('AcceptProfileShare', held.answer))
    const { user } = renderAppAt(PENDING_SHARE_REQUESTS)
    const accept = await screen.findByRole('button', { name: "Accept Alex's Profile" })
    await user.click(accept)
    const elsewhere = screen.getByRole('link', { name: 'Share codes' })
    act(() => elsewhere.focus())

    held.release()

    expect(await screen.findByRole('alert')).toHaveTextContent(NAME_IN_USE.message)
    await waitFor(() => expect(accept).toBeEnabled())
    expect(elsewhere).toHaveFocus()
  })

  it('shouldConfirmADeclineWithTheProfilesCurrentNameWhenTheShareRequestsReadAfterARefusalHaveChanged', async () => {
    const held = serveShareRequests([shareRequest()])
    server.use(
      graphql.mutation('DeclineProfileShare', () => {
        held.shareRequests = [shareRequest({ profile: requestedProfile({ name: 'Robin' }) })]
        return serverBusy()
      }),
    )
    const { user } = renderAppAt(PENDING_SHARE_REQUESTS)

    await user.click(await screen.findByRole('button', { name: "Decline Alex's Profile" }))
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Decline' }))

    expect(await screen.findByRole('dialog', { name: "Decline Robin's Profile?" })).toBeVisible()
  })

  it('shouldSayTheProfilesCurrentNameWhenAcceptingSucceedsAfterARefusal', async () => {
    const held = serveShareRequests([shareRequest()])
    const answers = [
      {
        shareRequests: [shareRequest({ profile: requestedProfile({ name: 'Robin' }) })],
        payload: refusedAcceptance(NAME_IN_USE),
      },
      { shareRequests: [], payload: acceptedPayload() },
    ]
    let readsWhenRefused = Infinity
    server.use(
      graphql.mutation('AcceptProfileShare', () => {
        const answer = answers.shift()!
        held.shareRequests = answer.shareRequests
        readsWhenRefused = held.reads
        return HttpResponse.json({ data: { acceptProfileShare: answer.payload } })
      }),
    )
    const { user } = renderAppAt(PENDING_SHARE_REQUESTS)

    await user.click(await screen.findByRole('button', { name: "Accept Alex's Profile" }))
    await screen.findByRole('alert')
    // The page takes a second Accept only once the share requests have been read again.
    const again = await screen.findByRole('button', { name: "Accept Robin's Profile" })
    await waitFor(() => expect(again).toBeEnabled())
    expect(held.reads).toBeGreaterThan(readsWhenRefused)
    await user.click(again)

    await noticed("Robin's Profile is now shared with Smith Family.")
  })

  it('shouldShowTheServersWordsAndReadTheShareRequestsAgainWhenTheShareRequestTheAdminAcceptsIsGone', async () => {
    const held = serveShareRequests([shareRequest()])
    server.use(
      graphql.mutation('AcceptProfileShare', () => {
        held.shareRequests = []
        return HttpResponse.json({
          data: {
            acceptProfileShare: refusedAcceptance({
              __typename: 'ShareRequestNotPendingError',
              message: 'That share request is not pending.',
            }),
          },
        })
      }),
    )
    const { user } = renderAppAt(PENDING_SHARE_REQUESTS)

    await user.click(await screen.findByRole('button', { name: "Accept Alex's Profile" }))

    expect(await screen.findByText('No pending share requests.')).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('That share request is not pending.')
    await waitFor(() =>
      expect(
        screen.getByRole('heading', { level: 1, name: 'Pending share requests' }),
      ).toHaveFocus(),
    )
  })

  it('shouldCloseTheDeclineConfirmationAndKeepTheServersWordsWhenARefusedShareRequestIsNoLongerListed', async () => {
    const held = serveShareRequests([shareRequest()])
    server.use(
      graphql.mutation('DeclineProfileShare', () => {
        held.shareRequests = []
        return HttpResponse.json({ data: { declineProfileShare: notPendingPayload() } })
      }),
    )
    const { user } = renderAppAt(PENDING_SHARE_REQUESTS)

    await user.click(await screen.findByRole('button', { name: "Decline Alex's Profile" }))
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Decline' }))

    expect(await screen.findByText('No pending share requests.')).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('That share request is not pending.')
    await waitFor(() =>
      expect(
        screen.getByRole('heading', { level: 1, name: 'Pending share requests' }),
      ).toHaveFocus(),
    )
  })

  it('shouldSayTheNextAcceptCouldNotBeSentWhenTheShareRequestOfARefusedDeclineIsGone', async () => {
    const held = serveShareRequests([shareRequest(), shareRequestForMara()])
    server.use(
      graphql.mutation('DeclineProfileShare', () => {
        held.shareRequests = [shareRequestForMara()]
        return HttpResponse.json({ data: { declineProfileShare: notPendingPayload() } })
      }),
      graphql.mutation('AcceptProfileShare', () => HttpResponse.error()),
    )
    const { user } = renderAppAt(PENDING_SHARE_REQUESTS)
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
    const held = serveShareRequests([shareRequest()])
    const own = profileFixture({ id: 'own', name: 'Sam', selected: true })
    const watching = { me: meFixture({ scope: 'profile', profiles: [own] }) }
    server.use(
      graphql.query('Me', () => HttpResponse.json({ data: watching })),
      graphql.mutation('AcceptProfileShare', () => {
        held.shareRequests = []
        const alex = profileFixture({ id: 'alex', name: 'Alex', personal: false })
        watching.me = meFixture({ scope: 'profile', profiles: [own, alex] })
        return HttpResponse.json({ data: { acceptProfileShare: acceptedPayload() } })
      }),
    )
    const { user } = renderAppAt(PENDING_SHARE_REQUESTS)
    await user.click(await screen.findByRole('button', { name: "Accept Alex's Profile" }))
    await screen.findByText(DECISIONS.Accept.notice)

    await user.click(screen.getByRole('button', { name: /^Profile menu/ }))

    const menu = within(await screen.findByTestId('profile-menu'))
    expect(await menu.findByRole('button', { name: 'Alex' })).toBeVisible()
  })

  // The server counts the time when it stores the answer, a moment after the admin confirmed.
  it('shouldNotSayTheShareRequestWasDeclinedWhenItsTimeRanOutFirst', async () => {
    const held = serveShareRequests([shareRequest()])
    server.use(
      graphql.mutation('DeclineProfileShare', () => {
        held.shareRequests = []
        const share = { __typename: 'ProfileShare', id: SHARE_REQUEST_ID, status: 'EXPIRED' }
        return HttpResponse.json({ data: { declineProfileShare: { ...declinedPayload(), share } } })
      }),
    )
    const { user } = renderAppAt(PENDING_SHARE_REQUESTS)

    await user.click(await screen.findByRole('button', { name: "Decline Alex's Profile" }))
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Decline' }))

    expect(await screen.findByText('That request is no longer pending.')).toBeVisible()
    expect(screen.queryByText(DECISIONS.Decline.notice)).not.toBeInTheDocument()
  })

  it('shouldKeepADecidedShareRequestAwayWhenAReadFromBeforeTheDecisionAnswersAfterIt', async () => {
    const held = serveShareRequests([shareRequest()])
    server.use(
      graphql.mutation('AcceptProfileShare', () => {
        held.shareRequests = []
        return HttpResponse.json({ data: { acceptProfileShare: acceptedPayload() } })
      }),
    )
    const { user } = renderAppAt(PENDING_SHARE_REQUESTS)
    await screen.findByRole('button', { name: "Accept Alex's Profile" })
    const readBefore = { asked: false, answer: deferred() }
    onTestFinished(readBefore.answer.resolve)
    server.use(
      graphql.query(
        'PendingShareRequests',
        async () => {
          readBefore.asked = true
          await readBefore.answer.promise
          return HttpResponse.json({ data: shareRequestsData([shareRequest()]) })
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
    serveShareRequests([shareRequest()])
    const { user } = renderAppAt(PENDING_SHARE_REQUESTS)
    await user.click(await screen.findByRole('button', { name: "Decline Alex's Profile" }))
    server.use(
      graphql.query('PendingShareRequests', answerWith(firstOfMany([shareRequestForMara()]))),
    )

    comeBackOnline()

    await screen.findByRole('button', { name: "Accept Mara's Profile", hidden: true })
    expect(screen.getByRole('dialog', { name: "Decline Alex's Profile?" })).toBeVisible()
    expect(screen.queryByText('That request is no longer pending.')).not.toBeInTheDocument()
  })

  it('shouldCloseTheConfirmationAndSaySoWhenTheShareRequestRunsOutInAListThatHasMoreThanItShows', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true })
    onTestFinished(() => void vi.useRealTimers())
    const alexs = shareRequest({ expiresAt: new Date(Date.now() + HOUR).toISOString() })
    serve()
    server.use(
      graphql.query(
        'PendingShareRequests',
        answerWith(firstOfMany([shareRequestForMara(), alexs])),
      ),
    )
    const { user } = renderAppAt(PENDING_SHARE_REQUESTS)
    await user.click(await screen.findByRole('button', { name: "Decline Alex's Profile" }))

    await act(() => vi.advanceTimersByTimeAsync(HOUR))

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await noticed('That request is no longer pending.')
    expect(screen.getByRole('button', { name: "Accept Mara's Profile" })).toBeEnabled()
  })

  it('shouldMoveFocusToTheHeadingWhenTheAdminClosesTheConfirmationOfAShareRequestThatIsNoLongerShown', async () => {
    serveShareRequests([shareRequest()])
    const { user } = renderAppAt(PENDING_SHARE_REQUESTS)
    await user.click(await screen.findByRole('button', { name: "Decline Alex's Profile" }))
    server.use(
      graphql.query('PendingShareRequests', answerWith(firstOfMany([shareRequestForMara()]))),
    )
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

  it('shouldNotAskAgainAboutARefusedShareRequestOnceTheListHasMoreThanItShows', async () => {
    const held = serveShareRequests([shareRequest()])
    server.use(
      graphql.mutation('DeclineProfileShare', () => {
        held.shareRequests = []
        return HttpResponse.json({ data: { declineProfileShare: notPendingPayload() } })
      }),
    )
    const { user } = renderAppAt(PENDING_SHARE_REQUESTS)
    await user.click(await screen.findByRole('button', { name: "Decline Alex's Profile" }))
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Decline' }))
    await screen.findByText('No pending share requests.')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    server.use(
      graphql.query('PendingShareRequests', answerWith(firstOfMany([shareRequestForMara()]))),
    )

    comeBackOnline()

    expect(await screen.findByRole('button', { name: "Accept Mara's Profile" })).toBeVisible()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('shouldSettleALostAcceptWhenTheShareRequestRunsOutInAListThatHasMoreThanItShows', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true })
    onTestFinished(() => void vi.useRealTimers())
    const alexs = shareRequest({ expiresAt: new Date(Date.now() + HOUR).toISOString() })
    serve()
    const reads = { shareRequests: [shareRequestForMara(), alexs] }
    server.use(
      graphql.query('PendingShareRequests', () =>
        HttpResponse.json({ data: firstOfMany(reads.shareRequests) }),
      ),
      graphql.mutation('AcceptProfileShare', () => {
        reads.shareRequests = [shareRequestForMara()]
        return networkFailure()
      }),
    )
    const { user } = renderAppAt(PENDING_SHARE_REQUESTS)
    await user.click(await screen.findByRole('button', { name: "Accept Alex's Profile" }))
    expect(await screen.findByText("Couldn't update sharing.")).toBeVisible()

    await act(() => vi.advanceTimersByTimeAsync(HOUR))

    await noticed('That request is no longer pending.')
    expect(screen.queryByText("Couldn't update sharing.")).not.toBeInTheDocument()
  })

  // The server tells an admin of the Household no more of a share request that is over.
  it.each(['ShareRequestNotPendingError', 'ShareNotFoundError'])(
    'shouldCloseTheConfirmationWhenARefusalSaysThatTheShareRequestIsOverInAListThatHasMoreThanItShows(%s)',
    async (__typename) => {
      serve()
      const reads = { shareRequests: [shareRequestForMara(), shareRequest()] }
      server.use(
        graphql.query('PendingShareRequests', () =>
          HttpResponse.json({ data: firstOfMany(reads.shareRequests) }),
        ),
        graphql.mutation('DeclineProfileShare', () => {
          reads.shareRequests = [shareRequestForMara()]
          const userErrors = [{ __typename, message: 'That share request is over.' }]
          return HttpResponse.json({
            data: { declineProfileShare: { ...notPendingPayload(), userErrors } },
          })
        }),
      )
      const { user } = renderAppAt(PENDING_SHARE_REQUESTS)
      await user.click(await screen.findByRole('button', { name: "Decline Alex's Profile" }))

      await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Decline' }))

      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
      expect(screen.getByRole('alert')).toHaveTextContent('That share request is over.')
      expect(screen.getByRole('button', { name: "Accept Mara's Profile" })).toBeVisible()
      await waitFor(() =>
        expect(
          screen.getByRole('heading', { level: 1, name: 'Pending share requests' }),
        ).toHaveFocus(),
      )
    },
  )

  it('shouldCloseTheConfirmationOfAShareRequestThatARefusedAcceptSaidIsOverInAListThatHasMoreThanItShows', async () => {
    serve()
    const reads = readsThatCanBeHeld(() => firstOfMany(held.shareRequests))
    const held = { shareRequests: [shareRequestForMara(), shareRequest()] }
    let read: ReturnType<typeof reads.holdNext> | undefined
    server.use(
      graphql.query('PendingShareRequests', reads.resolver),
      graphql.mutation('AcceptProfileShare', () => {
        held.shareRequests = [shareRequestForMara()]
        read = reads.holdNext()
        const message = 'That share request is over.'
        const refused = refusedAcceptance({ __typename: 'ShareNotFoundError', message })
        return HttpResponse.json({ data: { acceptProfileShare: refused } })
      }),
    )
    const { user } = renderAppAt(PENDING_SHARE_REQUESTS)
    await user.click(await screen.findByRole('button', { name: "Accept Alex's Profile" }))
    await screen.findByText('That share request is over.')

    // The row stays until the list is read again.
    await user.click(screen.getByRole('button', { name: "Decline Alex's Profile" }))
    expect(screen.getByRole('dialog', { name: "Decline Alex's Profile?" })).toBeVisible()
    read?.release()

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await noticed('That request is no longer pending.')
  })

  it('shouldKeepTheConfirmationWhenARefusalLeavesTheShareRequestPendingInAListThatHasMoreThanItShows', async () => {
    serve()
    const reads = { shareRequests: [shareRequestForMara(), shareRequest()] }
    server.use(
      graphql.query('PendingShareRequests', () =>
        HttpResponse.json({ data: firstOfMany(reads.shareRequests) }),
      ),
      graphql.mutation('DeclineProfileShare', () => {
        reads.shareRequests = [shareRequestForMara()]
        return serverBusy()
      }),
    )
    const { user } = renderAppAt(PENDING_SHARE_REQUESTS)
    await user.click(await screen.findByRole('button', { name: "Decline Alex's Profile" }))
    const dialog = screen.getByRole('dialog')

    await user.click(within(dialog).getByRole('button', { name: 'Decline' }))

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(SERVER_BUSY)
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: 'Decline' })).toBeEnabled(),
    )
    expect(
      screen.queryByRole('button', { name: "Accept Alex's Profile", hidden: true }),
    ).not.toBeInTheDocument()
  })

  it('shouldTakeTheServersWordsAwayWhenTheAdminClosesTheConfirmation', async () => {
    serve([shareRequest()])
    refuseToDecline()
    const { user } = renderAppAt(PENDING_SHARE_REQUESTS)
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

  it('shouldShowTheServersWordsAgainWhenRetryBringsTheShareRequestsBackAfterARefusedAccept', async () => {
    const held = serveShareRequests([shareRequest()])
    server.use(
      graphql.mutation('AcceptProfileShare', () => {
        held.failing = true
        return HttpResponse.json({ data: { acceptProfileShare: refusedAcceptance(NAME_IN_USE) } })
      }),
    )
    const { user } = renderAppAt(PENDING_SHARE_REQUESTS)

    await user.click(await screen.findByRole('button', { name: "Accept Alex's Profile" }))
    expect(await screen.findByText("Couldn't load pending share requests.")).toBeVisible()

    held.failing = false
    await user.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByRole('button', { name: "Accept Alex's Profile" })).toBeEnabled()
    expect(screen.getByRole('alert')).toHaveTextContent(NAME_IN_USE.message)
  })

  it('shouldShowTheServersWordsWhenTheServerRejectsTheDecision', async () => {
    serve([shareRequest()])
    server.use(
      graphql.mutation('AcceptProfileShare', () =>
        refusedWith('Only an admin of Smith Family may accept this share request.'),
      ),
    )
    const { user } = renderAppAt(PENDING_SHARE_REQUESTS)

    await user.click(await screen.findByRole('button', { name: "Accept Alex's Profile" }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /^Only an admin of Smith Family may accept this share request\.$/,
    )
  })

  it('shouldSayTheDecisionCouldNotBeSentWhenTheServerCannotBeReached', async () => {
    serve([shareRequest()])
    server.use(graphql.mutation('AcceptProfileShare', () => HttpResponse.error()))
    const { user } = renderAppAt(PENDING_SHARE_REQUESTS)

    await user.click(await screen.findByRole('button', { name: "Accept Alex's Profile" }))

    expect(await screen.findByRole('alert')).toHaveTextContent(/^Couldn't update sharing\.$/)
  })

  it.each(['Accept', 'Decline'] as const)(
    'shouldSayTheRequestIsNoLongerPendingWhenTheServerTookThe(%s)ButItsAnswerIsLost',
    async (decision) => {
      const held = serveShareRequests([shareRequest()])
      server.use(
        graphql.mutation(DECISIONS[decision].mutation, () => {
          held.shareRequests = []
          return networkFailure()
        }),
      )
      const { user } = renderAppAt(PENDING_SHARE_REQUESTS)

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
      const held = serveShareRequests([shareRequest()])
      let readsBefore = Infinity
      server.use(
        graphql.mutation(DECISIONS[decision].mutation, () => {
          held.failing = true
          readsBefore = held.reads
          return networkFailure()
        }),
      )
      const { user } = renderAppAt(PENDING_SHARE_REQUESTS)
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

  it('shouldNotSayTheShareRequestWasAcceptedWhenTheAnswerSaysNothingOfTheAcceptance', async () => {
    serve([shareRequest()])
    server.use(
      graphql.mutation('AcceptProfileShare', () =>
        HttpResponse.json({ data: { acceptProfileShare: null } }),
      ),
    )
    const { user } = renderAppAt(PENDING_SHARE_REQUESTS)

    await user.click(await screen.findByRole('button', { name: "Accept Alex's Profile" }))

    expect(await screen.findByRole('alert')).toHaveTextContent(/^Couldn't update sharing\.$/)
    expect(
      screen.queryByText("Alex's Profile is now shared with Smith Family."),
    ).not.toBeInTheDocument()
  })

  it('shouldNotSayTheShareRequestWasDeclinedWhenTheAnswerSaysNothingOfTheDecline', async () => {
    serve([shareRequest()])
    server.use(
      graphql.mutation('DeclineProfileShare', () =>
        HttpResponse.json({ data: { declineProfileShare: null } }),
      ),
    )
    const { user } = renderAppAt(PENDING_SHARE_REQUESTS)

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

  it('shouldSayWhatDecliningLosesBeforeItDeclinesWhenTheAdminDeclinesAShareRequest', async () => {
    serve([shareRequest()])
    let declined = false
    server.use(
      graphql.mutation('DeclineProfileShare', () => {
        declined = true
        return HttpResponse.json({ data: { declineProfileShare: declinedPayload() } })
      }),
    )
    const { user } = renderAppAt(PENDING_SHARE_REQUESTS)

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
      serve([shareRequest()])
      const { user } = renderAppAt(PENDING_SHARE_REQUESTS)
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

  it('shouldDeclineTheShareRequestAndSaySoWhenTheAdminConfirms', async () => {
    const held = serveShareRequests([shareRequest()])
    server.use(
      graphql.mutation('DeclineProfileShare', ({ variables }) => {
        expect(variables).toEqual({ input: { shareId: SHARE_REQUEST_ID } })
        held.shareRequests = []
        return HttpResponse.json({ data: { declineProfileShare: declinedPayload() } })
      }),
    )
    const { user } = renderAppAt(PENDING_SHARE_REQUESTS)

    await user.click(await screen.findByRole('button', { name: "Decline Alex's Profile" }))
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Decline' }))

    await noticed("You declined the request to share Alex's Profile.")
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(await screen.findByText('No pending share requests.')).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 1, name: 'Pending share requests' })).toHaveFocus()
    expect(screen.queryByRole('button', { name: /^Decline/ })).not.toBeInTheDocument()
  })
  it('shouldKeepTheConfirmationOpenWithTheServersWordsAndReadTheShareRequestsAgainWhenDecliningIsRefused', async () => {
    const held = serveShareRequests([shareRequest()])
    let readsWhenRefused = Infinity
    server.use(
      graphql.mutation('DeclineProfileShare', () => {
        readsWhenRefused = held.reads
        return serverBusy()
      }),
    )
    const { user } = renderAppAt(PENDING_SHARE_REQUESTS)

    await user.click(await screen.findByRole('button', { name: "Decline Alex's Profile" }))
    const dialog = screen.getByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: 'Decline' }))

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(SERVER_BUSY)
    await waitFor(() => expect(held.reads).toBeGreaterThan(readsWhenRefused))
    expect(within(dialog).getByRole('button', { name: 'Decline' })).toBeEnabled()
  })
  it('shouldCloseTheDeclineConfirmationAndSaySoWhenTheShareRequestsAreStillBeingReadAgain', async () => {
    const held = { shareRequests: [shareRequest()] }
    const socket = serve()
    const reads = readsThatCanBeHeld(() => shareRequestsData(held.shareRequests))
    server.use(
      graphql.query('PendingShareRequests', reads.resolver),
      graphql.mutation('DeclineProfileShare', () => {
        held.shareRequests = []
        return HttpResponse.json({ data: { declineProfileShare: declinedPayload() } })
      }),
    )
    const { user } = renderAppAt(PENDING_SHARE_REQUESTS)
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
    'shouldHoldBackAnotherDecisionWhenTheShareRequestsAreStillBeingReadAgain(%s, then %s)',
    async (first, then) => {
      const decision = DECISIONS[first]
      const mara = shareRequest({
        id: '77777777-7777-7777-7777-777777777778',
        profile: requestedProfile({ id: '22222222-2222-2222-2222-222222222223', name: 'Mara' }),
      })
      const held = { shareRequests: [shareRequest(), mara] }
      const socket = serve()
      const reads = readsThatCanBeHeld(() => shareRequestsData(held.shareRequests))
      server.use(
        graphql.query('PendingShareRequests', reads.resolver),
        graphql.mutation(decision.mutation, () => {
          held.shareRequests = [mara]
          return HttpResponse.json({ data: decision.answer() })
        }),
      )
      const { user } = renderAppAt(PENDING_SHARE_REQUESTS)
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

  it('shouldNotSayTheShareRequestWasDeclinedWhenDecliningIsRefused', async () => {
    serve([shareRequest()])
    refuseToDecline()
    const { user } = renderAppAt(PENDING_SHARE_REQUESTS)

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

  it('shouldSayTheShareRequestWasDeclinedWhenReadingTheShareRequestsAgainFails', async () => {
    const held = serveShareRequests([shareRequest()])
    server.use(
      graphql.mutation('DeclineProfileShare', () => {
        held.failing = true
        return HttpResponse.json({ data: { declineProfileShare: declinedPayload() } })
      }),
    )
    const { user } = renderAppAt(PENDING_SHARE_REQUESTS)

    await user.click(await screen.findByRole('button', { name: "Decline Alex's Profile" }))
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Decline' }))

    await noticed("You declined the request to share Alex's Profile.")
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load pending share requests.")
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: /^Decline/ })).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 1, name: 'Pending share requests' })).toHaveFocus()
  })

  it('shouldTakeTheServersWordsAwayWhenTheNextDeclineIsTaken', async () => {
    const held = serveShareRequests([shareRequest()])
    refuseToDecline()
    const { user } = renderAppAt(PENDING_SHARE_REQUESTS)
    await user.click(await screen.findByRole('button', { name: "Decline Alex's Profile" }))
    const dialog = screen.getByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: 'Decline' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(SERVER_BUSY)
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: 'Decline' })).toBeEnabled(),
    )

    server.use(
      graphql.mutation('DeclineProfileShare', () => {
        held.shareRequests = []
        return HttpResponse.json({ data: { declineProfileShare: declinedPayload() } })
      }),
    )
    await user.click(within(dialog).getByRole('button', { name: 'Decline' }))

    await noticed("You declined the request to share Alex's Profile.")
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shouldTakeTheRefusalOfAnAcceptAwayWhenTheAdminAsksToDecline', async () => {
    serve([shareRequest()])
    refuseToAccept()
    const { user } = renderAppAt(PENDING_SHARE_REQUESTS)
    await user.click(await screen.findByRole('button', { name: "Accept Alex's Profile" }))
    expect(await screen.findByRole('alert')).toHaveTextContent(NAME_IN_USE.message)

    await user.click(screen.getByRole('button', { name: "Decline Alex's Profile" }))

    expect(screen.getByRole('dialog', { name: "Decline Alex's Profile?" })).toBeVisible()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shouldShowWhoRequestedEachShareAndWhatTheProfileIsWhenShareRequestsAreWaiting', async () => {
    serve([
      shareRequest({ profile: requestedProfile({ personalProfile: true, restricted: true }) }),
    ])
    renderAppAt(PENDING_SHARE_REQUESTS)

    const row = await screen.findByRole('listitem')
    expect(within(row).getByText('Alex')).toBeVisible()
    expect(within(row).getByText('Requested by Sam')).toBeVisible()
    expect(within(row).getByText('Personal Profile')).toBeVisible()
    expect(within(row).getByText('Restricted')).toBeVisible()
  })

  it('shouldSayOnlyWhatIsTrueOfAShareRequestWhenTheServerNamesNoRequester', async () => {
    serve([shareRequest({ requestedByDisplayName: null })])
    renderAppAt(PENDING_SHARE_REQUESTS)

    const row = await screen.findByRole('listitem')
    expect(within(row).getByText('Alex')).toBeVisible()
    expect(within(row).queryByText(/^Requested by/)).not.toBeInTheDocument()
    expect(within(row).queryByText('Personal Profile')).not.toBeInTheDocument()
    expect(within(row).queryByText('Restricted')).not.toBeInTheDocument()
  })

  it('shouldLeaveAShareRequestOutWhenItCarriesNoProfile', async () => {
    serve([
      shareRequest({ id: '88888888-8888-8888-8888-888888888888', profile: null }),
      shareRequest({ profile: requestedProfile({ name: 'Sam' }) }),
    ])
    renderAppAt(PENDING_SHARE_REQUESTS)

    const requested = await screen.findByRole('region', {
      name: 'Pending share requests',
    })
    expect(within(requested).getAllByRole('listitem')).toHaveLength(1)
    expect(within(requested).getByRole('button', { name: "Accept Sam's Profile" })).toBeEnabled()
  })

  it('shouldTakeOutAShareRequestWhenItsTimeRunsOutWithThePageOpen', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true })
    onTestFinished(() => void vi.useRealTimers())
    serve([
      shareRequest({ expiresAt: new Date(Date.now() + HOUR).toISOString() }),
      shareRequest({
        id: 'mara',
        profileId: 'mara',
        expiresAt: new Date(Date.now() + 2 * HOUR).toISOString(),
        profile: requestedProfile({ id: 'mara', name: 'Mara' }),
      }),
    ])
    renderAppAt(PENDING_SHARE_REQUESTS)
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

  it('shouldSayHowLongAShareRequestHasLeftWhenItIsListed', async () => {
    const inSixDays = new Date(Date.now() + 6 * 24 * 60 * 60 * 1000 + 60 * 60 * 1000)
    serve([shareRequest({ expiresAt: inSixDays.toISOString() })])
    renderAppAt(PENDING_SHARE_REQUESTS)

    expect(await screen.findByText('Expires in 6 days')).toBeInTheDocument()
  })

  it('shouldSayTheShareRequestsCouldNotLoadAndReadThemAgainOnRetry', async () => {
    const held = serveShareRequests([])
    held.failing = true
    const { user } = renderAppAt(PENDING_SHARE_REQUESTS)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't load pending share requests.",
    )
    const retry = screen.getByRole('button', { name: 'Retry' })

    held.failing = false
    await user.click(retry)

    expect(await screen.findByText('No pending share requests.')).toBeInTheDocument()
  })
})

describe('Pending share requests as they change elsewhere', () => {
  const robin = liveShare({
    id: '99999999-9999-9999-9999-999999999999',
    profileId: 'robin',
    profile: requestedProfile({ id: 'robin', name: 'Robin' }),
    expiresAt: IN_A_WEEK,
  })

  async function openWithAShareRequestForAlex() {
    const socket = serve([shareRequest({ expiresAt: IN_A_WEEK })])
    const rendered = renderAppAt(PENDING_SHARE_REQUESTS)
    await screen.findByRole('button', { name: "Accept Alex's Profile" })
    await followingShareChanges(socket)
    return { socket, ...rendered }
  }

  function acceptButtonNames() {
    return screen
      .getAllByRole('button', { name: /^Accept / })
      .map((accept) => accept.getAttribute('aria-label'))
  }

  it('shouldListAShareRequestFirstWhenItArrivesWhileThePageIsOpen', async () => {
    const { socket } = await openWithAShareRequestForAlex()

    socket.publish('ProfileShareChanged', shareChanged(robin.id, robin))

    await waitFor(() =>
      expect(acceptButtonNames()).toEqual(["Accept Robin's Profile", "Accept Alex's Profile"]),
    )
  })

  it('shouldTakeOutAShareRequestWhenItIsAcceptedElsewhere', async () => {
    const { socket } = await openWithAShareRequestForAlex()

    socket.publish(
      'ProfileShareChanged',
      shareChanged(SHARE_REQUEST_ID, liveShare({ status: 'ACTIVE' })),
    )

    expect(await screen.findByText('No pending share requests.')).toBeVisible()
  })

  it('shouldTakeOutAShareRequestWhenItIsCanceledElsewhere', async () => {
    const { socket } = await openWithAShareRequestForAlex()

    socket.publish(
      'ProfileShareChanged',
      shareChanged(SHARE_REQUEST_ID, liveShare({ status: 'CANCELED', ...HIDDEN_ONCE_OVER })),
    )

    expect(await screen.findByText('No pending share requests.')).toBeVisible()
  })

  it('shouldLeaveOutAShareRequestToAnotherHouseholdWhenItsChangeArrives', async () => {
    const { socket } = await openWithAShareRequestForAlex()

    socket.publish(
      'ProfileShareChanged',
      shareChanged('elsewhere', liveShare({ id: 'elsewhere', householdId: 'cabin' })),
    )
    socket.publish('ProfileShareChanged', shareChanged(robin.id, robin))

    await waitFor(() =>
      expect(acceptButtonNames()).toEqual(["Accept Robin's Profile", "Accept Alex's Profile"]),
    )
  })

  it('shouldKeepFocusWhereThePersonIsWhenAShareRequestArrives', async () => {
    const { socket } = await openWithAShareRequestForAlex()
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
    const pending = status === 'ACTIVE' ? [shareRequest({ expiresAt: IN_A_WEEK })] : []
    const socket = serve(pending, watching(shown.before))
    const { user } = renderAppAt(PENDING_SHARE_REQUESTS)
    await user.click(await screen.findByRole('button', { name: /^Profile menu \(Sam\)/ }))
    const menu = within(screen.getByTestId('profile-menu'))
    await followingShareChanges(socket)
    expect(menu.queryAllByRole('button', { name: 'Alex' })).toHaveLength(shown.before)
    server.use(graphql.query('Me', answerWith({ me: watching(shown.after) })))

    const over = status === 'ENDED' ? HIDDEN_ONCE_OVER : {}
    socket.publish(
      'ProfileShareChanged',
      shareChanged(SHARE_REQUEST_ID, liveShare({ status, ...over })),
    )

    await waitFor(() =>
      expect(menu.queryAllByRole('button', { name: 'Alex' })).toHaveLength(shown.after),
    )
  })

  it('shouldCloseTheConfirmationAndSaySoWhenTheShareRequestIsAcceptedElsewhereMeanwhile', async () => {
    const { socket, user } = await openWithAShareRequestForAlex()
    await user.click(screen.getByRole('button', { name: "Decline Alex's Profile" }))

    socket.publish(
      'ProfileShareChanged',
      shareChanged(SHARE_REQUEST_ID, liveShare({ status: 'ACTIVE' })),
    )

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await noticed('That request is no longer pending.')
    expect(screen.getByRole('heading', { level: 1, name: 'Pending share requests' })).toHaveFocus()
  })

  it('shouldCloseTheDeclineConfirmationAndSaySoWhenTheShareRequestIsCanceledElsewhereMeanwhile', async () => {
    const { socket, user } = await openWithAShareRequestForAlex()
    await user.click(screen.getByRole('button', { name: "Decline Alex's Profile" }))

    socket.publish(
      'ProfileShareChanged',
      shareChanged(SHARE_REQUEST_ID, liveShare({ status: 'CANCELED', ...HIDDEN_ONCE_OVER })),
    )

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await noticed('That request is no longer pending.')
    expect(screen.getByRole('heading', { level: 1, name: 'Pending share requests' })).toHaveFocus()
  })

  it('shouldCloseTheConfirmationAndSaySoWhenTheServerRemovesTheShareRequestFromAListThatHasMoreThanItShows', async () => {
    const socket = serve()
    server.use(
      graphql.query(
        'PendingShareRequests',
        answerWith(firstOfMany([shareRequestForMara(), shareRequest()])),
      ),
    )
    const { user } = renderAppAt(PENDING_SHARE_REQUESTS)
    await user.click(await screen.findByRole('button', { name: "Decline Alex's Profile" }))
    await followingShareChanges(socket)

    socket.publish(
      'ProfileShareChanged',
      shareChanged(SHARE_REQUEST_ID, liveShare({ status: 'CANCELED', ...HIDDEN_ONCE_OVER })),
    )

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await noticed('That request is no longer pending.')
    expect(screen.getByRole('button', { name: "Accept Mara's Profile" })).toBeEnabled()
  })

  // The change can come before the page knows that the answer to its own decision is lost.
  it('shouldSettleALostAcceptWhenTheServerRemovesTheShareRequestFromAListThatHasMoreThanItShows', async () => {
    const socket = serve()
    const reads = { shareRequests: [shareRequestForMara(), shareRequest()] }
    const answer = deferred()
    server.use(
      graphql.query('PendingShareRequests', () =>
        HttpResponse.json({ data: firstOfMany(reads.shareRequests) }),
      ),
      graphql.mutation('AcceptProfileShare', async () => {
        reads.shareRequests = [shareRequestForMara()]
        await answer.promise
        return networkFailure()
      }),
    )
    const { user } = renderAppAt(PENDING_SHARE_REQUESTS)
    await screen.findByRole('button', { name: "Accept Alex's Profile" })
    await followingShareChanges(socket)
    await user.click(screen.getByRole('button', { name: "Accept Alex's Profile" }))
    socket.publish(
      'ProfileShareChanged',
      shareChanged(SHARE_REQUEST_ID, liveShare({ status: 'ACTIVE' })),
    )
    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: "Accept Alex's Profile" }),
      ).not.toBeInTheDocument(),
    )

    answer.resolve()

    await noticed('That request is no longer pending.')
    expect(screen.queryByText("Couldn't update sharing.")).not.toBeInTheDocument()
  })

  it('shouldMoveFocusToTheHeadingWhenTheShareRequestThePersonIsOnLeaves', async () => {
    const { socket } = await openWithAShareRequestForAlex()
    act(() => screen.getByRole('button', { name: "Accept Alex's Profile" }).focus())

    socket.publish(
      'ProfileShareChanged',
      shareChanged(SHARE_REQUEST_ID, liveShare({ status: 'ACTIVE' })),
    )

    await screen.findByText('No pending share requests.')
    await waitFor(() =>
      expect(
        screen.getByRole('heading', { level: 1, name: 'Pending share requests' }),
      ).toHaveFocus(),
    )
  })

  it('shouldListWhatItMissedWhenThePageBeforeItFollowedTheSameChanges', async () => {
    const socket = serve()
    const alex = shareRequest({ expiresAt: IN_A_WEEK })
    const missed = shareRequest({
      id: robin.id,
      profileId: 'robin',
      profile: requestedProfile({ id: 'robin', name: 'Robin' }),
      expiresAt: IN_A_WEEK,
    })
    // The request for Robin's Profile arrives between this page's first read and its subscription.
    const reads = answersInTurn(
      answerWith(shareRequestsData([alex])),
      answerWith(shareRequestsData([missed, alex])),
    )
    server.use(
      graphql.query('PendingShareRequests', reads.resolver),
      graphql.query('SharedWithHousehold', () => HttpResponse.json({ data: shareRequestsData() })),
      graphql.query('VisitorDevices', () => HttpResponse.json({ data: devicesData() })),
    )
    const { user } = renderAppAt(VISITORS)
    await screen.findByRole('heading', { level: 1, name: 'Shared with Smith Family' })
    await followingShareChanges(socket)

    await user.click(screen.getByRole('link', { name: 'Pending share requests' }))

    await waitFor(() =>
      expect(acceptButtonNames()).toEqual(["Accept Robin's Profile", "Accept Alex's Profile"]),
    )
  })

  it('shouldFollowAgainAndListWhatItMissedWhenTheServerEndsTheChangesWithAnOverflow', async () => {
    const { socket } = await openWithAShareRequestForAlex()
    const missed = shareRequest({
      id: robin.id,
      profileId: 'robin',
      profile: requestedProfile({ id: 'robin', name: 'Robin' }),
      expiresAt: IN_A_WEEK,
    })
    const alex = shareRequest({ expiresAt: IN_A_WEEK })
    const subscribes = () =>
      socket.state.subscribes.filter((name) => name === 'ProfileShareChanged').length
    const before = subscribes()
    server.use(
      // Only a read sent after the page has subscribed again lists what it missed.
      graphql.query('PendingShareRequests', () =>
        HttpResponse.json({
          data: shareRequestsData(subscribes() > before ? [missed, alex] : [alex]),
        }),
      ),
    )

    socket.reject('ProfileShareChanged', {
      message: 'Too many changes',
      extensions: { code: 'SUBSCRIPTION_OVERFLOW' },
    })

    await waitFor(
      () =>
        expect(acceptButtonNames()).toEqual(["Accept Robin's Profile", "Accept Alex's Profile"]),
      {
        timeout: SOCKET_RECONNECT_DEADLINE_MS,
      },
    )
    socket.publish(
      'ProfileShareChanged',
      shareChanged(SHARE_REQUEST_ID, liveShare({ status: 'ACTIVE' })),
    )
    await waitFor(() => expect(acceptButtonNames()).toEqual(["Accept Robin's Profile"]))
  })

  describe('while a read of the share requests is on its way', () => {
    const mara = shareRequest({
      id: 'mara',
      profileId: 'mara',
      expiresAt: IN_A_WEEK,
      profile: requestedProfile({ id: 'mara', name: 'Mara' }),
    })
    const leo = liveShare({
      id: 'leo',
      profileId: 'leo',
      profile: requestedProfile({ id: 'leo', name: 'Leo' }),
    })

    // The share requests the server holds; each read answers with them as they stood when it
    // arrived.
    async function openWithAReadOnItsWay() {
      const held = { shareRequests: [shareRequest({ expiresAt: IN_A_WEEK })] }
      const socket = serve()
      const reads = readsThatCanBeHeld(() => shareRequestsData(held.shareRequests))
      server.use(graphql.query('PendingShareRequests', reads.resolver))
      const { user } = renderAppAt(PENDING_SHARE_REQUESTS)
      await screen.findByRole('button', { name: "Accept Alex's Profile" })
      await followingShareChanges(socket)
      // Mara's share request shows that the held read has answered.
      held.shareRequests = [mara, ...held.shareRequests]
      const read = reads.holdNext()
      comeBackOnline()
      await read.arrived
      return { held, socket, release: read.release, user }
    }

    it('shouldKeepAShareRequestThatArrivedWhenAReadSentBeforeItAnswers', async () => {
      const { held, socket, release } = await openWithAReadOnItsWay()

      held.shareRequests = [leo, ...held.shareRequests]
      socket.publish('ProfileShareChanged', shareChanged(leo.id, leo))
      await screen.findByRole('button', { name: "Accept Leo's Profile" })
      release()

      await screen.findByRole('button', { name: "Accept Mara's Profile" })
      expect(acceptButtonNames()).toEqual([
        "Accept Leo's Profile",
        "Accept Mara's Profile",
        "Accept Alex's Profile",
      ])
    })

    it('shouldKeepAShareRequestThatArrivedAfterTheAdminReturnedWhenAReadSentBeforeTheyLeftAnswers', async () => {
      const { held, socket, release, user } = await openWithAReadOnItsWay()
      await leaveForHome(user, PENDING_SHARE_REQUESTS_PAGE)
      await returnThroughTheProfileMenu(user, PENDING_SHARE_REQUESTS_PAGE)
      await followingShareChanges(socket)

      held.shareRequests = [leo, ...held.shareRequests]
      socket.publish('ProfileShareChanged', shareChanged(leo.id, leo))
      // Every read after Leo's share request arrived fails, so the list comes from the held read's
      // answer.
      server.use(graphql.query('PendingShareRequests', () => HttpResponse.error()))
      release()

      await screen.findByRole('button', { name: "Accept Mara's Profile" })
      expect(acceptButtonNames()).toEqual([
        "Accept Leo's Profile",
        "Accept Mara's Profile",
        "Accept Alex's Profile",
      ])
    })

    it('shouldLeaveOutAShareRequestAcceptedElsewhereWhenAReadSentBeforeTheAcceptanceAnswers', async () => {
      const { held, socket, release } = await openWithAReadOnItsWay()

      held.shareRequests = [mara]
      socket.publish(
        'ProfileShareChanged',
        shareChanged(SHARE_REQUEST_ID, liveShare({ status: 'ACTIVE' })),
      )
      await waitFor(() =>
        expect(
          screen.queryByRole('button', { name: "Accept Alex's Profile" }),
        ).not.toBeInTheDocument(),
      )
      release()

      await screen.findByRole('button', { name: "Accept Mara's Profile" })
      expect(acceptButtonNames()).toEqual(["Accept Mara's Profile"])
    })
  })
})

function shareRequestForMara(): ShareRequestNode {
  const profile = requestedProfile({ id: 'mara', name: 'Mara' })
  return shareRequest({ id: 'share-request-for-mara', profileId: 'mara', profile })
}

/** The first page of a list that goes on. */
function firstOfMany(shareRequests: ShareRequestNode[]) {
  const data = shareRequestsData(shareRequests)
  data.householdShares.pageInfo.hasNextPage = true
  return data
}

// The confirmation holds a status of its own while a request is on its way, so the page's notice
// is the one status only once the confirmation has closed.
async function noticed(text: string) {
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(text))
}
