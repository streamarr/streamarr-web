import { act, screen, waitFor, within } from '@testing-library/react'
import { delay, graphql, HttpResponse, type GraphQLQuery } from 'msw'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type {
  ProfileShareStatus,
  ProfileSharesQuery,
  ProfileSharesQueryVariables,
} from '../graphql/generated/graphql'
import { deferred } from '../test/deferred'
import {
  answerDelivered,
  answersInTurn,
  answersThenHolds,
  answerWith,
  comeBackOnline,
  comeBackOnlineUntil,
  failsOnceThen,
  heldAnswer,
  networkFailure,
  readsThatCanBeHeld,
  refusedWith,
  SERVER_BUSY,
  serverBusy,
  serverFailure,
} from '../test/graphqlResponses'
import { focusesOf, leaveTheConfirmation, type WayOut } from '../test/focus'
import { serveGraphqlSocket } from '../test/graphqlSocket'
import { languageSettingsFixture } from '../test/languageFixtures'
import { HOUSEHOLD_ID, meFixture, PROFILE_ID, profileFixture } from '../test/meFixture'
import { share, sharesData, type ShareNode } from '../test/profileShareFixtures'
import { renderAppAt, renderWithProviders } from '../test/render'
import { leaveForHome, returnThroughTheProfileMenu, type SettingsPage } from '../test/returnVisits'
import { server } from '../test/server'
import {
  refusedShareCodeFixture,
  SHARE_CODE_REFUSED,
  SENT_SHARE_CODE,
  serveShareCodeQuestions,
  SHARE_CODE,
  shareCodeLookUpFixture,
  sharePreviewFixture,
} from '../test/shareCodeFixtures'
import { followingShareChanges, liveShare, shareChanged } from '../test/shareChangeFixtures'
import { SharingScreen as SharingOfProfile } from './SharingScreen'

const SHARING = '/settings/profile/sharing'
const SHARING_PAGE: SettingsPage = {
  area: 'Profile settings',
  section: 'Sharing',
  heading: 'Sharing your Profile',
}
const SHARE_ID = '77777777-7777-7777-7777-777777777777'
const CABIN_ID = '55555555-5555-5555-5555-555555555555'
const LAKE_HOUSE_ID = '66666666-6666-6666-6666-666666666666'
const SMITH_FAMILY = { id: HOUSEHOLD_ID, name: 'Smith Family', membership: true }
const CABIN = { id: CABIN_ID, name: 'Cabin', membership: false }
const DAY = 24 * 60 * 60 * 1000
// Local times, so that the page's dates read the same in every time zone.
const ENDED_AUG_20 = new Date(2026, 7, 20, 12).toISOString()
const ENDED_NOV_10 = new Date(2026, 10, 10, 12).toISOString()
const ANSWER_LOST =
  "We couldn't tell whether your request was sent. If it was, it is in the list below."
// Not the page's own sentence for a refused code, so the field can show only the server's words.
const REWORDED_CODE_REFUSAL = 'This share code has expired. Ask the Household for a new one.'

// The share that every Personal Profile has into its Account's own Household.
function membershipShare(): ShareNode {
  return share({
    id: '88888888-8888-8888-8888-888888888888',
    householdId: HOUSEHOLD_ID,
    status: 'ACTIVE',
    requiredByAccountMembership: true,
    household: { __typename: 'HouseholdSummary', id: HOUSEHOLD_ID, name: 'Smith Family' },
  })
}

// A share into Lake House, beside the share into Cabin.
function shareIntoAnotherHousehold(overrides: Partial<ShareNode> = {}): ShareNode {
  return share({
    id: '99999999-9999-9999-9999-999999999999',
    householdId: LAKE_HOUSE_ID,
    household: { __typename: 'HouseholdSummary', id: LAKE_HOUSE_ID, name: 'Lake House' },
    ...overrides,
  })
}

const OWN_PROFILE = {
  id: PROFILE_ID,
  name: 'Alex',
  own: true,
  watched: false,
  managed: true,
  belongsTo: null,
  householdId: HOUSEHOLD_ID,
  personal: true,
  restricted: false,
  lockedIn: null,
}

/** The page about the person's own Profile. */
function SharingScreen() {
  return (
    <SharingOfProfile
      profile={OWN_PROFILE}
      ownHousehold={{ id: HOUSEHOLD_ID, name: 'Smith Family' }}
      onRefused={() => undefined}
    />
  )
}

function me(usableHouseholds = [SMITH_FAMILY]) {
  return meFixture({ profiles: [profileFixture()], usableHouseholds })
}

const LIVE: readonly ProfileShareStatus[] = ['PENDING', 'ACTIVE']
const OVER: readonly ProfileShareStatus[] = [
  'DECLINED',
  'CANCELED',
  'EXPIRED',
  'INVALIDATED',
  'ENDED',
]
// The page size of the page's reads of shares.
const PAGE = 50

// Every status when the read asks for none, as the server answers.
function asksFor(statuses: ProfileSharesQueryVariables['statuses'], status: ProfileShareStatus) {
  const asked = [statuses].flat()
  return asked.length === 0 || asked.includes(status)
}

// A Profile's shares as the server lists them: in the statuses asked for, a page at a time.
function listedShares(shares: ShareNode[], variables: ProfileSharesQueryVariables) {
  expect(variables.profileId).toBe(PROFILE_ID)
  return sharesData(
    shares.filter((share) => asksFor(variables.statuses, share.status)).slice(0, PAGE),
  )
}

function serve(shares: ShareNode[] = [], account = me()) {
  const socket = serveGraphqlSocket()
  server.use(
    graphql.query('Me', () => HttpResponse.json({ data: { me: account } })),
    graphql.query('Libraries', () => HttpResponse.json({ data: { libraries: [] } })),
    graphql.query<ProfileSharesQuery, ProfileSharesQueryVariables>(
      'ProfileShares',
      ({ variables }) => HttpResponse.json({ data: listedShares(shares, variables) }),
    ),
  )
  serveShareCodeQuestions()
  return socket
}

/** The first page of a list that goes on. */
function firstOfMany(shares: ShareNode[]) {
  const data = sharesData(shares)
  data.profileShares.pageInfo.hasNextPage = true
  return data
}

// Answers each read of the shares with the next list or failure, and the last one from then on.
function serveInTurn(...reads: (ShareNode[] | (() => Response))[]) {
  serve([], me([SMITH_FAMILY, CABIN]))
  const handler = answersInTurn(
    ...reads.map((read) => (Array.isArray(read) ? answerWith(sharesData(read)) : read)),
  )
  server.use(graphql.query('ProfileShares', handler.resolver))
  return handler
}

// Answers the first read of the shares with `shares` and fails each read after it.
function serveOneReadThenFail(shares: ShareNode[]) {
  serve([], me([SMITH_FAMILY, CABIN]))
  const handler = answersInTurn(answerWith(sharesData(shares)), serverFailure)
  server.use(graphql.query('ProfileShares', handler.resolver))
}

// Answers the first read of the shares with `shares` and fails the second. Each read after it
// answers with `afterFailure`, the shares as they stand by then, which are `shares` unless given.
function serveSecondReadFailing(
  shares: ShareNode[],
  { afterFailure = shares }: { afterFailure?: ShareNode[] } = {},
) {
  serve([], me([SMITH_FAMILY, CABIN]))
  const handler = answersInTurn(
    answerWith(sharesData(shares)),
    serverFailure,
    answerWith(sharesData(afterFailure)),
  )
  server.use(graphql.query('ProfileShares', handler.resolver))
}

// The server's answer when it cannot decide whether the Account may read the shares.
function authorizationUnavailable(): Response {
  return HttpResponse.json({
    errors: [
      {
        message: 'Authorization is temporarily unavailable.',
        path: ['profileShares'],
        extensions: { code: 'AUTHORIZATION_UNAVAILABLE' },
      },
    ],
    data: null,
  })
}

// The shares the server holds, answered to each read in the statuses it asks for: a test changes
// them where the server would.
function serveHeldShares(shares: ShareNode[]) {
  const held = { shares, socket: serve() }
  server.use(
    graphql.query<ProfileSharesQuery, ProfileSharesQueryVariables>(
      'ProfileShares',
      ({ variables }) => HttpResponse.json({ data: listedShares(held.shares, variables) }),
    ),
  )
  return held
}

// A return goes through the Profile menu, which offers Profile settings only with a Profile
// selected, and through Languages, where Profile settings open. A selected Profile also opens the
// socket of live changes.
function serveReturnVisits(shares: ShareNode[]) {
  const account = meFixture({
    scope: 'profile',
    profiles: [profileFixture({ selected: true })],
    usableHouseholds: [SMITH_FAMILY, CABIN],
  })
  serve(shares, account)
  server.use(
    graphql.query('LanguageSettings', () =>
      HttpResponse.json({ data: languageSettingsFixture({ selectedId: PROFILE_ID }) }),
    ),
  )
}

function requested() {
  return {
    requestProfileShare: {
      __typename: 'RequestProfileSharePayload',
      share: { __typename: 'ProfileShare', id: SHARE_ID, status: 'PENDING' },
      userErrors: [],
    },
  }
}

async function openShareForm(user: ReturnType<typeof renderWithProviders>['user']) {
  await user.click(await screen.findByRole('button', { name: 'Share with another Household' }))
  return screen.getByRole('textbox', { name: 'Share code from the other Household' })
}

describe('Sharing', () => {
  it('shouldShowSharingAsASectionOfProfileSettingsWhenItsAddressOpens', async () => {
    serve()
    renderAppAt(SHARING)

    const menu = await screen.findByRole('navigation', { name: 'Profile settings' })
    expect(within(menu).getByRole('link', { name: 'Sharing' })).toHaveAttribute(
      'aria-current',
      'page',
    )
    expect(within(menu).getByRole('link', { name: 'Languages' })).not.toHaveAttribute(
      'aria-current',
    )
    expect(
      await within(screen.getByRole('region', { name: 'Sharing' })).findByRole('heading', {
        level: 1,
        name: 'Sharing your Profile',
      }),
    ).toBeVisible()
  })

  it('shouldSayTheProfileIsSharedNowhereElseAndOfferToShareIt', async () => {
    serve([membershipShare()])
    renderWithProviders(<SharingScreen />)

    const shared = await screen.findByRole('region', { name: 'Where your Profile is shared' })
    expect(
      within(shared).getByText("Your Profile isn't shared with another Household."),
    ).toBeVisible()
    expect(within(shared).queryByRole('listitem')).not.toBeInTheDocument()
    expect(within(shared).queryByText('Smith Family')).not.toBeInTheDocument()
    expect(
      within(shared).getByRole('button', { name: 'Share with another Household' }),
    ).toBeEnabled()
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    expect(screen.queryByRole('region', { name: /requests/i })).not.toBeInTheDocument()
  })

  it('shouldNameTheHouseholdByTheNameTheShareCarriesWhenTheAccountMayUseOnlyItsOwnHousehold', async () => {
    // The Account may use only its own Household, so the name can come from the share alone.
    serve([membershipShare(), share({ status: 'ACTIVE' })], me([SMITH_FAMILY]))
    renderWithProviders(<SharingScreen />)

    const card = await screen.findByRole('listitem')
    expect(within(card).getByText('CA', { exact: true })).toBeVisible()
    expect(within(card).getByText('Cabin', { exact: true })).toBeVisible()
    expect(within(card).getByRole('button', { name: 'Stop sharing with Cabin' })).toBeEnabled()
    expect(screen.getAllByRole('listitem')).toHaveLength(1)
  })

  it('shouldSayAnotherHouseholdWhenAShareCarriesNoHousehold', async () => {
    serve([share({ status: 'ACTIVE', household: null })])
    const { user } = renderWithProviders(<SharingScreen />)

    const row = await screen.findByRole('listitem')
    expect(row).toHaveTextContent('another Household')
    await user.click(
      within(row).getByRole('button', { name: 'Stop sharing with another Household' }),
    )

    expect(
      screen.getByRole('dialog', { name: 'Stop sharing your Profile with another Household?' }),
    ).toBeVisible()
  })

  it('shouldShowAShareRequestAsWaitingWithTheTimeItHasLeft', async () => {
    const inSixDays = new Date(Date.now() + 6 * DAY + DAY / 24).toISOString()
    serve([share({ expiresAt: inSixDays })])
    renderWithProviders(<SharingScreen />)

    const row = await screen.findByRole('listitem')
    expect(row).toHaveTextContent('Cabin')
    expect(within(row).getByText('Waiting for an admin of Cabin to accept')).toBeVisible()
    expect(within(row).getByText('Expires in 6 days')).toBeVisible()
    expect(within(row).getByRole('button', { name: 'Cancel request to Cabin' })).toBeEnabled()
  })

  it('shouldMoveAShareRequestToEarlierShareRequestsWhenItsTimeRunsOutWithThePageOpen', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true })
    onTestFinished(() => void vi.useRealTimers())
    serve([share({ expiresAt: new Date(Date.now() + DAY / 24).toISOString() })])
    const { user } = renderWithProviders(<SharingScreen />)
    await screen.findByRole('button', { name: 'Cancel request to Cabin' })

    await act(() => vi.advanceTimersByTimeAsync(DAY / 24))

    expect(
      await screen.findByText("Your Profile isn't shared with another Household."),
    ).toBeVisible()
    expect(
      screen.queryByRole('button', { name: 'Cancel request to Cabin' }),
    ).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Earlier share requests' }))
    expect(screen.getByRole('listitem')).toHaveTextContent('CabinExpired')
  })

  it('shouldKeepEarlierShareRequestsOutOfTheListUntilAsked', async () => {
    serve([
      share({ id: 'a', status: 'DECLINED' }),
      share({ id: 'b', status: 'EXPIRED' }),
      share({ id: 'c', status: 'CANCELED' }),
      share({ id: 'd', status: 'ENDED', endedAt: ENDED_AUG_20 }),
      share({ id: 'e', status: 'INVALIDATED', invalidationReason: 'Its requester left.' }),
    ])
    const { user } = renderWithProviders(<SharingScreen />)

    const earlier = await screen.findByRole('button', { name: 'Earlier share requests' })
    expect(earlier).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('listitem')).not.toBeInTheDocument()
    expect(screen.getByText("Your Profile isn't shared with another Household.")).toBeVisible()

    await user.click(earlier)

    expect(earlier).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getAllByRole('listitem').map((row) => row.textContent)).toEqual([
      'CabinDeclined',
      'CabinExpired',
      'CabinCanceled',
      'CabinShared until Aug 20, 2026',
      'CabinNo longer valid: Its requester left.',
    ])
    expect(screen.queryByRole('button', { name: /^Stop sharing|^Cancel request/ })).toBeNull()
  })

  it('shouldSayOnlyHowAShareEndedWhenTheServerGivesNoTimeOrReason', async () => {
    serve([
      share({ id: 'a', status: 'ENDED', endedAt: null }),
      share({ id: 'b', status: 'INVALIDATED', invalidationReason: null }),
    ])
    const { user } = renderWithProviders(<SharingScreen />)

    await user.click(await screen.findByRole('button', { name: 'Earlier share requests' }))

    expect(screen.getAllByRole('listitem').map((row) => row.textContent)).toEqual([
      'CabinNo longer shared',
      'CabinNo longer valid',
    ])
  })

  it('shouldListALiveShareWhenAPageOfEarlierSharesIsNewer', async () => {
    const earlier = Array.from({ length: PAGE }, (_, at) =>
      share({ id: `ended-${at}`, status: 'ENDED', endedAt: ENDED_AUG_20 }),
    )
    serve([...earlier, share({ status: 'ACTIVE' })])
    renderWithProviders(<SharingScreen />)

    expect(await screen.findByRole('button', { name: 'Stop sharing with Cabin' })).toBeEnabled()
  })

  it('shouldReadEarlierShareRequestsOnlyWhenThePersonOpensThem', async () => {
    const asked: ProfileSharesQueryVariables[] = []
    const shares = [share({ status: 'ACTIVE' }), share({ id: 'declined', status: 'DECLINED' })]
    serve()
    server.use(
      graphql.query<ProfileSharesQuery, ProfileSharesQueryVariables>(
        'ProfileShares',
        ({ variables }) => {
          asked.push(variables)
          return HttpResponse.json({ data: listedShares(shares, variables) })
        },
      ),
    )
    const { user } = renderWithProviders(<SharingScreen />)
    await screen.findByRole('button', { name: 'Stop sharing with Cabin' })
    expect(asked.map(({ statuses }) => statuses)).toEqual([LIVE])

    await user.click(screen.getByRole('button', { name: 'Earlier share requests' }))

    expect(await screen.findByText('Declined')).toBeVisible()
    expect(asked.map(({ statuses }) => statuses)).toEqual([LIVE, OVER])
  })

  it('shouldSayThereAreNoEarlierShareRequestsWhenThereAreNone', async () => {
    serve([share({ status: 'ACTIVE' })])
    const { user } = renderWithProviders(<SharingScreen />)

    await user.click(await screen.findByRole('button', { name: 'Earlier share requests' }))

    expect(await screen.findByText('No earlier share requests.')).toBeVisible()
  })

  it('shouldRetryEarlierShareRequestsInTheirPlaceWhenTheyFailToLoad', async () => {
    serve([share({ status: 'ACTIVE' })])
    const over = failsOnceThen(sharesData([share({ id: 'declined', status: 'DECLINED' })]))
    const live = sharesData([share({ status: 'ACTIVE' })])
    server.use(
      graphql.query<GraphQLQuery, ProfileSharesQueryVariables>('ProfileShares', ({ variables }) =>
        asksFor(variables.statuses, 'ACTIVE') ? HttpResponse.json({ data: live }) : over.resolver(),
      ),
    )
    const { user } = renderWithProviders(<SharingScreen />)
    await user.click(await screen.findByRole('button', { name: 'Earlier share requests' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't load earlier share requests.",
    )
    expect(screen.getByRole('button', { name: 'Stop sharing with Cabin' })).toBeEnabled()
    await user.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByText('Declined')).toBeVisible()
  })

  it('shouldOfferToRetryEarlierShareRequestsBesideAShareRequestWhoseTimeRanOutWhenTheirReadFails', async () => {
    const anHourAgo = new Date(Date.now() - DAY / 24).toISOString()
    // A list from before the share request ran out still shows it as pending.
    const live = sharesData([share({ expiresAt: anHourAgo })])
    const over = failsOnceThen(sharesData([share({ id: 'declined', status: 'DECLINED' })]))
    serve()
    server.use(
      graphql.query<GraphQLQuery, ProfileSharesQueryVariables>('ProfileShares', ({ variables }) =>
        asksFor(variables.statuses, 'PENDING')
          ? HttpResponse.json({ data: live })
          : over.resolver(),
      ),
    )
    const { user } = renderWithProviders(<SharingScreen />)
    await user.click(await screen.findByRole('button', { name: 'Earlier share requests' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't load earlier share requests.",
    )
    expect(screen.getAllByRole('listitem').map((row) => row.textContent)).toEqual(['CabinExpired'])
    await user.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByText('Declined')).toBeVisible()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shouldOfferToRetryEarlierShareRequestsAndKeepTheirRowsWhenTheirReadAfterACancelFails', async () => {
    const declined = share({ id: 'declined', status: 'DECLINED' })
    const held = serveHeldShares([share(), declined])
    const earlierReads = { count: 0 }
    server.use(
      graphql.query<ProfileSharesQuery, ProfileSharesQueryVariables>(
        'ProfileShares',
        ({ variables }) => {
          const earlier = asksFor(variables.statuses, 'CANCELED')
          if (earlier) earlierReads.count += 1
          // The read of the earlier ones after the cancel fails.
          if (earlier && earlierReads.count === 2) return serverFailure()
          return HttpResponse.json({ data: listedShares(held.shares, variables) })
        },
      ),
      graphql.mutation('CancelProfileShare', () => {
        held.shares = [declined, share({ status: 'CANCELED' })]
        return HttpResponse.json({ data: { cancelProfileShare: canceledPayload() } })
      }),
    )
    const { user } = renderWithProviders(<SharingScreen />)
    await user.click(await screen.findByRole('button', { name: 'Earlier share requests' }))
    await screen.findByText('Declined')

    await user.click(screen.getByRole('button', { name: 'Cancel request to Cabin' }))
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel request' }),
    )

    await noticed('Request to Cabin canceled.')
    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't load earlier share requests.",
    )
    expect(screen.getAllByRole('listitem').map((row) => row.textContent)).toEqual(['CabinDeclined'])
    await user.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByText('Canceled')).toBeVisible()
    expect(screen.getAllByRole('listitem').map((row) => row.textContent)).toEqual([
      'CabinDeclined',
      'CabinCanceled',
    ])
  })

  it('shouldSayWhatCancelingLosesBeforeItCancelsWhenThePersonCancelsAShareRequest', async () => {
    serveInTurn([share()])
    let canceled = false
    server.use(
      graphql.mutation('CancelProfileShare', () => {
        canceled = true
        return HttpResponse.json({ data: { cancelProfileShare: canceledPayload() } })
      }),
    )
    const { user } = renderWithProviders(<SharingScreen />)

    await user.click(await screen.findByRole('button', { name: 'Cancel request to Cabin' }))

    const dialog = screen.getByRole('dialog', { name: 'Cancel the request to Cabin?' })
    expect(dialog).toHaveTextContent(
      /^Cancel the request to Cabin\?To share your Profile there again, you need a new share code from Cabin\./,
    )
    expect(canceled).toBe(false)

    await user.click(within(dialog).getByRole('button', { name: 'Go back' }))

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(canceled).toBe(false)
  })

  // Cancel beside Cancel request would read as two ways to cancel.
  it('shouldOfferGoBackInPlaceOfCancelWhenThePersonConfirmsCancelingARequest', async () => {
    serveInTurn([share()])
    const { user } = renderWithProviders(<SharingScreen />)

    await user.click(await screen.findByRole('button', { name: 'Cancel request to Cabin' }))

    const dialog = screen.getByRole('dialog', { name: 'Cancel the request to Cabin?' })
    const goBack = within(dialog).getByRole('button', { name: 'Go back' })
    await waitFor(() => expect(goBack).toHaveFocus())
    expect(
      within(dialog)
        .getAllByRole('button')
        .map((button) => button.textContent),
    ).toEqual(['Go back', 'Cancel request'])
  })

  it.each<WayOut>(['Go back', 'Escape'])(
    'shouldReturnFocusToCancelRequestWhenThePersonLeavesItsConfirmation(%s)',
    async (way) => {
      serveInTurn([share()])
      const { user } = renderWithProviders(<SharingScreen />)
      const cancel = await screen.findByRole('button', { name: 'Cancel request to Cabin' })
      const heading = focusesOf(
        screen.getByRole('heading', { level: 1, name: 'Sharing your Profile' }),
      )

      await user.click(cancel)
      await leaveTheConfirmation(user, way)

      await waitFor(() => expect(cancel).toHaveFocus())
      expect(heading.count).toBe(0)
    },
  )

  it('shouldCancelTheShareRequestAndSaySoWhenThePersonConfirms', async () => {
    const shares = serveInTurn([share()], [])
    server.use(
      graphql.mutation('CancelProfileShare', ({ variables }) => {
        expect(variables).toEqual({ input: { shareId: SHARE_ID } })
        return HttpResponse.json({ data: { cancelProfileShare: canceledPayload() } })
      }),
    )
    const { user } = renderWithProviders(<SharingScreen />)

    await user.click(await screen.findByRole('button', { name: 'Cancel request to Cabin' }))
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel request' }),
    )

    await noticed('Request to Cabin canceled.')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    await waitFor(() => expect(shares.calls).toBe(2))
  })
  it('shouldMoveFocusToTheHeadingWhenTheCanceledShareRequestsButtonLeavesThePage', async () => {
    serveInTurn([share()], [])
    agreeToCancel()
    const { user } = renderWithProviders(<SharingScreen />)

    await user.click(await screen.findByRole('button', { name: 'Cancel request to Cabin' }))
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel request' }),
    )

    await noticed('Request to Cabin canceled.')
    expect(
      screen.queryByRole('button', { name: 'Cancel request to Cabin' }),
    ).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 1, name: 'Sharing your Profile' })).toHaveFocus()
  })

  it('shouldEmptyTheStatusAndKeepItInThePageWhenThePersonDismissesTheNotice', async () => {
    serveInTurn([share()], [])
    agreeToCancel()
    const { user } = renderWithProviders(<SharingScreen />)
    await user.click(await screen.findByRole('button', { name: 'Cancel request to Cabin' }))
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel request' }),
    )
    await noticed('Request to Cabin canceled.')

    await user.click(screen.getByRole('button', { name: 'Dismiss notification' }))

    // The next notice then changes the text of a status already in the page, so it is read.
    expect(screen.getByRole('status')).toBeEmptyDOMElement()
  })

  it('shouldMoveFocusToTheHeadingWhenThePersonDismissesTheNoticeFromTheKeyboard', async () => {
    serveInTurn([share()], [])
    agreeToCancel()
    const { user } = renderWithProviders(<SharingScreen />)
    await user.click(await screen.findByRole('button', { name: 'Cancel request to Cabin' }))
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel request' }),
    )
    await noticed('Request to Cabin canceled.')
    await user.tab()
    expect(screen.getByRole('button', { name: 'Dismiss notification' })).toHaveFocus()

    await user.keyboard('{Enter}')

    expect(screen.queryByRole('button', { name: 'Dismiss notification' })).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 1, name: 'Sharing your Profile' })).toHaveFocus()
  })

  it('shouldLeaveFocusOnTheBodyWhenThePageOpensWithoutANotice', async () => {
    serve([share()])
    renderWithProviders(<SharingScreen />)

    expect(await screen.findByRole('button', { name: /^Cancel request to/ })).toBeEnabled()
    expect(document.body).toHaveFocus()
  })

  it('shouldListAShareRequestThePersonCancelsUnderEarlierShareRequestsWhenTheyAreOpen', async () => {
    const held = serveHeldShares([share()])
    server.use(
      graphql.mutation('CancelProfileShare', () => {
        held.shares = [share({ status: 'CANCELED' })]
        return HttpResponse.json({ data: { cancelProfileShare: canceledPayload() } })
      }),
    )
    const { user } = renderWithProviders(<SharingScreen />)
    await user.click(await screen.findByRole('button', { name: 'Earlier share requests' }))
    await screen.findByText('No earlier share requests.')

    await user.click(screen.getByRole('button', { name: 'Cancel request to Cabin' }))
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel request' }),
    )

    await noticed('Request to Cabin canceled.')
    expect(screen.getAllByRole('listitem').map((row) => row.textContent)).toEqual(['CabinCanceled'])
  })

  it('shouldListAShareRequestThePersonCancelsUnderEarlierShareRequestsWhenTheirReadSentBeforeAnswersAfter', async () => {
    const held = serveHeldShares([share()])
    const earlierReads = readsThatCanBeHeld(() =>
      sharesData(held.shares.filter((listed) => OVER.includes(listed.status))),
    )
    const liveReads = { count: 0 }
    server.use(
      graphql.query<GraphQLQuery, ProfileSharesQueryVariables>('ProfileShares', ({ variables }) => {
        if (asksFor(variables.statuses, 'CANCELED')) return earlierReads.resolver()
        liveReads.count += 1
        return HttpResponse.json({ data: listedShares(held.shares, variables) })
      }),
      graphql.mutation('CancelProfileShare', () => {
        held.shares = [share({ status: 'CANCELED' })]
        return HttpResponse.json({ data: { cancelProfileShare: canceledPayload() } })
      }),
    )
    const { user } = renderWithProviders(<SharingScreen />)
    await screen.findByRole('button', { name: 'Cancel request to Cabin' })
    const earlierRead = earlierReads.holdNext()
    await user.click(screen.getByRole('button', { name: 'Earlier share requests' }))
    await earlierRead.arrived
    const liveReadsBeforeTheCancel = liveReads.count

    await user.click(screen.getByRole('button', { name: 'Cancel request to Cabin' }))
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel request' }),
    )
    // The page reads the live shares and the earlier ones again together after the cancel.
    await waitFor(() => expect(liveReads.count).toBeGreaterThan(liveReadsBeforeTheCancel))
    earlierRead.release()

    await noticed('Request to Cabin canceled.')
    expect(screen.getAllByRole('listitem').map((row) => row.textContent)).toEqual(['CabinCanceled'])
  })

  it('shouldKeepTheConfirmationOpenWithTheServersWordsAndReadTheSharesAgainWhenCancelingIsRefused', async () => {
    const shares = serveInTurn([share()], [share()])
    refuseToCancel()
    const { user } = renderWithProviders(<SharingScreen />)

    await user.click(await screen.findByRole('button', { name: 'Cancel request to Cabin' }))
    const dialog = screen.getByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: 'Cancel request' }))

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(SERVER_BUSY)
    await waitFor(() => expect(shares.calls).toBe(2))
    expect(within(dialog).getByRole('button', { name: 'Cancel request' })).toBeEnabled()
  })

  it('shouldCloseTheCancelConfirmationAndSaySoWhenTheSharesAreStillBeingReadAgain', async () => {
    const held = { shares: [share()] }
    serve([], me([SMITH_FAMILY, CABIN]))
    const reads = readsThatCanBeHeld(() => sharesData(held.shares))
    server.use(
      graphql.query('ProfileShares', reads.resolver),
      graphql.mutation('CancelProfileShare', () => {
        held.shares = []
        return HttpResponse.json({ data: { cancelProfileShare: canceledPayload() } })
      }),
    )
    const { user } = renderWithProviders(<SharingScreen />)
    await user.click(await screen.findByRole('button', { name: 'Cancel request to Cabin' }))
    const reread = reads.holdNext()

    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel request' }),
    )
    await reread.arrived

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await noticed('Request to Cabin canceled.')
    expect(
      screen.queryByRole('button', { name: 'Cancel request to Cabin' }),
    ).not.toBeInTheDocument()
    reread.release()
  })

  it.each<[ShareChange, ShareChange]>([
    ['Cancel request', 'Stop sharing'],
    ['Stop sharing', 'Cancel request'],
  ])(
    'shouldHoldBackConfirmingAnotherChangeWhenTheSharesAreStillBeingReadAgain(%s, then %s)',
    async (first, then) => {
      const change = SHARE_CHANGES[first]
      const next = SHARE_CHANGES[then]
      const lakeHouseId = '44444444-4444-4444-4444-444444444444'
      const lakeHouse = share({
        id: '77777777-7777-7777-7777-777777777778',
        householdId: lakeHouseId,
        status: next.status,
        household: { __typename: 'HouseholdSummary', id: lakeHouseId, name: 'Lake House' },
      })
      const held = { shares: [share({ status: change.status }), lakeHouse] }
      serve([], me([SMITH_FAMILY, CABIN]))
      const reads = readsThatCanBeHeld(() => sharesData(held.shares))
      server.use(
        graphql.query('ProfileShares', reads.resolver),
        graphql.mutation(change.mutation, () => {
          held.shares = [lakeHouse]
          return HttpResponse.json({ data: change.answer() })
        }),
      )
      const { user } = renderWithProviders(<SharingScreen />)
      await user.click(await screen.findByRole('button', { name: change.button('Cabin') }))
      const reread = reads.holdNext()
      await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: first }))
      await reread.arrived
      await noticed(change.notice)

      await user.click(screen.getByRole('button', { name: next.button('Lake House') }))
      const confirm = within(screen.getByRole('dialog')).getByRole('button', { name: then })
      expect(confirm).toBeDisabled()
      reread.release()
      await waitFor(() => expect(confirm).toBeEnabled())
    },
  )

  it.each<WayOut>(['Go back', 'Escape'])(
    'shouldReturnFocusToCancelRequestWhenThePersonLeavesARefusedConfirmationWhileTheSharesAreReadAgain(%s)',
    async (way) => {
      serve([], me([SMITH_FAMILY, CABIN]))
      const reads = readsThatCanBeHeld(() => sharesData([share()]))
      server.use(
        graphql.query('ProfileShares', reads.resolver),
        graphql.mutation('CancelProfileShare', serverBusy),
      )
      const { user } = renderWithProviders(<SharingScreen />)
      const cancel = await screen.findByRole('button', { name: 'Cancel request to Cabin' })
      await user.click(cancel)
      const dialog = screen.getByRole('dialog')
      const reread = reads.holdNext()
      await user.click(within(dialog).getByRole('button', { name: 'Cancel request' }))
      await reread.arrived
      expect(await within(dialog).findByRole('alert')).toHaveTextContent(SERVER_BUSY)

      await leaveTheConfirmation(user, way)

      await waitFor(() => expect(cancel).toHaveFocus())
      reread.release()
    },
  )

  it('shouldNotSayTheShareRequestWasCanceledWhenCancelingIsRefused', async () => {
    serveInTurn([share()])
    refuseToCancel()
    const { user } = renderWithProviders(<SharingScreen />)

    await user.click(await screen.findByRole('button', { name: 'Cancel request to Cabin' }))
    const dialog = screen.getByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: 'Cancel request' }))

    await within(dialog).findByRole('alert')
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: 'Cancel request' })).toBeEnabled(),
    )
    // The confirmation has a status of its own; the page's notice is the one outside it.
    const notice = screen.getAllByRole('status').find((status) => !dialog.contains(status))
    expect(notice).toBeEmptyDOMElement()
  })

  it('shouldSayTheShareRequestWasCanceledWhenReadingTheSharesAgainFails', async () => {
    serveOneReadThenFail([share()])
    server.use(
      graphql.mutation('CancelProfileShare', () =>
        HttpResponse.json({ data: { cancelProfileShare: canceledPayload() } }),
      ),
    )
    const { user } = renderWithProviders(<SharingScreen />)

    await user.click(await screen.findByRole('button', { name: 'Cancel request to Cabin' }))
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel request' }),
    )

    await noticed('Request to Cabin canceled.')
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load sharing.")
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled()
    expect(
      screen.queryByRole('button', { name: 'Cancel request to Cabin' }),
    ).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 1, name: 'Sharing your Profile' })).toHaveFocus()
  })

  it('shouldShowTheServersWordsAgainWhenRetryBringsTheSharesBackAfterARefusedCancel', async () => {
    serveSecondReadFailing([share()])
    refuseToCancel()
    const { user } = renderWithProviders(<SharingScreen />)

    await user.click(await screen.findByRole('button', { name: 'Cancel request to Cabin' }))
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel request' }),
    )
    expect(await screen.findByText("Couldn't load sharing.")).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Retry' }))

    const dialog = await screen.findByRole('dialog', { name: 'Cancel the request to Cabin?' })
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: 'Cancel request' })).toBeEnabled(),
    )
    expect(screen.getByRole('alert')).toHaveTextContent(SERVER_BUSY)
  })

  it('shouldTakeTheServersWordsAwayWhenTheNextCancelIsTaken', async () => {
    serveInTurn([share()], [share()], [])
    refuseToCancel()
    const { user } = renderWithProviders(<SharingScreen />)
    await user.click(await screen.findByRole('button', { name: 'Cancel request to Cabin' }))
    const dialog = screen.getByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: 'Cancel request' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(SERVER_BUSY)
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: 'Cancel request' })).toBeEnabled(),
    )

    server.use(
      graphql.mutation('CancelProfileShare', () =>
        HttpResponse.json({ data: { cancelProfileShare: canceledPayload() } }),
      ),
    )
    await user.click(within(dialog).getByRole('button', { name: 'Cancel request' }))

    await noticed('Request to Cabin canceled.')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shouldOpenTheConfirmationWithoutAnEarlierRefusalWhenThePersonAsksToEndAShare', async () => {
    const elsewhere = shareIntoAnotherHousehold({ status: 'ACTIVE' })
    serveInTurn([share(), elsewhere])
    refuseToCancel()
    const { user } = renderWithProviders(<SharingScreen />)
    await user.click(await screen.findByRole('button', { name: 'Cancel request to Cabin' }))
    const dialog = screen.getByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: 'Cancel request' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(SERVER_BUSY)
    await user.click(within(dialog).getByRole('button', { name: 'Go back' }))
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Stop sharing with Lake House' })).toBeEnabled(),
    )

    await user.click(screen.getByRole('button', { name: 'Stop sharing with Lake House' }))

    expect(
      screen.getByRole('dialog', { name: 'Stop sharing your Profile with Lake House?' }),
    ).toBeVisible()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shouldSayWhatEndsBeforeItEndsAShare', async () => {
    serveInTurn([share({ status: 'ACTIVE' })])
    let ended = false
    server.use(
      graphql.mutation('EndProfileShare', () => {
        ended = true
        return HttpResponse.json({ data: { endProfileShare: endedPayload() } })
      }),
    )
    const { user } = renderWithProviders(<SharingScreen />)

    await user.click(await screen.findByRole('button', { name: 'Stop sharing with Cabin' }))

    const dialog = screen.getByRole('dialog', { name: 'Stop sharing your Profile with Cabin?' })
    expect(dialog).toHaveTextContent(
      'Your Profile stops being available in Cabin. The TVs you linked there are unlinked, and your sessions there return to Smith Family. To share your Profile with Cabin again, get a new share code from Cabin and send a new request. An admin of Cabin must accept it.',
    )
    expect(ended).toBe(false)

    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(ended).toBe(false)
  })

  it.each<WayOut>(['Cancel', 'Escape'])(
    'shouldReturnFocusToEndShareWhenThePersonLeavesItsConfirmation(%s)',
    async (way) => {
      serveInTurn([share({ status: 'ACTIVE' })])
      const { user } = renderWithProviders(<SharingScreen />)
      const end = await screen.findByRole('button', { name: 'Stop sharing with Cabin' })
      const heading = focusesOf(
        screen.getByRole('heading', { level: 1, name: 'Sharing your Profile' }),
      )

      await user.click(end)
      await leaveTheConfirmation(user, way)

      await waitFor(() => expect(end).toHaveFocus())
      expect(heading.count).toBe(0)
    },
  )

  it('shouldEndTheShareAndSaySoWhenThePersonConfirms', async () => {
    const shares = serveInTurn([share({ status: 'ACTIVE' })], [])
    server.use(
      graphql.mutation('EndProfileShare', ({ variables }) => {
        expect(variables).toEqual({ input: { shareId: SHARE_ID } })
        return HttpResponse.json({ data: { endProfileShare: endedPayload() } })
      }),
    )
    const { user } = renderWithProviders(<SharingScreen />)

    await user.click(await screen.findByRole('button', { name: 'Stop sharing with Cabin' }))
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Stop sharing' }),
    )

    await noticed('You stopped sharing your Profile with Cabin.')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(shares.calls).toBe(2)
    expect(screen.getByRole('heading', { level: 1, name: 'Sharing your Profile' })).toHaveFocus()
  })

  it('shouldSayTheShareEndedWhenReadingTheSharesAgainFails', async () => {
    serveOneReadThenFail([share({ status: 'ACTIVE' })])
    server.use(
      graphql.mutation('EndProfileShare', () =>
        HttpResponse.json({ data: { endProfileShare: endedPayload() } }),
      ),
    )
    const { user } = renderWithProviders(<SharingScreen />)

    await user.click(await screen.findByRole('button', { name: 'Stop sharing with Cabin' }))
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Stop sharing' }),
    )

    await noticed('You stopped sharing your Profile with Cabin.')
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load sharing.")
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('shouldListAShareThePersonEndsUnderEarlierShareRequestsWhenTheyAreOpen', async () => {
    const held = serveHeldShares([share({ status: 'ACTIVE' })])
    server.use(
      graphql.mutation('EndProfileShare', () => {
        held.shares = [share({ status: 'ENDED', endedAt: ENDED_NOV_10 })]
        return HttpResponse.json({ data: { endProfileShare: endedPayload() } })
      }),
    )
    const { user } = renderWithProviders(<SharingScreen />)
    await user.click(await screen.findByRole('button', { name: 'Earlier share requests' }))
    await screen.findByText('No earlier share requests.')

    await user.click(screen.getByRole('button', { name: 'Stop sharing with Cabin' }))
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Stop sharing' }),
    )

    await noticed('You stopped sharing your Profile with Cabin.')
    expect(screen.getAllByRole('listitem').map((row) => row.textContent)).toEqual([
      'CabinShared until Nov 10, 2026',
    ])
  })

  it('shouldKeepTheConfirmationOpenWithTheServersWordsWhenEndingIsRefused', async () => {
    serveInTurn([share({ status: 'ACTIVE' })])
    server.use(
      graphql.mutation('EndProfileShare', () =>
        HttpResponse.json({
          errors: [{ message: 'forbidden', extensions: { code: 'FORBIDDEN' } }],
        }),
      ),
    )
    const { user } = renderWithProviders(<SharingScreen />)

    await user.click(await screen.findByRole('button', { name: 'Stop sharing with Cabin' }))
    const dialog = screen.getByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: 'Stop sharing' }))

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/^forbidden$/)
    expect(within(dialog).getByRole('button', { name: 'Stop sharing' })).toBeEnabled()
  })

  it('shouldNotSayTheShareRequestWasCanceledWhenTheAnswerSaysNothingOfTheCancel', async () => {
    serve([share()])
    server.use(
      graphql.mutation('CancelProfileShare', () =>
        HttpResponse.json({ data: { cancelProfileShare: null } }),
      ),
    )
    const { user } = renderWithProviders(<SharingScreen />)

    await user.click(await screen.findByRole('button', { name: 'Cancel request to Cabin' }))
    const dialog = screen.getByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: 'Cancel request' }))

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      /^Couldn't update sharing\.$/,
    )
    expect(screen.queryByText('Request to Cabin canceled.')).not.toBeInTheDocument()
  })

  it.each([
    {
      change: 'end of a share',
      status: 'ACTIVE',
      mutation: 'EndProfileShare',
      action: 'Stop sharing with Cabin',
      confirm: 'Stop sharing',
      notice: 'Your Profile is no longer shared with Cabin.',
    },
    {
      change: 'cancel of a request',
      status: 'PENDING',
      mutation: 'CancelProfileShare',
      action: 'Cancel request to Cabin',
      confirm: 'Cancel request',
      notice: 'The request to Cabin is no longer pending.',
    },
  ] as const)(
    'shouldSayHowTheShareStandsWhenTheServerTookThe($change)ButItsAnswerIsLost',
    async ({ status, mutation, action, confirm, notice }) => {
      const shares = [share({ status })]
      serve(shares)
      server.use(
        graphql.mutation(mutation, () => {
          shares.splice(0)
          return networkFailure()
        }),
      )
      const { user } = renderWithProviders(<SharingScreen />)

      await user.click(await screen.findByRole('button', { name: action }))
      await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: confirm }))

      expect(await screen.findByText(notice)).toBeVisible()
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(screen.getByText("Your Profile isn't shared with another Household.")).toBeVisible()
      expect(screen.getByRole('heading', { level: 1, name: 'Sharing your Profile' })).toHaveFocus()
    },
  )

  it('shouldNotSayTheShareEndedWhenTheAnswerSaysNothingOfTheEnd', async () => {
    serve([share({ status: 'ACTIVE' })])
    server.use(
      graphql.mutation('EndProfileShare', () =>
        HttpResponse.json({ data: { endProfileShare: null } }),
      ),
    )
    const { user } = renderWithProviders(<SharingScreen />)

    await user.click(await screen.findByRole('button', { name: 'Stop sharing with Cabin' }))
    const dialog = screen.getByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: 'Stop sharing' }))

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      /^Couldn't update sharing\.$/,
    )
    expect(
      screen.queryByText('You stopped sharing your Profile with Cabin.'),
    ).not.toBeInTheDocument()
  })

  it('shouldReopenTheConfirmationWithTheServersWordsWhenRetryBringsTheSharesBackAfterARefusedEnd', async () => {
    serveSecondReadFailing([share({ status: 'ACTIVE' })])
    refuseToEnd()
    const { user } = renderWithProviders(<SharingScreen />)

    await user.click(await screen.findByRole('button', { name: 'Stop sharing with Cabin' }))
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Stop sharing' }),
    )
    expect(await screen.findByText("Couldn't load sharing.")).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Retry' }))

    const dialog = await screen.findByRole('dialog', {
      name: 'Stop sharing your Profile with Cabin?',
    })
    expect(within(dialog).getByRole('alert')).toHaveTextContent(SERVER_BUSY)
    expect(within(dialog).getByRole('button', { name: 'Stop sharing' })).toBeEnabled()
  })

  it('shouldReturnFocusToTheShareWhenThePersonClosesAConfirmationThatRetryBroughtBack', async () => {
    serveSecondReadFailing([share({ status: 'ACTIVE' })])
    refuseToEnd()
    const { user } = renderWithProviders(<SharingScreen />)
    await user.click(await screen.findByRole('button', { name: 'Stop sharing with Cabin' }))
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Stop sharing' }),
    )
    expect(await screen.findByText("Couldn't load sharing.")).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    const dialog = await screen.findByRole('dialog', {
      name: 'Stop sharing your Profile with Cabin?',
    })

    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Stop sharing with Cabin' })).toHaveFocus()
  })

  it('shouldMoveFocusToTheSharesHeadingWhenThePersonClosesAConfirmationThatRetryBroughtBackAfterTheShareEnded', async () => {
    serveSecondReadFailing([share({ status: 'ACTIVE' })], {
      afterFailure: [share({ status: 'ENDED', endedAt: '2026-11-01T12:00:00Z' })],
    })
    refuseToEnd()
    const { user } = renderWithProviders(<SharingScreen />)
    await user.click(await screen.findByRole('button', { name: 'Stop sharing with Cabin' }))
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Stop sharing' }),
    )
    expect(await screen.findByText("Couldn't load sharing.")).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    const dialog = await screen.findByRole('dialog', {
      name: 'Stop sharing your Profile with Cabin?',
    })

    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(
      screen.getByRole('heading', { level: 2, name: 'Where your Profile is shared' }),
    ).toHaveFocus()
  })

  it('shouldMoveFocusToTheSharesHeadingWhenThePersonClosesTheConfirmationAfterTheShareEnded', async () => {
    serveInTurn(
      [share({ status: 'ACTIVE' })],
      [share({ status: 'ENDED', endedAt: '2026-11-01T12:00:00Z' })],
    )
    refuseToEnd()
    const { user } = renderWithProviders(<SharingScreen />)
    await user.click(await screen.findByRole('button', { name: 'Stop sharing with Cabin' }))
    const dialog = screen.getByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: 'Stop sharing' }))
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeEnabled(),
    )

    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(
      screen.getByRole('heading', { level: 2, name: 'Where your Profile is shared' }),
    ).toHaveFocus()
  })

  it('shouldTakeTheServersWordsAwayWhenThePersonClosesTheConfirmation', async () => {
    serveInTurn([share({ status: 'ACTIVE' })])
    refuseToEnd()
    const { user } = renderWithProviders(<SharingScreen />)
    await user.click(await screen.findByRole('button', { name: 'Stop sharing with Cabin' }))
    const dialog = screen.getByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: 'Stop sharing' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(SERVER_BUSY)
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeEnabled(),
    )

    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shouldKeepTheListAndSaySharingCouldNotLoadWhenTheSharesCannotBeReadAfterAShareRequestIsCanceled', async () => {
    serveInTurn([share(), shareIntoAnotherHousehold({ status: 'ACTIVE' })], serverFailure)
    server.use(
      graphql.mutation('CancelProfileShare', () =>
        HttpResponse.json({ data: { cancelProfileShare: canceledPayload() } }),
      ),
    )
    const { user } = renderWithProviders(<SharingScreen />)

    await user.click(await screen.findByRole('button', { name: 'Cancel request to Cabin' }))
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel request' }),
    )

    await noticed('Request to Cabin canceled.')
    const sharing = screen.getByRole('region', { name: 'Where your Profile is shared' })
    expect(within(sharing).getByRole('alert')).toHaveTextContent(/^Couldn't load sharing\.$/)
    expect(within(sharing).getByRole('button', { name: 'Retry' })).toBeEnabled()
    expect(
      within(sharing).getByRole('button', { name: 'Stop sharing with Lake House' }),
    ).toBeVisible()
  })

  it('shouldKeepTheListAndSaySharingCouldNotLoadWhenTheSharesCannotBeReadAfterAShareEnds', async () => {
    serveInTurn([share({ status: 'ACTIVE' }), shareIntoAnotherHousehold()], serverFailure)
    server.use(
      graphql.mutation('EndProfileShare', () =>
        HttpResponse.json({ data: { endProfileShare: endedPayload() } }),
      ),
    )
    const { user } = renderWithProviders(<SharingScreen />)

    await user.click(await screen.findByRole('button', { name: 'Stop sharing with Cabin' }))
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Stop sharing' }),
    )

    await noticed('You stopped sharing your Profile with Cabin.')
    const sharing = screen.getByRole('region', { name: 'Where your Profile is shared' })
    expect(within(sharing).getByRole('alert')).toHaveTextContent(/^Couldn't load sharing\.$/)
    expect(within(sharing).getByRole('button', { name: 'Retry' })).toBeEnabled()
    expect(
      within(sharing).getByRole('button', { name: 'Cancel request to Lake House' }),
    ).toBeVisible()
  })

  it('shouldShowTheServersWordsWhenTheSharesCannotBeReadAfterAChange', async () => {
    serveInTurn([share()], authorizationUnavailable)
    server.use(
      graphql.mutation('CancelProfileShare', () =>
        HttpResponse.json({ data: { cancelProfileShare: canceledPayload() } }),
      ),
    )
    const { user } = renderWithProviders(<SharingScreen />)

    await user.click(await screen.findByRole('button', { name: 'Cancel request to Cabin' }))
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel request' }),
    )

    await noticed('Request to Cabin canceled.')
    expect(
      within(screen.getByRole('region', { name: 'Where your Profile is shared' })).getByRole(
        'alert',
      ),
    ).toHaveTextContent(/^Authorization is temporarily unavailable\.$/)
  })

  it('shouldShowTheListReadAgainAndDropTheFailureWhenRetrySucceeds', async () => {
    const shares = serveInTurn([share()], serverFailure, [])
    server.use(
      graphql.mutation('CancelProfileShare', () =>
        HttpResponse.json({ data: { cancelProfileShare: canceledPayload() } }),
      ),
    )
    const { user } = renderWithProviders(<SharingScreen />)
    await user.click(await screen.findByRole('button', { name: 'Cancel request to Cabin' }))
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel request' }),
    )
    await noticed('Request to Cabin canceled.')
    const sharing = screen.getByRole('region', { name: 'Where your Profile is shared' })

    await user.click(within(sharing).getByRole('button', { name: 'Retry' }))

    expect(
      await within(sharing).findByText("Your Profile isn't shared with another Household."),
    ).toBeVisible()
    expect(within(sharing).queryByRole('alert')).not.toBeInTheDocument()
    expect(within(sharing).queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
    expect(shares.calls).toBe(3)
  })

  it('shouldOpenTheShareFormInPlaceWhenThePersonAsksToShare', async () => {
    serve()
    const { user } = renderWithProviders(<SharingScreen />)

    const field = await openShareForm(user)

    expect(field).toHaveFocus()
    expect(field).not.toHaveAccessibleDescription()
    expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: 'Share with another Household' })).toBeNull()

    await user.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Share with another Household' })).toHaveFocus()
  })

  it.each(['the Smiths', 'BCDF-GHJ', 'BCDF-GHJ1', CABIN_ID])(
    'shouldSayACodeIsEightLettersWithoutAskingTheServerWhenTheTextCannotBeOne(%j)',
    async (text) => {
      serve()
      const asked = serveShareCodeQuestions()
      const { user } = renderWithProviders(<SharingScreen />)

      const field = await openShareForm(user)
      await user.type(field, text)
      await user.click(screen.getByRole('button', { name: 'Continue' }))

      expect(field).toBeInvalid()
      expect(field).toHaveAccessibleDescription(
        expect.stringContaining('A share code is 8 letters, like BCDF-GHJK.'),
      )
      expect(field).toHaveValue(text)
      expect(asked.lookUps).toEqual([])
    },
  )

  it('shouldLookTheCodeUpOnceAndReviewTheShareRequestWhenTheCodeWorks', async () => {
    serve()
    const asked = serveShareCodeQuestions()
    const { user } = renderWithProviders(<SharingScreen />)

    await user.type(await openShareForm(user), ' bcdf ghjk ')
    await user.click(screen.getByRole('button', { name: 'Continue' }))

    const question = await screen.findByRole('heading', { name: 'Share your Profile with Cabin?' })
    await waitFor(() => expect(question).toHaveFocus())
    expect(screen.getByText('An admin of Cabin must accept it. The code works once.')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Share Profile' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: 'Back' })).not.toBeInTheDocument()
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    expect(asked.lookUps).toEqual([{ input: { code: SENT_SHARE_CODE } }])
    expect(asked.previews).toEqual([{ profileId: PROFILE_ID, shareCode: SENT_SHARE_CODE }])
  })

  it('shouldAskOnlyForThePreviewAgainWhenThePreviewFailedAndThePersonContinues', async () => {
    serve()
    const asked = serveShareCodeQuestions()
    const preview = failsOnceThen(sharePreviewFixture())
    server.use(graphql.query('ProfileSharePreview', preview.resolver))
    const { user } = renderWithProviders(<SharingScreen />)
    await user.type(await openShareForm(user), SHARE_CODE)

    await user.click(screen.getByRole('button', { name: 'Continue' }))
    expect(await screen.findByRole('alert')).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Continue' }))

    expect(
      await screen.findByRole('heading', { name: 'Share your Profile with Cabin?' }),
    ).toBeVisible()
    expect(asked.lookUps).toHaveLength(1)
    expect(preview.calls).toBe(2)
  })

  it('shouldLookTheCodeUpAgainWhenThePersonChangesIt', async () => {
    serve()
    const asked = serveShareCodeQuestions()
    server.use(graphql.query('ProfileSharePreview', failsOnceThen(sharePreviewFixture()).resolver))
    const { user } = renderWithProviders(<SharingScreen />)
    const field = await openShareForm(user)
    await user.type(field, SHARE_CODE)
    await user.click(screen.getByRole('button', { name: 'Continue' }))
    await screen.findByRole('alert')

    await user.clear(field)
    await user.type(field, 'BCDF-GHJL')
    await user.click(screen.getByRole('button', { name: 'Continue' }))

    expect(
      await screen.findByRole('heading', { name: 'Share your Profile with Cabin?' }),
    ).toBeVisible()
    expect(asked.lookUps).toEqual([
      { input: { code: SENT_SHARE_CODE } },
      { input: { code: 'BCDFGHJL' } },
    ])
  })

  it('shouldLookTheCodeUpAgainWhenThePersonContinuesWithACodeThatSendingFoundNoLongerWorks', async () => {
    serve()
    const asked = serveShareCodeQuestions()
    server.use(
      graphql.mutation('RequestProfileShare', () =>
        HttpResponse.json({
          data: shareRequestRefused('ShareCodeRefusedError', 'That share code does not work.'),
        }),
      ),
    )
    const { user } = renderWithProviders(<SharingScreen />)
    await user.type(await openShareForm(user), `${SHARE_CODE}{Enter}`)
    await user.click(await screen.findByRole('button', { name: 'Share Profile' }))
    const field = await screen.findByRole('textbox', {
      name: 'Share code from the other Household',
    })
    await waitFor(() => expect(field).toBeInvalid())

    await user.click(screen.getByRole('button', { name: 'Continue' }))

    await waitFor(() => expect(asked.lookUps).toHaveLength(2))
    expect(asked.lookUps).toEqual([
      { input: { code: SENT_SHARE_CODE } },
      { input: { code: SENT_SHARE_CODE } },
    ])
  })

  it('shouldContinueWhenEnterIsPressedInTheField', async () => {
    serve()
    const { user } = renderWithProviders(<SharingScreen />)

    await user.type(await openShareForm(user), `${SHARE_CODE}{Enter}`)

    expect(
      await screen.findByRole('heading', { name: 'Share your Profile with Cabin?' }),
    ).toBeVisible()
  })

  it('shouldAnnounceTheFieldsErrorWhenEnterIsPressedInTheField', async () => {
    serve()
    const { user } = renderWithProviders(<SharingScreen />)
    const field = await openShareForm(user)

    await user.type(field, 'hello{Enter}')

    await waitFor(() => expect(field).toBeInvalid())
    expect(field).toHaveFocus()
    expectOnlyTheFieldsErrorAnnounced(field, 'A share code is 8 letters, like BCDF-GHJK.')
  })

  it('shouldAnnounceTheFieldsErrorAgainWhenEnterIsPressedAgainWithTheSameText', async () => {
    serve()
    const { user } = renderWithProviders(<SharingScreen />)
    const field = await openShareForm(user)
    await user.type(field, 'hello{Enter}')
    const first = within(await screen.findByRole('alert')).getByText(/^A share code is 8 letters/)

    await user.keyboard('{Enter}')

    // The same words, written anew, so a screen reader says them again.
    await waitFor(() =>
      expect(within(screen.getByRole('alert')).getByText(/^A share code is 8 letters/)).not.toBe(
        first,
      ),
    )
  })

  it('shouldMoveFocusFromTheFieldToTheReviewWithoutThePageHeadingWhenEnterIsPressed', async () => {
    serve()
    const { user } = renderWithProviders(<SharingScreen />)
    const field = await openShareForm(user)
    const heading = focusesOf(
      screen.getByRole('heading', { level: 1, name: 'Sharing your Profile' }),
    )

    await user.type(field, `${SHARE_CODE}{Enter}`)

    const question = await screen.findByRole('heading', { name: 'Share your Profile with Cabin?' })
    await waitFor(() => expect(question).toHaveFocus())
    expect(heading.count).toBe(0)
  })

  it('shouldTakeTheCodeOutOfALinkPastedIntoTheField', async () => {
    serve()
    const asked = serveShareCodeQuestions()
    const { user } = renderWithProviders(<SharingScreen />)

    await user.click(await openShareForm(user))
    await user.paste(`https://streamarr.example/settings/profile/sharing?code=${SHARE_CODE}`)
    await user.click(screen.getByRole('button', { name: 'Continue' }))

    expect(
      await screen.findByRole('heading', { name: 'Share your Profile with Cabin?' }),
    ).toBeVisible()
    expect(asked.lookUps).toEqual([{ input: { code: SENT_SHARE_CODE } }])
  })

  it('shouldSayTheShareRequestWasSentWhenReadingTheSharesAgainFails', async () => {
    serveOneReadThenFail([])
    server.use(
      graphql.mutation('RequestProfileShare', () => HttpResponse.json({ data: requested() })),
    )
    const { user } = renderWithProviders(<SharingScreen />)

    await user.type(await openShareForm(user), `${SHARE_CODE}{Enter}`)
    await user.click(await screen.findByRole('button', { name: 'Share Profile' }))

    await noticed('Request sent to Cabin for an admin to review.')
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load sharing.")
    expect(
      screen.queryByRole('heading', { name: 'Share your Profile with Cabin?' }),
    ).not.toBeInTheDocument()
  })

  it('shouldMoveFocusToTheHeadingAgainWhenASecondShareRequestBringsTheSameNotice', async () => {
    serve([share()])
    server.use(
      graphql.mutation('RequestProfileShare', () => HttpResponse.json({ data: requested() })),
    )
    const { user } = renderWithProviders(<SharingScreen />)
    await user.type(await openShareForm(user), `${SHARE_CODE}{Enter}`)
    await user.click(await screen.findByRole('button', { name: 'Share Profile' }))
    await noticed('Request sent to Cabin for an admin to review.')
    const field = await openShareForm(user)
    expect(field).toHaveFocus()

    await user.type(field, `${SHARE_CODE}{Enter}`)
    await user.click(await screen.findByRole('button', { name: 'Share Profile' }))

    await waitFor(() =>
      expect(
        screen.queryByRole('heading', { name: 'Share your Profile with Cabin?' }),
      ).not.toBeInTheDocument(),
    )
    expect(screen.getByRole('heading', { level: 1, name: 'Sharing your Profile' })).toHaveFocus()
  })

  it('shouldWriteTheNoticeAnewWhenASecondShareRequestBringsTheSameWords', async () => {
    serve([share()])
    server.use(
      graphql.mutation('RequestProfileShare', () => HttpResponse.json({ data: requested() })),
    )
    const { user } = renderWithProviders(<SharingScreen />)
    await user.type(await openShareForm(user), `${SHARE_CODE}{Enter}`)
    await user.click(await screen.findByRole('button', { name: 'Share Profile' }))
    await noticed('Request sent to Cabin for an admin to review.')
    const status = screen.getByRole('status')
    const first = within(status).getByText('Request sent to Cabin for an admin to review.')

    await user.type(await openShareForm(user), `${SHARE_CODE}{Enter}`)
    await user.click(await screen.findByRole('button', { name: 'Share Profile' }))

    // The same words, written anew, so a screen reader reads them again.
    await waitFor(() =>
      expect(within(status).getByText('Request sent to Cabin for an admin to review.')).not.toBe(
        first,
      ),
    )
  })

  it('shouldSayWhyInTheServersWordsAndKeepTheCodeWhenTheServerRefusesIt', async () => {
    serve()
    const asked = serveShareCodeQuestions({
      lookUp: refusedShareCodeFixture({ message: REWORDED_CODE_REFUSAL }),
    })
    const { user } = renderWithProviders(<SharingScreen />)

    const field = await openShareForm(user)
    await user.type(field, SHARE_CODE)
    await user.click(screen.getByRole('button', { name: 'Continue' }))

    await waitFor(() => expect(field).toBeInvalid())
    expect(field).toHaveAccessibleDescription(expect.stringContaining(REWORDED_CODE_REFUSAL))
    expect(field).toHaveValue(SHARE_CODE)
    expect(field).toHaveFocus()
    expectOnlyTheFieldsErrorAnnounced(field, REWORDED_CODE_REFUSAL)
    expect(asked.previews).toEqual([])
  })

  it('shouldSayTheCodeDoesNotWorkWhenTheServerFindsNoHouseholdForItAndSaysNothing', async () => {
    serve()
    serveShareCodeQuestions({
      lookUp: {
        lookUpShareCode: {
          __typename: 'LookUpShareCodePayload',
          householdName: null,
          userErrors: [],
        },
      },
    })
    const { user } = renderWithProviders(<SharingScreen />)

    const field = await openShareForm(user)
    await user.type(field, SHARE_CODE)
    await user.click(screen.getByRole('button', { name: 'Continue' }))

    await waitFor(() => expect(field).toBeInvalid())
    expectOnlyTheFieldsErrorAnnounced(field, SHARE_CODE_REFUSED)
  })

  it('shouldNotSayTheCodeDoesNotWorkWhenTheAnswerSaysNothingOfTheLookup', async () => {
    serve()
    server.use(
      graphql.mutation('LookUpShareCode', () =>
        HttpResponse.json({ data: { lookUpShareCode: null } }),
      ),
    )
    const { user } = renderWithProviders(<SharingScreen />)

    const field = await openShareForm(user)
    await user.type(field, `${SHARE_CODE}{Enter}`)

    expect(await screen.findByRole('alert')).toHaveTextContent(/^Couldn't check that code\.$/)
    expect(field).toBeValid()
  })

  it('shouldSayHowLongToWaitWhenTheServerWillNotLookTheCodeUp', async () => {
    serve()
    server.use(
      graphql.mutation('LookUpShareCode', () =>
        HttpResponse.json({
          errors: [
            {
              message: 'Too many failed credential attempts. Try again later.',
              extensions: { code: 'TOO_MANY_CREDENTIAL_ATTEMPTS', retryAfterSeconds: 900 },
            },
          ],
        }),
      ),
    )
    const { user } = renderWithProviders(<SharingScreen />)

    const field = await openShareForm(user)
    await user.type(field, `${SHARE_CODE}{Enter}`)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /^Too many attempts\. Try again in 15 minutes\.$/,
    )
    expect(field).toHaveValue(SHARE_CODE)
  })

  it('shouldKeepTheCodeInTheFieldWhileTheServerChecksIt', async () => {
    serve()
    const lookUp = heldAnswer(shareCodeLookUpFixture())
    server.use(graphql.mutation('LookUpShareCode', lookUp.answer))
    const { user } = renderWithProviders(<SharingScreen />)

    const field = await openShareForm(user)
    await user.type(field, `${SHARE_CODE}{Enter}`)
    await user.type(field, '{Backspace>9/}LMNP-QRST')

    expect(field).toHaveValue(SHARE_CODE)
    lookUp.release()
    expect(
      await screen.findByRole('heading', { name: 'Share your Profile with Cabin?' }),
    ).toBeVisible()
  })

  it('shouldWarnInTheReviewWhenTheProfileWouldLockAndItsNameIsTaken', async () => {
    serve()
    serveShareCodeQuestions({
      preview: sharePreviewFixture({ wouldLock: true, nameConflict: true }),
    })
    const { user } = renderWithProviders(<SharingScreen />)

    await user.type(await openShareForm(user), `${SHARE_CODE}{Enter}`)

    expect(
      await screen.findByText('Your Profile would be locked there until it has a PIN.'),
    ).toBeVisible()
    expect(
      screen.getByText(
        'Another Profile there is already named Alex. An admin there cannot accept the request until one of them is renamed.',
      ),
    ).toBeVisible()
    expect(screen.getByRole('button', { name: 'Share Profile' })).toBeEnabled()
  })

  it('shouldCloseTheFormFromTheReviewWhenThePersonCancels', async () => {
    serve()
    const { user } = renderWithProviders(<SharingScreen />)

    await user.type(await openShareForm(user), `${SHARE_CODE}{Enter}`)
    await user.click(await screen.findByRole('button', { name: 'Cancel' }))

    expect(
      screen.queryByRole('heading', { name: 'Share your Profile with Cabin?' }),
    ).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Share with another Household' })).toHaveFocus()
  })

  it('shouldRequestTheShareWithTheCodeAndSaySoWhenThePersonConfirmsTheReview', async () => {
    const shares = serveInTurn([], [share()])
    const asked = serveShareCodeQuestions()
    server.use(
      graphql.mutation('RequestProfileShare', ({ variables }) => {
        expect(variables).toEqual({ input: { profileId: PROFILE_ID, shareCode: SENT_SHARE_CODE } })
        return HttpResponse.json({ data: requested() })
      }),
    )
    const { user } = renderWithProviders(<SharingScreen />)

    await user.type(await openShareForm(user), `${SHARE_CODE}{Enter}`)
    await user.click(await screen.findByRole('button', { name: 'Share Profile' }))

    await noticed('Request sent to Cabin for an admin to review.')
    expect(
      screen.queryByRole('heading', { name: 'Share your Profile with Cabin?' }),
    ).not.toBeInTheDocument()
    expect(await screen.findByRole('button', { name: 'Cancel request to Cabin' })).toBeVisible()
    expect(shares.calls).toBe(2)
    expect(asked.lookUps).toHaveLength(1)
    expect(screen.getByRole('heading', { level: 1, name: 'Sharing your Profile' })).toHaveFocus()
  })

  it('shouldSayTheShareRequestCannotBeMadeWithoutAskingAgainWhenThePreviewAnswersNothing', async () => {
    serve()
    // The server answers no preview for a code that stopped working, and for a Profile that the
    // Account may not share.
    const asked = serveShareCodeQuestions({ preview: { profileSharePreview: null } })
    const { user } = renderWithProviders(<SharingScreen />)

    const field = await openShareForm(user)
    await user.type(field, `${SHARE_CODE}{Enter}`)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /^Your Profile can't be shared with this code\. The code may have stopped working, or you may not be allowed to share your Profile\.$/,
    )
    expect(field).toHaveValue(SHARE_CODE)
    expect(field).toBeValid()
    expect(
      screen.queryByRole('heading', { name: 'Share your Profile with Cabin?' }),
    ).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Continue' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /^Your Profile can't be shared with this code\./,
    )
    expect(asked.lookUps).toHaveLength(1)
    expect(asked.previews).toHaveLength(1)
  })

  it('shouldReturnToTheCodeWithTheRefusalWhenTheShareRequestIsRefusedForItsCode', async () => {
    serve()
    server.use(
      graphql.mutation('RequestProfileShare', () =>
        HttpResponse.json({
          data: shareRequestRefused('ShareCodeRefusedError', REWORDED_CODE_REFUSAL),
        }),
      ),
    )
    const { user } = renderWithProviders(<SharingScreen />)

    await user.type(await openShareForm(user), `${SHARE_CODE}{Enter}`)
    await user.click(await screen.findByRole('button', { name: 'Share Profile' }))

    const field = await screen.findByRole('textbox', {
      name: 'Share code from the other Household',
    })
    expect(field).toBeInvalid()
    expect(field).toHaveAccessibleDescription(expect.stringContaining(REWORDED_CODE_REFUSAL))
    expect(field).toHaveValue(SHARE_CODE)
    expect(field).toHaveFocus()
    expectOnlyTheFieldsErrorAnnounced(field, REWORDED_CODE_REFUSAL)
  })

  it('shouldOfferTheHouseholdNoLongerInTheProfileMenuWhenTheShareIntoItEnds', async () => {
    const held = serveHeldShares([share({ status: 'ACTIVE' })])
    const account = { me: me([SMITH_FAMILY, CABIN]) }
    server.use(
      graphql.query('Me', () => HttpResponse.json({ data: account })),
      graphql.mutation('EndProfileShare', () => {
        held.shares = [share({ status: 'ENDED' })]
        account.me = me([SMITH_FAMILY])
        return HttpResponse.json({ data: { endProfileShare: endedPayload() } })
      }),
    )
    const { user } = renderAppAt(SHARING)
    await user.click(await screen.findByRole('button', { name: 'Stop sharing with Cabin' }))
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Stop sharing' }),
    )
    await screen.findByText('You stopped sharing your Profile with Cabin.')

    await user.click(screen.getByRole('button', { name: /^Profile menu/ }))

    const menu = within(await screen.findByTestId('profile-menu'))
    await waitFor(() =>
      expect(menu.queryByRole('button', { name: 'Switch Household' })).not.toBeInTheDocument(),
    )
  })

  it('shouldNotSayTheRequestWasCanceledWhenItsTimeRanOutFirst', async () => {
    const held = serveHeldShares([share()])
    server.use(
      graphql.mutation('CancelProfileShare', () => {
        held.shares = [share({ status: 'EXPIRED' })]
        return HttpResponse.json({
          data: {
            cancelProfileShare: {
              __typename: 'CancelProfileSharePayload',
              share: { __typename: 'ProfileShare', id: share().id, status: 'EXPIRED' },
              userErrors: [],
            },
          },
        })
      }),
    )
    const { user } = renderWithProviders(<SharingScreen />)
    await user.click(await screen.findByRole('button', { name: 'Cancel request to Cabin' }))

    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel request' }),
    )

    expect(await screen.findByText('The request to Cabin is no longer pending.')).toBeVisible()
    expect(screen.queryByText('Request to Cabin canceled.')).not.toBeInTheDocument()
  })

  it('shouldKeepTheConfirmationWhenTheListHasMoreThanItShows', async () => {
    serve([share({ status: 'ACTIVE' })])
    const { user } = renderAppAt(SHARING)
    await user.click(await screen.findByRole('button', { name: 'Stop sharing with Cabin' }))
    const newer = shareIntoAnotherHousehold({ status: 'ACTIVE' })
    server.use(graphql.query('ProfileShares', answerWith(firstOfMany([newer]))))

    comeBackOnline()

    await screen.findByRole('button', { name: 'Stop sharing with Lake House', hidden: true })
    expect(
      screen.getByRole('dialog', { name: 'Stop sharing your Profile with Cabin?' }),
    ).toBeVisible()
    expect(screen.queryByText(/is no longer shared with Cabin/)).not.toBeInTheDocument()
  })

  it('shouldShowTheServersWordsAndKeepTheReviewWhenTheShareRequestIsRefused', async () => {
    serve()
    server.use(
      graphql.mutation('RequestProfileShare', () =>
        HttpResponse.json({
          data: shareRequestRefused(
            'ProfileAlreadySharedError',
            'That Profile already has a live share into that Household.',
          ),
        }),
      ),
    )
    const { user } = renderWithProviders(<SharingScreen />)

    await user.type(await openShareForm(user), `${SHARE_CODE}{Enter}`)
    await user.click(await screen.findByRole('button', { name: 'Share Profile' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /^That Profile already has a live share into that Household\.$/,
    )
    expect(screen.getByRole('heading', { name: 'Share your Profile with Cabin?' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Share Profile' })).toBeEnabled()
  })

  it('shouldReportAShareRequestTheServerRefusesInsteadOfSwallowingIt', async () => {
    serve()
    server.use(
      graphql.mutation('RequestProfileShare', () =>
        HttpResponse.json({
          errors: [{ message: 'forbidden', extensions: { code: 'FORBIDDEN' } }],
        }),
      ),
    )
    const { user } = renderWithProviders(<SharingScreen />)

    await user.type(await openShareForm(user), `${SHARE_CODE}{Enter}`)
    await user.click(await screen.findByRole('button', { name: 'Share Profile' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(/^forbidden$/)
    expect(screen.getByRole('heading', { name: 'Share your Profile with Cabin?' })).toBeVisible()
  })

  it('shouldSayItCannotTellWhetherTheShareRequestWasSentWhenItsAnswerIsLostAfterTheServerMadeIt', async () => {
    const onServer = serveShareRequestsWhoseAnswersAreLost({ makes: [share()] })
    const { user } = renderWithProviders(<SharingScreen />)

    await user.type(await openShareForm(user), `${SHARE_CODE}{Enter}`)
    await user.click(await screen.findByRole('button', { name: 'Share Profile' }))

    await noticed(ANSWER_LOST)
    expect(screen.getByRole('button', { name: 'Cancel request to Cabin' })).toBeVisible()
    expect(screen.getByRole('heading', { name: 'Share your Profile with Cabin?' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Share Profile' })).toBeEnabled()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(onServer.reads).toBe(2)
  })

  it('shouldSayItCannotTellWhetherTheShareRequestWasSentWhenItsAnswerIsLostAndTheServerMadeNone', async () => {
    const onServer = serveShareRequestsWhoseAnswersAreLost({ makes: [] })
    const { user } = renderWithProviders(<SharingScreen />)

    await user.type(await openShareForm(user), `${SHARE_CODE}{Enter}`)
    await user.click(await screen.findByRole('button', { name: 'Share Profile' }))

    await noticed(ANSWER_LOST)
    expect(screen.getByText("Your Profile isn't shared with another Household.")).toBeVisible()
    expect(screen.getByRole('heading', { name: 'Share your Profile with Cabin?' })).toBeVisible()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(onServer.reads).toBe(2)
  })

  it('shouldSayItCannotTellWhetherTheShareRequestWasSentWhenTheAnswerSaysNothingOfIt', async () => {
    serve()
    server.use(
      graphql.mutation('RequestProfileShare', () =>
        HttpResponse.json({ data: { requestProfileShare: null } }),
      ),
    )
    const { user } = renderWithProviders(<SharingScreen />)

    await user.type(await openShareForm(user), `${SHARE_CODE}{Enter}`)
    await user.click(await screen.findByRole('button', { name: 'Share Profile' }))

    await noticed(ANSWER_LOST)
    expect(screen.getByRole('heading', { name: 'Share your Profile with Cabin?' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Share Profile' })).toBeEnabled()
  })

  it('shouldNotNameTheLaterHouseholdWhenAnEarlierReviewLostItsAnswerAndTheLaterOneLosesItsAnswerToo', async () => {
    // The server makes only the share request to Cabin, and the answers to both are lost.
    const onServer = serveShareRequestsWhoseAnswersAreLost({ makes: [share()] })
    server.use(
      graphql.mutation(
        'LookUpShareCode',
        answersInTurn(
          answerWith(shareCodeLookUpFixture()),
          answerWith(shareCodeLookUpFixture({ householdName: 'Lake House' })),
        ).resolver,
      ),
    )
    const { user } = renderWithProviders(<SharingScreen />)
    await user.type(await openShareForm(user), `${SHARE_CODE}{Enter}`)
    await user.click(await screen.findByRole('button', { name: 'Share Profile' }))
    await noticed(ANSWER_LOST)
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    await user.type(await openShareForm(user), 'BCDF-GHJL{Enter}')
    await screen.findByRole('heading', { name: 'Share your Profile with Lake House?' })

    await user.click(screen.getByRole('button', { name: 'Share Profile' }))

    await waitFor(() => expect(onServer.reads).toBe(3))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Share Profile' })).toBeEnabled())
    expect(screen.getByRole('status')).toHaveTextContent(ANSWER_LOST)
    expect(screen.queryByText(/Request sent/)).not.toBeInTheDocument()
    expect(
      screen.getByRole('heading', { name: 'Share your Profile with Lake House?' }),
    ).toBeVisible()
    expect(screen.getByRole('button', { name: 'Cancel request to Cabin' })).toBeVisible()
  })

  it('shouldKeepSayingItCannotTellWhetherTheShareRequestWasSentWhenTheSharesCannotBeReadAgain', async () => {
    const shares = serveInTurn([], serverFailure)
    server.use(graphql.mutation('RequestProfileShare', networkFailure))
    const { user } = renderWithProviders(<SharingScreen />)

    await user.type(await openShareForm(user), `${SHARE_CODE}{Enter}`)
    await user.click(await screen.findByRole('button', { name: 'Share Profile' }))

    await noticed(ANSWER_LOST)
    expect(shares.calls).toBe(2)
  })

  it('shouldKeepTheReviewAndSaySharingCouldNotLoadWhenTheSharesCannotBeReadAfterTheAnswerIsLost', async () => {
    serveInTurn([], serverFailure)
    server.use(graphql.mutation('RequestProfileShare', networkFailure))
    const { user } = renderWithProviders(<SharingScreen />)

    await user.type(await openShareForm(user), `${SHARE_CODE}{Enter}`)
    await user.click(await screen.findByRole('button', { name: 'Share Profile' }))

    await noticed(ANSWER_LOST)
    const sharing = screen.getByRole('region', { name: 'Where your Profile is shared' })
    expect(within(sharing).getByRole('alert')).toHaveTextContent(/^Couldn't load sharing\.$/)
    expect(within(sharing).getByRole('button', { name: 'Retry' })).toBeEnabled()
    expect(screen.getByRole('heading', { name: 'Share your Profile with Cabin?' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Share Profile' })).toBeEnabled()
  })

  it('shouldKeepTheReviewWhenRetryReadsTheSharesAfterTheAnswerIsLost', async () => {
    const shares = serveInTurn([], serverFailure, [share()])
    server.use(graphql.mutation('RequestProfileShare', networkFailure))
    const { user } = renderWithProviders(<SharingScreen />)
    await user.type(await openShareForm(user), `${SHARE_CODE}{Enter}`)
    await user.click(await screen.findByRole('button', { name: 'Share Profile' }))
    await noticed(ANSWER_LOST)

    await user.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByRole('button', { name: 'Cancel request to Cabin' })).toBeVisible()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Share your Profile with Cabin?' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Share Profile' })).toBeEnabled()
    expect(shares.calls).toBe(3)
  })

  it('shouldNotAskAboutTheCodeAgainWhenSharingIsReadAgainDuringTheReview', async () => {
    const shares = serveInTurn([])
    const asked = serveShareCodeQuestions()
    const { user } = renderAppAt(SHARING)
    await user.type(await openShareForm(user), `${SHARE_CODE}{Enter}`)
    await screen.findByRole('heading', { name: 'Share your Profile with Cabin?' })

    await comeBackOnlineUntil(shares, 2)

    expect(screen.getByRole('heading', { name: 'Share your Profile with Cabin?' })).toBeVisible()
    expect(asked.lookUps).toHaveLength(1)
    expect(asked.previews).toHaveLength(1)
  })

  it('shouldKeepTheShareCodeBeingTypedWhileSharingIsReadAgain', async () => {
    const account = answersThenHolds({ me: me() }, { me: me() })
    const shares = answersThenHolds(sharesData(), sharesData([share()]))
    server.use(
      graphql.query('Me', account.resolver),
      graphql.query('Libraries', () => HttpResponse.json({ data: { libraries: [] } })),
      graphql.query('ProfileShares', shares.resolver),
    )
    const { user } = renderAppAt(SHARING)
    const target = await openShareForm(user)
    await user.type(target, 'abc')

    comeBackOnline()
    await waitFor(() => expect(account.calls + shares.calls).toBeGreaterThan(3))
    expect(target).toBeInTheDocument()
    account.release()
    shares.release()

    expect(await screen.findByRole('button', { name: /^Cancel request/ })).toBeInTheDocument()
    expect(target).toBeInTheDocument()
    expect(target).toHaveValue('abc')
  })

  it('shouldKeepTheShareCodeBeingTypedWhenReadingSharingAgainFails', async () => {
    const fresh = heldAnswer(sharesData([share()]))
    const shares = answersInTurn(answerWith(sharesData()), serverFailure, fresh.answer)
    server.use(
      graphql.query('Me', () => HttpResponse.json({ data: { me: me() } })),
      graphql.query('Libraries', () => HttpResponse.json({ data: { libraries: [] } })),
      graphql.query('ProfileShares', shares.resolver),
    )
    const { user } = renderAppAt(SHARING)
    const target = await openShareForm(user)
    await user.type(target, 'abc')

    await comeBackOnlineUntil(shares, 3)
    expect(target).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    fresh.release()

    expect(await screen.findByRole('button', { name: /^Cancel request/ })).toBeInTheDocument()
    expect(target).toBeInTheDocument()
    expect(target).toHaveValue('abc')
  })

  it('shouldShowAShareRequestAcceptedWhileThePersonWasAwayAsAShareWhenTheyReturn', async () => {
    serveReturnVisits([share()])
    const { user } = renderAppAt(SHARING)
    await screen.findByRole('button', { name: 'Cancel request to Cabin' })

    await leaveForHome(user, SHARING_PAGE)
    const accepted = sharesData([share({ status: 'ACTIVE' })])
    server.use(graphql.query('ProfileShares', answerWith(accepted)))
    await returnThroughTheProfileMenu(user, SHARING_PAGE)

    expect(await screen.findByRole('button', { name: 'Stop sharing with Cabin' })).toBeEnabled()
    expect(screen.queryByText('Waiting for an admin of Cabin to accept')).not.toBeInTheDocument()
  })

  it('shouldShowSharingAsLoadingUntilTheServerAnswersWhenThePersonReturns', async () => {
    serveReturnVisits([share()])
    const { user } = renderAppAt(SHARING)
    await screen.findByRole('button', { name: 'Cancel request to Cabin' })

    await leaveForHome(user, SHARING_PAGE)
    server.use(graphql.query('ProfileShares', () => delay('infinite')))
    await returnThroughTheProfileMenu(user, SHARING_PAGE)

    expect(await screen.findByRole('status', { name: 'Loading sharing' })).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Cancel request to Cabin' }),
    ).not.toBeInTheDocument()
  })

  it('shouldSaySharingCouldNotLoadWhenReadingItFailsAsThePersonReturns', async () => {
    serveReturnVisits([share()])
    const { user } = renderAppAt(SHARING)
    await screen.findByRole('button', { name: 'Cancel request to Cabin' })

    await leaveForHome(user, SHARING_PAGE)
    server.use(graphql.query('ProfileShares', serverFailure))
    await returnThroughTheProfileMenu(user, SHARING_PAGE)

    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load sharing.")
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled()
    expect(
      screen.queryByRole('button', { name: 'Cancel request to Cabin' }),
    ).not.toBeInTheDocument()
  })

  it('shouldRetryWhenSharingFailsToLoad', async () => {
    serve()
    const shares = failsOnceThen(sharesData())
    server.use(graphql.query('ProfileShares', shares.resolver))
    const { user } = renderWithProviders(<SharingScreen />)

    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load sharing.")

    await user.click(screen.getByRole('button', { name: 'Retry' }))

    expect(
      await screen.findByRole('region', { name: 'Where your Profile is shared' }),
    ).toBeVisible()
    expect(shares.calls).toBe(2)
  })

  it('shouldShowTheServersWordsWhenTheServerRefusesToListTheShares', async () => {
    serve()
    server.use(
      graphql.query('ProfileShares', () => refusedWith('You may not see where Alex is shared.')),
    )
    renderWithProviders(<SharingScreen />)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /^You may not see where Alex is shared\.$/,
    )
  })
})

// The two changes that Where Alex's Profile is shared confirms, by the confirm button's label.
const SHARE_CHANGES = {
  'Cancel request': {
    status: 'PENDING',
    button: (household: string) => `Cancel request to ${household}`,
    mutation: 'CancelProfileShare',
    answer: () => ({ cancelProfileShare: canceledPayload() }),
    notice: 'Request to Cabin canceled.',
  },
  'Stop sharing': {
    status: 'ACTIVE',
    button: (household: string) => `Stop sharing with ${household}`,
    mutation: 'EndProfileShare',
    answer: () => ({ endProfileShare: endedPayload() }),
    notice: 'You stopped sharing your Profile with Cabin.',
  },
} as const
type ShareChange = keyof typeof SHARE_CHANGES

function canceledPayload() {
  return {
    __typename: 'CancelProfileSharePayload',
    share: { __typename: 'ProfileShare', id: SHARE_ID, status: 'CANCELED' },
    userErrors: [],
  }
}

function agreeToCancel() {
  server.use(
    graphql.mutation('CancelProfileShare', () =>
      HttpResponse.json({ data: { cancelProfileShare: canceledPayload() } }),
    ),
  )
}

function refuseToCancel() {
  server.use(graphql.mutation('CancelProfileShare', serverBusy))
}

function refuseToEnd() {
  server.use(graphql.mutation('EndProfileShare', serverBusy))
}

function shareRequestRefused(typename: string, message: string) {
  return {
    requestProfileShare: {
      __typename: 'RequestProfileSharePayload',
      share: null,
      userErrors: [{ __typename: typename, message }],
    },
  }
}

// Serves share requests whose answers never arrive. The first one makes the shares in `makes`,
// which every read of the shares lists from then on; `reads` counts those reads.
function serveShareRequestsWhoseAnswersAreLost({ makes }: { makes: ShareNode[] }) {
  serve([], me([SMITH_FAMILY, CABIN]))
  const onServer = { shares: [] as ShareNode[], shareRequests: 0, reads: 0 }
  server.use(
    graphql.query('ProfileShares', () => {
      onServer.reads += 1
      return HttpResponse.json({ data: sharesData(onServer.shares) })
    }),
    graphql.mutation('RequestProfileShare', () => {
      onServer.shareRequests += 1
      if (onServer.shareRequests === 1) onServer.shares = makes
      return networkFailure()
    }),
  )
  return onServer
}

function endedPayload(id = SHARE_ID) {
  return {
    __typename: 'EndProfileSharePayload',
    share: { __typename: 'ProfileShare', id, status: 'ENDED' },
    userErrors: [],
  }
}

// The field's error is the one alert, and the field names it as its description.
function expectOnlyTheFieldsErrorAnnounced(field: HTMLElement, error: string) {
  const alert = screen.getByRole('alert')
  expect(alert).toHaveTextContent(error)
  expect(field.getAttribute('aria-describedby')?.split(' ')).toContain(alert.id)
}

// The confirmation holds a status of its own while a request is on its way, so the page's notice
// is the one status only once the confirmation has closed.
async function noticed(text: string) {
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(text))
}

describe('Sharing as shares change elsewhere', () => {
  // A share of Alex as the Profile's manager receives it.
  function changedShare(overrides: Parameters<typeof liveShare>[0] = {}) {
    return liveShare({
      householdId: CABIN_ID,
      household: { __typename: 'HouseholdSummary', id: CABIN_ID, name: 'Cabin' },
      ...overrides,
    })
  }

  const lakeHouse = () =>
    changedShare({
      id: 'lake-house',
      householdId: 'lake-house',
      household: { __typename: 'HouseholdSummary', id: 'lake-house', name: 'Lake House' },
    })

  async function openWith(shares: ShareNode[]) {
    const socket = serve([membershipShare(), ...shares], me([SMITH_FAMILY, CABIN]))
    // The whole app, whose reads after a missed change belong to its signed-in pages.
    const rendered = renderAppAt(SHARING)
    await screen.findByRole('region', { name: 'Where your Profile is shared' })
    await followingShareChanges(socket)
    return { socket, ...rendered }
  }

  it('shouldListAShareRequestWhenItIsSentElsewhereWhileThePageIsOpen', async () => {
    const { socket } = await openWith([])

    socket.publish('ProfileShareChanged', shareChanged(SHARE_ID, changedShare()))

    expect(await screen.findByRole('button', { name: 'Cancel request to Cabin' })).toBeEnabled()
    expect(
      screen.queryByText("Your Profile isn't shared with another Household."),
    ).not.toBeInTheDocument()
  })

  it('shouldShowAShareRequestAsSharedWhenItIsAcceptedElsewhere', async () => {
    const { socket } = await openWith([share()])
    expect(screen.getByText('Waiting for an admin of Cabin to accept')).toBeVisible()

    socket.publish(
      'ProfileShareChanged',
      shareChanged(SHARE_ID, changedShare({ status: 'ACTIVE' })),
    )

    expect(await screen.findByRole('button', { name: 'Stop sharing with Cabin' })).toBeEnabled()
    expect(screen.queryByText('Waiting for an admin of Cabin to accept')).not.toBeInTheDocument()
  })

  it('shouldTakeOutAShareThatNoLongerExistsWhenItsHouseholdIsDeleted', async () => {
    const { socket } = await openWith([share({ status: 'ACTIVE' })])
    await screen.findByRole('button', { name: 'Stop sharing with Cabin' })

    socket.publish('ProfileShareChanged', shareChanged(SHARE_ID, null))

    expect(
      await screen.findByText("Your Profile isn't shared with another Household."),
    ).toBeVisible()
    expect(
      screen.queryByRole('button', { name: 'Stop sharing with Cabin' }),
    ).not.toBeInTheDocument()
  })

  it.each([
    ['share', { share: null }],
    ['profileLivePlacement', { profileLivePlacement: null }],
  ])('shouldKeepAShareWhenIts%sArrivesUnread', async (failedField, unread) => {
    const { socket } = await openWith([share({ status: 'ACTIVE' })])
    // The change is reported missed, so the shares read again; held, that read cannot hide what
    // the change did to the list.
    server.use(graphql.query('ProfileShares', () => delay('infinite')))

    const kept = shareChanged(SHARE_ID, changedShare({ status: 'ACTIVE' })).data.profileShareChanged
    socket.publish('ProfileShareChanged', {
      data: { profileShareChanged: { ...kept, ...unread } },
      errors: [{ message: 'boom', path: ['profileShareChanged', failedField] }],
    })
    socket.publish('ProfileShareChanged', shareChanged('lake-house', lakeHouse()))

    await screen.findByRole('button', { name: 'Cancel request to Lake House' })
    expect(screen.getByRole('button', { name: 'Stop sharing with Cabin' })).toBeEnabled()
  })

  it('shouldKeepAShareAsListedWhenAFieldOfItsChangeArrivesWithAnError', async () => {
    const { socket } = await openWith([share({ status: 'ACTIVE' })])
    server.use(graphql.query('ProfileShares', () => delay('infinite')))

    const unnamed = changedShare({ status: 'ACTIVE', household: null })
    socket.publish('ProfileShareChanged', {
      ...shareChanged(SHARE_ID, unnamed),
      errors: [{ message: 'boom', path: ['profileShareChanged', 'share', 'household'] }],
    })
    socket.publish('ProfileShareChanged', shareChanged('lake-house', lakeHouse()))

    await screen.findByRole('button', { name: 'Cancel request to Lake House' })
    expect(screen.getByRole('button', { name: 'Stop sharing with Cabin' })).toBeEnabled()
  })

  it('shouldTakeOutAShareThatLeftTheListWhenTheShareItselfArrivesUnread', async () => {
    const { socket } = await openWith([share({ status: 'ACTIVE' })])
    server.use(graphql.query('ProfileShares', () => delay('infinite')))

    const removed = shareChanged(SHARE_ID, null).data.profileShareChanged
    socket.publish('ProfileShareChanged', {
      data: { profileShareChanged: { ...removed, share: null } },
      errors: [{ message: 'boom', path: ['profileShareChanged', 'share'] }],
    })

    expect(
      await screen.findByText("Your Profile isn't shared with another Household."),
    ).toBeVisible()
  })

  it('shouldLeaveOutAShareOfAnotherProfileWhenItsChangeArrives', async () => {
    const { socket } = await openWith([])

    socket.publish(
      'ProfileShareChanged',
      shareChanged('robin', changedShare({ id: 'robin', profileId: 'robin', status: 'ACTIVE' })),
    )
    socket.publish('ProfileShareChanged', shareChanged(SHARE_ID, changedShare()))

    await screen.findByRole('button', { name: 'Cancel request to Cabin' })
    expect(
      screen.queryByRole('button', { name: 'Stop sharing with Cabin' }),
    ).not.toBeInTheDocument()
  })

  it('shouldKeepTheShareFormAsTypedWhenAShareChangesElsewhere', async () => {
    const { socket, user } = await openWith([share()])
    const field = await openShareForm(user)
    await user.type(field, 'BCDF')

    socket.publish(
      'ProfileShareChanged',
      shareChanged(SHARE_ID, changedShare({ status: 'ACTIVE' })),
    )

    await screen.findByRole('button', { name: 'Stop sharing with Cabin' })
    expect(
      screen.getByRole('textbox', { name: 'Share code from the other Household' }),
    ).toHaveValue('BCDF')
    expect(
      screen.getByRole('textbox', { name: 'Share code from the other Household' }),
    ).toHaveFocus()
  })

  it('shouldCloseTheConfirmationAndSaySoWhenTheShareEndsElsewhereMeanwhile', async () => {
    const { socket, user } = await openWith([share({ status: 'ACTIVE' })])
    await user.click(screen.getByRole('button', { name: 'Stop sharing with Cabin' }))

    socket.publish('ProfileShareChanged', shareChanged(SHARE_ID, changedShare({ status: 'ENDED' })))

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await noticed('Your Profile is no longer shared with Cabin.')
    expect(screen.getByRole('heading', { level: 1, name: 'Sharing your Profile' })).toHaveFocus()
  })

  it('shouldCloseTheCancelConfirmationAndSaySoWhenTheShareRequestIsAcceptedElsewhereMeanwhile', async () => {
    const { socket, user } = await openWith([share()])
    await user.click(screen.getByRole('button', { name: 'Cancel request to Cabin' }))

    socket.publish(
      'ProfileShareChanged',
      shareChanged(SHARE_ID, changedShare({ status: 'ACTIVE' })),
    )

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await noticed('The request to Cabin is no longer pending.')
    expect(screen.getByRole('button', { name: 'Stop sharing with Cabin' })).toBeEnabled()
  })

  it('shouldCloseTheCancelConfirmationAndSaySoWhenTheShareRequestIsAcceptedInAListThatHasMoreThanItShows', async () => {
    const socket = serve([], me([SMITH_FAMILY, CABIN]))
    server.use(graphql.query('ProfileShares', answerWith(firstOfMany([share()]))))
    const { user } = renderAppAt(SHARING)
    await user.click(await screen.findByRole('button', { name: 'Cancel request to Cabin' }))
    await followingShareChanges(socket)

    socket.publish(
      'ProfileShareChanged',
      shareChanged(SHARE_ID, changedShare({ status: 'ACTIVE' })),
    )

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await noticed('The request to Cabin is no longer pending.')
  })

  it('shouldCloseTheCancelConfirmationAndSaySoWhenTheShareRequestRunsOutInAListThatHasMoreThanItShows', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true })
    onTestFinished(() => void vi.useRealTimers())
    serve([], me([SMITH_FAMILY, CABIN]))
    const expiresAt = new Date(Date.now() + DAY / 24).toISOString()
    server.use(graphql.query('ProfileShares', answerWith(firstOfMany([share({ expiresAt })]))))
    const { user } = renderAppAt(SHARING)
    await user.click(await screen.findByRole('button', { name: 'Cancel request to Cabin' }))

    await act(() => vi.advanceTimersByTimeAsync(DAY / 24))

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await noticed('The request to Cabin is no longer pending.')
  })

  it('shouldMoveAShareToEarlierShareRequestsWhenItEndsElsewhere', async () => {
    const { socket, user } = await openWith([
      share({ status: 'ACTIVE' }),
      share({ id: 'declined', status: 'DECLINED' }),
    ])
    await user.click(screen.getByRole('button', { name: 'Earlier share requests' }))
    await screen.findByText('Declined')

    socket.publish(
      'ProfileShareChanged',
      shareChanged(SHARE_ID, changedShare({ status: 'ENDED', endedAt: ENDED_NOV_10 })),
    )

    await screen.findByText("Your Profile isn't shared with another Household.")
    expect(screen.getAllByRole('listitem').map((row) => row.textContent)).toEqual([
      'CabinShared until Nov 10, 2026',
      'CabinDeclined',
    ])
  })

  it('shouldMoveFocusToTheHeadingWhenTheShareThePersonIsOnEndsElsewhere', async () => {
    const { socket } = await openWith([share({ status: 'ACTIVE' })])
    act(() => screen.getByRole('button', { name: 'Stop sharing with Cabin' }).focus())

    socket.publish('ProfileShareChanged', shareChanged(SHARE_ID, changedShare({ status: 'ENDED' })))

    await screen.findByText("Your Profile isn't shared with another Household.")
    await waitFor(() =>
      expect(screen.getByRole('heading', { level: 1, name: 'Sharing your Profile' })).toHaveFocus(),
    )
  })

  describe('after the person has sent a request', () => {
    const SENT = 'Request sent to Cabin for an admin to review.'
    const lakeHouseShare = shareIntoAnotherHousehold({ status: 'ACTIVE' })
    const earlier = () => screen.getByRole('button', { name: 'Earlier share requests' })
    const nothingIsSaid = () =>
      waitFor(() => expect(screen.getByRole('status')).toBeEmptyDOMElement())

    // `answer` changes the request where the server would. The page hears of it as it happens, or
    // only once it reads again, as after the computer slept.
    async function sendARequest({ expiresAt = null }: Pick<Partial<ShareNode>, 'expiresAt'> = {}) {
      const held = serveHeldShares([membershipShare(), lakeHouseShare])
      server.use(
        graphql.mutation('RequestProfileShare', () => {
          held.shares = [share({ expiresAt }), ...held.shares]
          return HttpResponse.json({ data: requested() })
        }),
      )
      const { user } = renderAppAt(SHARING)
      await user.type(await openShareForm(user), `${SHARE_CODE}{Enter}`)
      await user.click(await screen.findByRole('button', { name: 'Share Profile' }))
      await noticed(SENT)
      await followingShareChanges(held.socket)
      const answer = (status: ProfileShareStatus, { heard = 'at once' } = {}) => {
        held.shares = held.shares.map((each) => (each.id === SHARE_ID ? share({ status }) : each))
        if (heard === 'at once')
          held.socket.publish(
            'ProfileShareChanged',
            shareChanged(SHARE_ID, changedShare({ status })),
          )
        else comeBackOnline()
      }
      return { user, answer, socket: held.socket }
    }

    it.each(['at once', 'when the page reads again'])(
      'shouldSayWhoDeclinedItAndLeaveFocusWhereItIs(%s)',
      async (heard) => {
        const { answer } = await sendARequest()
        act(() => earlier().focus())

        answer('DECLINED', { heard })

        await noticed('Cabin declined your request.')
        expect(screen.queryByText(SENT)).not.toBeInTheDocument()
        expect(earlier()).toHaveFocus()
        expect(screen.getByRole('button', { name: 'Dismiss notification' })).toBeVisible()
      },
    )

    it('shouldSayWhoDeclinedItWithoutAskingTheServerWhenTheChangeHasSaidIt', async () => {
      const { answer } = await sendARequest()
      const asked = vi.fn(networkFailure)
      server.use(graphql.query('ProfileShares', asked))

      answer('DECLINED')

      await noticed('Cabin declined your request.')
      await waitFor(() =>
        expect(screen.queryByText('Waiting for an admin of Cabin to accept')).toBeNull(),
      )
      expect(asked).not.toHaveBeenCalled()
    })

    it('shouldKeepTheNoticeWhenAnotherShareEnds', async () => {
      const { socket, answer } = await sendARequest()

      socket.publish(
        'ProfileShareChanged',
        shareChanged(lakeHouseShare.id, changedShare({ ...lakeHouseShare, status: 'ENDED' })),
      )

      await waitFor(() =>
        expect(
          screen.queryByRole('button', { name: 'Stop sharing with Lake House' }),
        ).not.toBeInTheDocument(),
      )
      expect(screen.getByRole('status')).toHaveTextContent(SENT)
      answer('DECLINED')
      await noticed('Cabin declined your request.')
    })

    it('shouldSayWhoDeclinedItInAListThatHasMoreThanItShows', async () => {
      const { answer } = await sendARequest()
      server.use(
        graphql.query<ProfileSharesQuery, ProfileSharesQueryVariables>(
          'ProfileShares',
          ({ variables }) =>
            [variables.statuses].flat().includes('ACTIVE')
              ? HttpResponse.json({ data: firstOfMany([lakeHouseShare]) })
              : undefined,
        ),
      )

      answer('DECLINED', { heard: 'when the page reads again' })

      await noticed('Cabin declined your request.')
    })

    it.each<ProfileShareStatus>(['ACTIVE', 'CANCELED', 'INVALIDATED'])(
      'shouldNoLongerSayThatItWaitsWhenItIs(%s)',
      async (status) => {
        const { answer } = await sendARequest()
        act(() => earlier().focus())

        answer(status)

        await nothingIsSaid()
        expect(earlier()).toHaveFocus()
      },
    )

    it('shouldNoLongerSayThatItWaitsWhenItsTimeRunsOut', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true })
      onTestFinished(() => void vi.useRealTimers())
      await sendARequest({ expiresAt: new Date(Date.now() + DAY).toISOString() })

      await act(() => vi.advanceTimersByTimeAsync(DAY))

      await nothingIsSaid()
    })

    it('shouldNoLongerSayThatItWaitsWhenWhatBecameOfItCannotBeRead', async () => {
      const { answer } = await sendARequest()
      server.use(
        graphql.query<ProfileSharesQuery, ProfileSharesQueryVariables>(
          'ProfileShares',
          ({ variables }) =>
            [variables.statuses].flat().length === 0 ? networkFailure() : undefined,
        ),
      )

      answer('DECLINED', { heard: 'when the page reads again' })

      await nothingIsSaid()
    })

    it('shouldSayNothingOfAnAnswerThatComesAfterThePersonHasDismissedTheNotice', async () => {
      const { user, answer } = await sendARequest()
      const asked = deferred()
      const release = deferred()
      server.use(
        graphql.query<ProfileSharesQuery, ProfileSharesQueryVariables>(
          'ProfileShares',
          async ({ variables }) => {
            if ([variables.statuses].flat().length > 0) return undefined
            asked.resolve()
            await release.promise
            return undefined
          },
        ),
      )
      answer('DECLINED', { heard: 'when the page reads again' })
      await asked.promise
      await user.click(screen.getByRole('button', { name: 'Dismiss notification' }))

      const delivered = answerDelivered('ProfileShares')
      release.resolve()
      await act(() => delivered)
      await user.click(earlier())

      await screen.findByText('Declined')
      expect(screen.getByRole('status')).toBeEmptyDOMElement()
    })

    it('shouldMoveFocusToTheHeadingWhenTheNoticeGoesWhileItsButtonHasFocus', async () => {
      const { answer } = await sendARequest()
      act(() => screen.getByRole('button', { name: 'Dismiss notification' }).focus())

      answer('ACTIVE')

      await nothingIsSaid()
      expect(screen.getByRole('heading', { level: 1, name: 'Sharing your Profile' })).toHaveFocus()
    })

    it('shouldKeepALaterNoticeWhenItIsDeclined', async () => {
      const { user, answer } = await sendARequest()
      server.use(
        graphql.mutation('EndProfileShare', () =>
          HttpResponse.json({ data: { endProfileShare: endedPayload(lakeHouseShare.id) } }),
        ),
      )
      await user.click(screen.getByRole('button', { name: 'Stop sharing with Lake House' }))
      await user.click(
        within(screen.getByRole('dialog')).getByRole('button', { name: 'Stop sharing' }),
      )
      await noticed('You stopped sharing your Profile with Lake House.')

      answer('DECLINED')
      await user.click(earlier())

      await screen.findByText('Declined')
      expect(screen.getByRole('status')).toHaveTextContent(
        /^You stopped sharing your Profile with Lake House\.$/,
      )
    })

    it('shouldSayNothingMoreOnceThePersonHasDismissedTheNotice', async () => {
      const { user, answer } = await sendARequest()
      await user.click(screen.getByRole('button', { name: 'Dismiss notification' }))

      answer('DECLINED')
      await user.click(earlier())

      await screen.findByText('Declined')
      expect(screen.getByRole('status')).toBeEmptyDOMElement()
    })
  })

  describe('while a read of the shares is on its way', () => {
    const LAKE_HOUSE_ID = '44444444-4444-4444-4444-444444444444'
    const lakeHouse = share({
      id: 'lake-house',
      householdId: LAKE_HOUSE_ID,
      status: 'ACTIVE',
      household: { __typename: 'HouseholdSummary', id: LAKE_HOUSE_ID, name: 'Lake House' },
    })

    // The shares the server holds; each read answers with them as they stood when it arrived.
    async function openWithAReadOnItsWay(shares: ShareNode[]) {
      const held = { shares: [membershipShare(), ...shares] }
      const socket = serve([], me([SMITH_FAMILY, CABIN]))
      const reads = readsThatCanBeHeld(() => sharesData(held.shares))
      server.use(graphql.query('ProfileShares', reads.resolver))
      renderAppAt(SHARING)
      await screen.findByRole('region', { name: 'Where your Profile is shared' })
      await followingShareChanges(socket)
      // The share with Lake House shows that the held read has answered.
      held.shares = [lakeHouse, ...held.shares]
      const read = reads.holdNext()
      comeBackOnline()
      await read.arrived
      return { held, socket, release: read.release }
    }

    it('shouldKeepAShareRequestSentElsewhereWhenAReadSentBeforeItAnswers', async () => {
      const { held, socket, release } = await openWithAReadOnItsWay([])

      held.shares = [share(), ...held.shares]
      socket.publish('ProfileShareChanged', shareChanged(SHARE_ID, changedShare()))
      await screen.findByRole('button', { name: 'Cancel request to Cabin' })
      release()

      await screen.findByRole('button', { name: 'Stop sharing with Lake House' })
      expect(screen.getByRole('button', { name: 'Cancel request to Cabin' })).toBeEnabled()
    })

    it('shouldShowAShareRequestAsSharedWhenAReadSentBeforeItsAcceptanceAnswers', async () => {
      const { held, socket, release } = await openWithAReadOnItsWay([share()])

      held.shares = held.shares.map((listed) =>
        listed.id === SHARE_ID ? share({ status: 'ACTIVE' }) : listed,
      )
      socket.publish(
        'ProfileShareChanged',
        shareChanged(SHARE_ID, changedShare({ status: 'ACTIVE' })),
      )
      await screen.findByRole('button', { name: 'Stop sharing with Cabin' })
      release()

      await screen.findByRole('button', { name: 'Stop sharing with Lake House' })
      expect(screen.getByRole('button', { name: 'Stop sharing with Cabin' })).toBeEnabled()
      expect(screen.queryByRole('button', { name: 'Cancel request to Cabin' })).toBeNull()
    })
  })
})
