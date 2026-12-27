import { act, screen, waitFor, within } from '@testing-library/react'
import { delay, graphql, HttpResponse } from 'msw'
import { describe, expect, it } from 'vitest'
import {
  SharedWithHouseholdDocument,
  type SharedWithHouseholdQuery,
  type VisitorDevicesQuery,
} from '../graphql/generated/graphql'
import { focusesOf, leaveTheConfirmation, type WayOut } from '../test/focus'
import {
  answerDelivered,
  answersInTurn,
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
import { serveGraphqlSocket } from '../test/graphqlSocket'
import { HOUSEHOLD_ID, meFixture, PROFILE_ID, profileFixture } from '../test/meFixture'
import { renderAppAt, renderWithProviders } from '../test/render'
import {
  leaveForHome,
  leaveForHomeAndReturn,
  returnThroughTheProfileMenu,
  type SettingsPage,
} from '../test/returnVisits'
import { server } from '../test/server'
import {
  followingShareChanges,
  HIDDEN_ONCE_OVER,
  liveShare,
  shareChanged,
} from '../test/shareChangeFixtures'
import { SharedWithUsScreen } from './SharedWithUsScreen'

type ShareFields = SharedWithHouseholdQuery['householdShares']['edges'][number]['node']
type SharedProfile = NonNullable<ShareFields['profile']> & { __typename: 'ProfileSummary' }
type ShareNode = Omit<ShareFields, 'profile'> & {
  __typename: 'ProfileShare'
  profile: SharedProfile | null
}
type DeviceNode = VisitorDevicesQuery['householdDevices']['edges'][number]['node'] & {
  __typename: 'DeviceRegistrationDetails'
}

const VISITORS = '/settings/household/visitors'
const SHARED_WITH_US: SettingsPage = {
  area: 'Smith Family settings',
  heading: 'Shared with Smith Family',
  section: 'Shared with Smith Family',
}
const SHARE_ID = '77777777-7777-7777-7777-777777777777'
const DEVICE_ID = '66666666-6666-6666-6666-666666666666'

function sharedProfile(overrides: Partial<SharedProfile> = {}): SharedProfile {
  return {
    __typename: 'ProfileSummary',
    id: PROFILE_ID,
    name: 'Alex',
    picture: null,
    kind: 'ADULT',
    personalProfile: false,
    restricted: false,
    ...overrides,
  }
}

function share(overrides: Partial<ShareNode> = {}): ShareNode {
  return {
    __typename: 'ProfileShare',
    id: SHARE_ID,
    profileId: PROFILE_ID,
    householdId: HOUSEHOLD_ID,
    status: 'ACTIVE',
    requiredByAccountMembership: false,
    profile: sharedProfile(),
    requestedByDisplayName: 'Sam',
    visitingProfile: true,
    ...overrides,
  }
}

function device(overrides: Partial<DeviceNode> = {}): DeviceNode {
  return {
    __typename: 'DeviceRegistrationDetails',
    id: DEVICE_ID,
    householdId: HOUSEHOLD_ID,
    displayName: 'Living room TV',
    authorizingAccountDisplayName: 'Sam',
    status: 'ACTIVE',
    // A local time, so that the page's date reads the same in every time zone.
    pairedAt: new Date(2026, 10, 11, 12).toISOString(),
    ...overrides,
  }
}

function sharesData(shares: ShareNode[] = [], firstIndex = 0) {
  return {
    householdShares: {
      __typename: 'ProfileShareConnection',
      edges: shares.map((node, index) => ({
        __typename: 'ProfileShareEdge',
        cursor: node.id,
        orderKey: `m${String(firstIndex + index).padStart(6, '0')}`,
        node,
      })),
      pageInfo: { hasNextPage: false, endCursor: shares.at(-1)?.id ?? null },
    },
  }
}

function devicesData(devices: DeviceNode[] = [], hasNextPage = false) {
  return {
    householdDevices: {
      __typename: 'DeviceRegistrationConnection',
      edges: devices.map((node) => ({
        __typename: 'DeviceRegistrationEdge',
        cursor: node.id,
        node,
      })),
      pageInfo: { hasNextPage, endCursor: devices.at(-1)?.id ?? null },
    },
  }
}

// The server's shares and TVs at each read: a test changes them where the server would. The page
// reads them again once it follows share changes, so no test counts on how often it reads.
function serve(shares: ShareNode[] = [], devices: DeviceNode[] = []) {
  const socket = serveGraphqlSocket()
  serveLists(shares, devices)
  return socket
}

// The same lists with no socket of live changes, so that only the page's own reads change them.
function serveLists(shares: ShareNode[], devices: DeviceNode[]) {
  server.use(
    graphql.query('Me', () => HttpResponse.json({ data: { me: meFixture() } })),
    graphql.query('Libraries', () => HttpResponse.json({ data: { libraries: [] } })),
    // Household settings open on Share codes, the way back to this page.
    graphql.query('HouseholdShareCodes', () =>
      HttpResponse.json({
        data: { householdShareCodes: { __typename: 'ShareCodeConnection', edges: [] } },
      }),
    ),
    graphql.query('SharedWithHousehold', ({ variables }) => {
      expect(variables).toEqual({ householdId: HOUSEHOLD_ID })
      return HttpResponse.json({ data: sharesData(shares) })
    }),
    graphql.query('VisitorDevices', ({ variables }) => {
      expect(variables).toEqual({ householdId: HOUSEHOLD_ID })
      return HttpResponse.json({ data: devicesData(devices) })
    }),
  )
}

function sharesRegion() {
  return screen.findByRole('region', { name: 'Profiles shared with Smith Family' })
}

function devicesRegion() {
  return screen.findByRole('region', { name: 'TVs linked by visitors' })
}

function sectionsInThePanel() {
  return within(screen.getByTestId('shared-with-us')).getAllByRole('region')
}

function unlinkRefused(typename: string, message: string) {
  return {
    revokeDeviceRegistration: {
      __typename: 'RevokeDeviceRegistrationPayload',
      registrationId: null,
      userErrors: [{ __typename: typename, message }],
    },
  }
}

describe('What is shared with the Household', () => {
  it('shouldKeepEveryPageReachableWhenAnEarlierVisitReturnsItsContinuationAfterTheListRestarts', async () => {
    const first = device({ id: 'first-tv', displayName: 'First TV' })
    const middle = device({ id: 'middle-tv', displayName: 'Middle TV' })
    const last = device({ id: 'last-tv', displayName: 'Last TV' })
    const fromEarlierVisit = heldAnswer(devicesData([last]))
    let continuations = 0
    serve()
    server.use(
      graphql.query('VisitorDevices', ({ variables }) => {
        if (variables.after === middle.id) {
          continuations += 1
          return fromEarlierVisit.answer()
        }
        if (variables.after === first.id) {
          return HttpResponse.json({ data: devicesData([middle], true) })
        }
        return HttpResponse.json({ data: devicesData([first], true) })
      }),
    )
    const { user } = renderAppAt(VISITORS)
    await user.click(await screen.findByRole('button', { name: 'Load more TVs' }))
    await screen.findByRole('button', { name: 'Unlink Middle TV' })
    await user.click(screen.getByRole('button', { name: 'Load more TVs' }))
    await waitFor(() => expect(continuations).toBe(1))

    await leaveForHomeAndReturn(user, SHARED_WITH_US)
    await screen.findByRole('button', { name: 'Unlink First TV' })
    expect(screen.queryByRole('button', { name: 'Unlink Middle TV' })).not.toBeInTheDocument()
    const delivered = answerDelivered('VisitorDevices')
    await act(async () => {
      fromEarlierVisit.release()
      await delivered
    })
    await user.click(screen.getByRole('button', { name: 'Load more TVs' }))

    expect(await screen.findByRole('button', { name: 'Unlink Middle TV' })).toBeEnabled()
    await user.click(screen.getByRole('button', { name: 'Load more TVs' }))
    expect(await screen.findByRole('button', { name: 'Unlink Last TV' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Unlink First TV' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Unlink Middle TV' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: 'Load more TVs' })).not.toBeInTheDocument()
  })

  it('shouldReachEverySharedProfileWhenTheServerHasAnotherPage', async () => {
    const first = Array.from({ length: 50 }, (_, index) =>
      share({
        id: `share-${index}`,
        profileId: `profile-${index}`,
        profile: sharedProfile({ id: `profile-${index}`, name: `Profile ${index + 1}` }),
      }),
    )
    const last = share({
      id: 'share-last',
      profileId: 'profile-last',
      profile: sharedProfile({ id: 'profile-last', name: 'Profile 51' }),
    })
    serve()
    server.use(
      graphql.query('SharedWithHousehold', ({ variables }) => {
        if (variables.after) {
          expect(variables.after).toBe('share-49')
          return HttpResponse.json({ data: sharesData([last], 50) })
        }
        return HttpResponse.json({
          data: {
            householdShares: {
              ...sharesData(first).householdShares,
              pageInfo: { hasNextPage: true, endCursor: 'share-49' },
            },
          },
        })
      }),
    )
    const { user } = renderAppAt(VISITORS)
    const profiles = await sharesRegion()

    await user.click(await within(profiles).findByRole('button', { name: 'Load more Profiles' }))

    expect(
      await within(profiles).findByRole('button', { name: "Stop sharing Profile 51's Profile" }),
    ).toBeEnabled()
    expect(
      within(profiles).getByRole('button', { name: "Stop sharing Profile 1's Profile" }),
    ).toBeEnabled()
    expect(
      within(profiles).queryByRole('button', { name: 'Load more Profiles' }),
    ).not.toBeInTheDocument()
  })

  it('shouldKeepTheVisitorTvsAndRetryTheirNextPageWhenContinuationFails', async () => {
    const first = Array.from({ length: 50 }, (_, index) =>
      device({ id: `device-${index}`, displayName: `Visitor TV ${index + 1}` }),
    )
    const last = device({ id: 'device-last', displayName: 'Visitor TV 51' })
    let failNextPage = true
    serve()
    server.use(
      graphql.query('VisitorDevices', ({ variables }) => {
        if (!variables.after) {
          return HttpResponse.json({
            data: {
              householdDevices: {
                ...devicesData(first).householdDevices,
                pageInfo: { hasNextPage: true, endCursor: 'devices-next' },
              },
            },
          })
        }
        expect(variables.after).toBe('devices-next')
        if (failNextPage) {
          failNextPage = false
          return HttpResponse.error()
        }
        return HttpResponse.json({ data: devicesData([last]) })
      }),
    )
    const { user } = renderAppAt(VISITORS)
    const tvs = await devicesRegion()

    await user.click(await within(tvs).findByRole('button', { name: 'Load more TVs' }))

    expect(await within(tvs).findByRole('alert')).toHaveTextContent("Couldn't load more TVs.")
    expect(within(tvs).getByRole('button', { name: 'Unlink Visitor TV 1' })).toBeEnabled()
    await user.click(within(tvs).getByRole('button', { name: 'Load more TVs' }))

    expect(await within(tvs).findByRole('button', { name: 'Unlink Visitor TV 51' })).toBeEnabled()
    expect(within(tvs).getByRole('button', { name: 'Unlink Visitor TV 1' })).toBeEnabled()
    expect(within(tvs).queryByRole('button', { name: 'Load more TVs' })).not.toBeInTheDocument()
    expect(within(tvs).queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shouldListSharedWithUsLastWhenHouseholdSettingsOpen', async () => {
    serve()
    renderAppAt(VISITORS)

    const menu = await screen.findByRole('navigation', { name: 'Smith Family settings' })
    expect(
      within(menu)
        .getAllByRole('link')
        .map((link) => link.textContent),
    ).toEqual(['Share codes', 'Pending share requests', 'Shared with Smith Family'])
    expect(within(menu).getByRole('link', { name: 'Shared with Smith Family' })).toHaveAttribute(
      'aria-current',
      'page',
    )
    expect(
      await within(screen.getByRole('region', { name: 'Shared with Smith Family' })).findByRole(
        'heading',
        {
          level: 1,
          name: 'Shared with Smith Family',
        },
      ),
    ).toBeVisible()
  })

  it('shouldSayInOneSentenceWhenNothingIsSharedOrLinkedHere', async () => {
    serve()
    renderAppAt(VISITORS)

    expect(
      await within(await sharesRegion()).findByText(
        'No Profile from another Household is shared with Smith Family.',
      ),
    ).toBeVisible()
    expect(
      await within(await devicesRegion()).findByText('No visitor has linked a TV to Smith Family.'),
    ).toBeVisible()
  })

  it('shouldPutBothSectionsInOnePanelWhenBothListsAreRead', async () => {
    serve([share()], [device()])
    renderAppAt(VISITORS)
    await screen.findByRole('button', { name: "Stop sharing Alex's Profile" })
    await screen.findByRole('button', { name: 'Unlink Living room TV' })

    expect(sectionsInThePanel()).toEqual([await sharesRegion(), await devicesRegion()])
  })

  it.each([
    ['SharedWithHousehold', 'Loading shared Profiles', 'Unlink Living room TV'],
    ['VisitorDevices', 'Loading linked TVs', "Stop sharing Alex's Profile"],
  ])(
    'shouldKeepBothSectionsInOnePanelWhenOneListIsStillBeingRead(%s)',
    async (operationName, loading, actionOfTheOther) => {
      serve([share()], [device()])
      server.use(graphql.query(operationName, () => delay('infinite')))
      renderAppAt(VISITORS)
      await screen.findByRole('button', { name: actionOfTheOther })

      expect(screen.getByRole('status', { name: loading })).toBeVisible()
      expect(sectionsInThePanel()).toEqual([await sharesRegion(), await devicesRegion()])
    },
  )

  it.each([
    ['SharedWithHousehold', 'Unlink Living room TV'],
    ['VisitorDevices', "Stop sharing Alex's Profile"],
  ])(
    'shouldKeepBothSectionsInOnePanelWhenOneListCannotBeRead(%s)',
    async (operationName, actionOfTheOther) => {
      serve([share()], [device()])
      server.use(graphql.query(operationName, networkFailure))
      renderAppAt(VISITORS)
      await screen.findByRole('button', { name: actionOfTheOther })
      await screen.findByRole('button', { name: 'Retry' })

      expect(sectionsInThePanel()).toEqual([await sharesRegion(), await devicesRegion()])
    },
  )

  it('shouldShowWhoSharedEachProfileAndWhatItIsWhenProfilesAreSharedHere', async () => {
    serve([
      share({ profile: sharedProfile({ personalProfile: true, restricted: true }) }),
      share({
        id: 'b',
        profile: sharedProfile({ id: 'robin', name: 'Robin' }),
        requestedByDisplayName: null,
      }),
      share({ id: 'c', profile: null }),
    ])
    renderAppAt(VISITORS)

    const [alex, robin, ...rest] = await within(await sharesRegion()).findAllByRole('listitem')
    expect(rest).toEqual([])
    expect(within(alex).getByText('Alex')).toBeVisible()
    expect(within(alex).getByText('Shared by Sam')).toBeVisible()
    expect(within(alex).getByText('Personal Profile')).toBeVisible()
    expect(within(alex).getByText('Restricted')).toBeVisible()
    expect(within(robin).getByText('Robin')).toBeVisible()
    expect(within(robin).queryByText(/^Shared by/)).not.toBeInTheDocument()
    expect(within(robin).queryByText('Personal Profile')).not.toBeInTheDocument()
  })

  it('shouldSayWhatStopsBeforeEndingTheShareWhenTheAdminEndsTheShareOfAProfile', async () => {
    serve([share()])
    let ended = false
    server.use(
      graphql.mutation('EndProfileShare', () => {
        ended = true
        return HttpResponse.json({ data: { endProfileShare: endedPayload() } })
      }),
    )
    const { user } = renderAppAt(VISITORS)

    await user.click(await screen.findByRole('button', { name: "Stop sharing Alex's Profile" }))

    const dialog = screen.getByRole('dialog', {
      name: "Stop sharing Alex's Profile with Smith Family?",
    })
    expect(dialog).toHaveTextContent(
      "Alex's Profile stops being available in Smith Family, and anyone using it there returns to the Profile picker.",
    )
    expect(dialog).not.toHaveTextContent('TV')

    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(ended).toBe(false)
  })

  it('shouldSayThePersonLosesTheHouseholdAndTheirTvsWhenItIsTheirPersonalProfile', async () => {
    serve([share({ profile: sharedProfile({ personalProfile: true }) })])
    const { user } = renderAppAt(VISITORS)

    await user.click(await screen.findByRole('button', { name: "Stop sharing Alex's Profile" }))

    expect(screen.getByRole('dialog')).toHaveTextContent(
      "This is someone's Personal Profile, so that person can no longer use Smith Family, and the TVs they linked there are unlinked.",
    )
  })

  it.each<[string, WayOut]>([
    ["Stop sharing Alex's Profile", 'Cancel'],
    ["Stop sharing Alex's Profile", 'Escape'],
    ['Unlink Living room TV', 'Cancel'],
    ['Unlink Living room TV', 'Escape'],
  ])(
    'shouldReturnFocusToTheActionWhenTheAdminLeavesItsConfirmation(%s, %s)',
    async (action, way) => {
      serve([share()], [device()])
      const { user } = renderAppAt(VISITORS)
      const trigger = await screen.findByRole('button', { name: action })
      const heading = focusesOf(
        screen.getByRole('heading', { level: 1, name: 'Shared with Smith Family' }),
      )

      await user.click(trigger)
      await leaveTheConfirmation(user, way)

      await waitFor(() => expect(trigger).toHaveFocus())
      expect(heading.count).toBe(0)
    },
  )

  it('shouldEndTheShareAndSaySoWhenTheAdminConfirms', async () => {
    const shares = [share()]
    serve(shares)
    server.use(
      graphql.mutation('EndProfileShare', ({ variables }) => {
        expect(variables).toEqual({ input: { shareId: SHARE_ID } })
        shares.splice(0)
        return HttpResponse.json({ data: { endProfileShare: endedPayload() } })
      }),
    )
    const { user } = renderAppAt(VISITORS)

    await user.click(await screen.findByRole('button', { name: "Stop sharing Alex's Profile" }))
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Stop sharing' }),
    )

    await noticed("You stopped sharing Alex's Profile with Smith Family.")
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(
      await screen.findByText('No Profile from another Household is shared with Smith Family.'),
    ).toBeVisible()
    expect(
      screen.getByRole('heading', { level: 1, name: 'Shared with Smith Family' }),
    ).toHaveFocus()
  })

  it('shouldTakeTheProfileOutOfTheProfileMenuWhenItsShareEnds', async () => {
    const shares = [share()]
    serve(shares)
    const own = profileFixture({ id: 'own', name: 'Sam', selected: true })
    const alex = profileFixture({ id: PROFILE_ID, name: 'Alex', personal: false })
    const watching = { me: meFixture({ scope: 'profile', profiles: [own, alex] }) }
    server.use(
      graphql.query('Me', () => HttpResponse.json({ data: watching })),
      graphql.mutation('EndProfileShare', () => {
        shares.splice(0)
        watching.me = meFixture({ scope: 'profile', profiles: [own] })
        return HttpResponse.json({ data: { endProfileShare: endedPayload() } })
      }),
    )
    const { user } = renderAppAt(VISITORS)
    await user.click(await screen.findByRole('button', { name: "Stop sharing Alex's Profile" }))
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Stop sharing' }),
    )
    await noticed("You stopped sharing Alex's Profile with Smith Family.")

    await user.click(screen.getByRole('button', { name: /^Profile menu/ }))

    const menu = within(await screen.findByTestId('profile-menu'))
    await waitFor(() => expect(menu.queryByRole('button', { name: 'Alex' })).toBeNull())
    expect(menu.getByRole('button', { name: 'Sam' })).toBeVisible()
  })

  it('shouldTakeThePersonsTvsOffTheListWhenTheShareOfTheirPersonalProfileEnds', async () => {
    const alexsTv = device({ authorizingAccountDisplayName: 'Alex' })
    const robinsTv = device({
      id: 'b',
      displayName: 'Den TV',
      authorizingAccountDisplayName: 'Robin',
    })
    // The server unlinks the TVs that Alex linked here when the share of Alex's Personal Profile
    // ends (ADR 0024), and leaves the TVs of other visitors linked.
    let ended = false
    serve()
    server.use(
      graphql.query('SharedWithHousehold', () =>
        HttpResponse.json({
          data: sharesData(
            ended ? [] : [share({ profile: sharedProfile({ personalProfile: true }) })],
          ),
        }),
      ),
      graphql.query('VisitorDevices', () =>
        HttpResponse.json({ data: devicesData(ended ? [robinsTv] : [alexsTv, robinsTv]) }),
      ),
      graphql.mutation('EndProfileShare', () => {
        ended = true
        return HttpResponse.json({ data: { endProfileShare: endedPayload() } })
      }),
    )
    const { user } = renderAppAt(VISITORS)
    const tvs = await devicesRegion()
    await within(tvs).findByRole('button', { name: 'Unlink Living room TV' })

    await user.click(await screen.findByRole('button', { name: "Stop sharing Alex's Profile" }))
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Stop sharing' }),
    )
    await noticed("You stopped sharing Alex's Profile with Smith Family.")

    await waitFor(() =>
      expect(
        within(tvs).queryByRole('button', { name: 'Unlink Living room TV' }),
      ).not.toBeInTheDocument(),
    )
    expect(within(tvs).getByRole('button', { name: 'Unlink Den TV' })).toBeEnabled()
  })

  it('shouldTakeTheEndedShareOffTheListWhenAReadFromBeforeTheEndIsOnItsWay', async () => {
    const fromBefore = heldAnswer(sharesData([share()]))
    serve()
    const shares = answersInTurn(
      answerWith(sharesData([share()])),
      fromBefore.answer,
      answerWith(sharesData([])),
    )
    const devices = answersInTurn(answerWith(devicesData()))
    server.use(
      graphql.query('SharedWithHousehold', shares.resolver),
      graphql.query('VisitorDevices', devices.resolver),
      graphql.mutation('EndProfileShare', () =>
        HttpResponse.json({ data: { endProfileShare: endedPayload() } }),
      ),
    )
    const { user } = renderAppAt(VISITORS)
    const endAlex = await screen.findByRole('button', { name: "Stop sharing Alex's Profile" })
    comeBackOnline()
    await waitFor(() => expect(shares.calls).toBe(2))

    await user.click(endAlex)
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Stop sharing' }),
    )
    // The page reads the TVs again, and the shares too, once the server takes the end. So the read
    // of the shares after the end has started by the time the server sees the third read of TVs.
    await waitFor(() => expect(devices.calls).toBe(3))
    fromBefore.release()

    await noticed("You stopped sharing Alex's Profile with Smith Family.")
    expect(
      await screen.findByText('No Profile from another Household is shared with Smith Family.'),
    ).toBeVisible()
    expect(shares.calls).toBe(3)
  })

  it('shouldReadTheTvsAgainWhenTheAdminEndsTheShareOfSomeonesPersonalProfile', async () => {
    const shares = [share({ profile: sharedProfile({ personalProfile: true }) })]
    const tvs = [device()]
    serveLists(shares, tvs)
    server.use(
      graphql.mutation('EndProfileShare', () => {
        // The server unlinks the TVs that the person linked here as it ends the share.
        shares.splice(0)
        tvs.splice(0)
        return HttpResponse.json({ data: { endProfileShare: endedPayload() } })
      }),
    )
    const { user } = renderAppAt(VISITORS)
    await screen.findByRole('button', { name: 'Unlink Living room TV' })

    await user.click(await screen.findByRole('button', { name: "Stop sharing Alex's Profile" }))
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Stop sharing' }),
    )

    await noticed("You stopped sharing Alex's Profile with Smith Family.")
    expect(await screen.findByText('No visitor has linked a TV to Smith Family.')).toBeVisible()
  })

  it('shouldSayTheTvsCouldNotLoadWhenReadingThemAfterAPersonalProfilesShareEndsFails', async () => {
    const shares = [share({ profile: sharedProfile({ personalProfile: true }) })]
    const tvs = { answer: answerWith(devicesData([device()])) }
    serveLists(shares, [])
    server.use(
      graphql.query('VisitorDevices', () => tvs.answer()),
      graphql.mutation('EndProfileShare', () => {
        shares.splice(0)
        tvs.answer = serverFailure
        return HttpResponse.json({ data: { endProfileShare: endedPayload() } })
      }),
    )
    const { user } = renderAppAt(VISITORS)
    await screen.findByRole('button', { name: 'Unlink Living room TV' })

    await user.click(await screen.findByRole('button', { name: "Stop sharing Alex's Profile" }))
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Stop sharing' }),
    )

    expect(await screen.findByText("Couldn't load the TVs linked to Smith Family.")).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Unlink Living room TV' })).not.toBeInTheDocument()
    await noticed("You stopped sharing Alex's Profile with Smith Family.")
  })

  it('shouldTakeTheShareOutAndCloseTheConfirmationWhenTheSharesAreStillBeingReadAgain', async () => {
    const shares = [share()]
    serveLists(shares, [])
    const reads = readsThatCanBeHeld(() => sharesData(shares))
    server.use(
      graphql.query('SharedWithHousehold', reads.resolver),
      graphql.mutation('EndProfileShare', () => {
        shares.splice(0)
        return HttpResponse.json({ data: { endProfileShare: endedPayload() } })
      }),
    )
    const { user } = renderAppAt(VISITORS)
    const end = await screen.findByRole('button', { name: "Stop sharing Alex's Profile" })
    await user.click(end)
    const focuses = focusesOf(end)
    const reread = reads.holdNext()

    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Stop sharing' }),
    )
    await reread.arrived

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await noticed("You stopped sharing Alex's Profile with Smith Family.")
    expect(
      screen.getByText('No Profile from another Household is shared with Smith Family.'),
    ).toBeVisible()
    expect(
      screen.getByRole('heading', { level: 1, name: 'Shared with Smith Family' }),
    ).toHaveFocus()
    expect(focuses.count).toBe(0)
    reread.release()
  })

  it('shouldHoldBackConfirmingAnotherEndShareWhenTheSharesAreStillBeingReadAgain', async () => {
    const mara = share({
      id: '77777777-7777-7777-7777-777777777778',
      profile: sharedProfile({ id: '22222222-2222-2222-2222-222222222223', name: 'Mara' }),
    })
    const shares = [share(), mara]
    serveLists(shares, [])
    const reads = readsThatCanBeHeld(() => sharesData(shares))
    server.use(
      graphql.query('SharedWithHousehold', reads.resolver),
      graphql.mutation('EndProfileShare', () => {
        shares.splice(0, 1)
        return HttpResponse.json({ data: { endProfileShare: endedPayload() } })
      }),
    )
    const { user } = renderAppAt(VISITORS)
    await user.click(await screen.findByRole('button', { name: "Stop sharing Alex's Profile" }))
    const reread = reads.holdNext()
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Stop sharing' }),
    )
    await reread.arrived
    await noticed("You stopped sharing Alex's Profile with Smith Family.")

    await user.click(screen.getByRole('button', { name: "Stop sharing Mara's Profile" }))
    const confirm = within(screen.getByRole('dialog')).getByRole('button', { name: 'Stop sharing' })
    expect(confirm).toBeDisabled()
    reread.release()
    await waitFor(() => expect(confirm).toBeEnabled())
  })

  it('shouldKeepTheConfirmationOpenWithTheServersWordsWhenEndingIsRefused', async () => {
    serve([share()])
    server.use(graphql.mutation('EndProfileShare', serverBusy))
    const { user } = renderAppAt(VISITORS)

    await user.click(await screen.findByRole('button', { name: "Stop sharing Alex's Profile" }))
    const dialog = screen.getByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: 'Stop sharing' }))

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(SERVER_BUSY)
    expect(within(dialog).getByRole('button', { name: 'Stop sharing' })).toBeEnabled()
  })

  it('shouldOfferNoEndWhenAccountMembershipRequiresTheShare', async () => {
    serve([share({ requiredByAccountMembership: true })])
    renderAppAt(VISITORS)

    const row = await within(await sharesRegion()).findByRole('listitem')
    expect(within(row).queryByRole('button')).not.toBeInTheDocument()
  })

  it('shouldListEachTvLinkedByAVisitorWithWhoLinkedItAndWhen', async () => {
    serve(
      [],
      [device(), device({ id: 'b', displayName: 'Den TV', authorizingAccountDisplayName: null })],
    )
    renderAppAt(VISITORS)

    const [living, den] = await within(await devicesRegion()).findAllByRole('listitem')
    expect(within(living).getByText('Living room TV')).toBeVisible()
    expect(within(living).getByText('Linked by Sam')).toBeVisible()
    expect(within(living).getByText('Nov 11, 2026')).toBeVisible()
    expect(within(den).getByText('Linked by a deleted Account')).toBeVisible()
  })

  it('shouldSayWhatUnlinkingDoesBeforeUnlinkingWhenTheAdminUnlinksATv', async () => {
    serve([], [device()])
    let revoked = false
    server.use(
      graphql.mutation('RevokeDeviceRegistration', () => {
        revoked = true
        return HttpResponse.json({ data: revokedPayload() })
      }),
    )
    const { user } = renderAppAt(VISITORS)

    await user.click(await screen.findByRole('button', { name: 'Unlink Living room TV' }))

    const dialog = screen.getByRole('dialog', { name: 'Unlink Living room TV?' })
    expect(dialog).toHaveTextContent(
      'Living room TV is signed out of Smith Family. It must be linked again before it can be used there.',
    )
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(revoked).toBe(false)
  })

  it('shouldUnlinkTheTvAndSaySoWhenTheAdminConfirms', async () => {
    const tvs = [device()]
    serve([], tvs)
    server.use(
      graphql.mutation('RevokeDeviceRegistration', ({ variables }) => {
        expect(variables).toEqual({ input: { registrationId: DEVICE_ID } })
        tvs.splice(0)
        return HttpResponse.json({ data: revokedPayload() })
      }),
    )
    const { user } = renderAppAt(VISITORS)

    await user.click(await screen.findByRole('button', { name: 'Unlink Living room TV' }))
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Unlink' }))

    await noticed('Living room TV unlinked.')
    expect(await screen.findByText('No visitor has linked a TV to Smith Family.')).toBeVisible()
    expect(
      screen.getByRole('heading', { level: 1, name: 'Shared with Smith Family' }),
    ).toHaveFocus()
  })

  it('shouldTakeATvUnlinkedElsewhereOffTheListWhenAReadFromBeforeTheRefusedUnlinkIsOnItsWay', async () => {
    const fromBefore = heldAnswer(devicesData([device()]))
    serve()
    const devices = answersInTurn(
      answerWith(devicesData([device()])),
      fromBefore.answer,
      answerWith(devicesData([])),
    )
    server.use(
      graphql.query('VisitorDevices', devices.resolver),
      graphql.mutation('RevokeDeviceRegistration', () =>
        HttpResponse.json({
          data: unlinkRefused('RegistrationNotActiveError', 'That TV is no longer linked.'),
        }),
      ),
    )
    const { user } = renderAppAt(VISITORS)
    const unlink = await screen.findByRole('button', { name: 'Unlink Living room TV' })
    comeBackOnline()
    await waitFor(() => expect(devices.calls).toBe(2))

    await user.click(unlink)
    const dialog = screen.getByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: 'Unlink' }))
    // The refusal shows once the server answers. By then the read after the refusal has started.
    await within(dialog).findByRole('alert')
    fromBefore.release()

    expect(await screen.findByText('No visitor has linked a TV to Smith Family.')).toBeVisible()
    expect(devices.calls).toBe(3)
    // The server's words stay, though the TV they are about has left the list.
    expect(dialog).toBeInTheDocument()
    expect(within(dialog).getByRole('alert')).toHaveTextContent('That TV is no longer linked.')
  })

  it('shouldTakeTheTvOutAndCloseTheConfirmationWhenTheTvsAreStillBeingReadAgain', async () => {
    const tvs = [device()]
    serveLists([], tvs)
    const reads = readsThatCanBeHeld(() => devicesData(tvs))
    server.use(
      graphql.query('VisitorDevices', reads.resolver),
      graphql.mutation('RevokeDeviceRegistration', () => {
        tvs.splice(0)
        return HttpResponse.json({ data: revokedPayload() })
      }),
    )
    const { user } = renderAppAt(VISITORS)
    const unlink = await screen.findByRole('button', { name: 'Unlink Living room TV' })
    await user.click(unlink)
    const focuses = focusesOf(unlink)
    const reread = reads.holdNext()

    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Unlink' }))
    await reread.arrived

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await noticed('Living room TV unlinked.')
    expect(screen.getByText('No visitor has linked a TV to Smith Family.')).toBeVisible()
    expect(
      screen.getByRole('heading', { level: 1, name: 'Shared with Smith Family' }),
    ).toHaveFocus()
    expect(focuses.count).toBe(0)
    reread.release()
  })

  it('shouldHoldBackConfirmingAnotherUnlinkWhenTheTvsAreStillBeingReadAgain', async () => {
    const bedroom = device({
      id: '66666666-6666-6666-6666-666666666667',
      displayName: 'Bedroom TV',
    })
    const tvs = [device(), bedroom]
    serveLists([], tvs)
    const reads = readsThatCanBeHeld(() => devicesData(tvs))
    server.use(
      graphql.query('VisitorDevices', reads.resolver),
      graphql.mutation('RevokeDeviceRegistration', () => {
        tvs.splice(0, 1)
        return HttpResponse.json({ data: revokedPayload() })
      }),
    )
    const { user } = renderAppAt(VISITORS)
    await user.click(await screen.findByRole('button', { name: 'Unlink Living room TV' }))
    const reread = reads.holdNext()
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Unlink' }))
    await reread.arrived
    await noticed('Living room TV unlinked.')

    await user.click(screen.getByRole('button', { name: 'Unlink Bedroom TV' }))
    const confirm = within(screen.getByRole('dialog')).getByRole('button', { name: 'Unlink' })
    expect(confirm).toBeDisabled()
    reread.release()
    await waitFor(() => expect(confirm).toBeEnabled())
  })

  it('shouldKeepTheConfirmationOpenWithTheServersWordsWhenUnlinkingIsRefused', async () => {
    serve([], [device()])
    server.use(
      graphql.mutation('RevokeDeviceRegistration', () =>
        HttpResponse.json({
          data: unlinkRefused('RegistrationNotActiveError', 'That TV is no longer linked.'),
        }),
      ),
    )
    const { user } = renderAppAt(VISITORS)

    await user.click(await screen.findByRole('button', { name: 'Unlink Living room TV' }))
    const dialog = screen.getByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: 'Unlink' }))

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      /^That TV is no longer linked\.$/,
    )
  })

  it('shouldNotSayTheTvWasUnlinkedWhenTheAnswerSaysNothingOfTheUnlink', async () => {
    serve([], [device()])
    server.use(
      graphql.mutation('RevokeDeviceRegistration', () =>
        HttpResponse.json({ data: { revokeDeviceRegistration: null } }),
      ),
    )
    const { user } = renderAppAt(VISITORS)

    await user.click(await screen.findByRole('button', { name: 'Unlink Living room TV' }))
    const dialog = screen.getByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: 'Unlink' }))

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      /^Couldn't update sharing\.$/,
    )
    expect(screen.queryByText('Living room TV unlinked.')).not.toBeInTheDocument()
  })

  it('shouldTakeTheTvOffTheListWhenTheServerUnlinkedItButItsAnswerIsLost', async () => {
    const tvs = [device()]
    serve([], tvs)
    server.use(
      graphql.mutation('RevokeDeviceRegistration', () => {
        tvs.splice(0)
        return networkFailure()
      }),
    )
    const { user } = renderAppAt(VISITORS)

    await user.click(await screen.findByRole('button', { name: 'Unlink Living room TV' }))
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Unlink' }))

    await noticed('Living room TV is no longer linked to Smith Family.')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByText('No visitor has linked a TV to Smith Family.')).toBeVisible()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(
      screen.getByRole('heading', { level: 1, name: 'Shared with Smith Family' }),
    ).toHaveFocus()
  })

  it('shouldNotSayATvIsGoneWhenTheAnswerIsLostAndMoreTvsAreLeftToLoad', async () => {
    const first = device({ id: 'first-tv', displayName: 'First TV' })
    const last = device({ id: 'last-tv', displayName: 'Last TV' })
    const reads = { count: 0 }
    serveLists([], [])
    server.use(
      graphql.query('VisitorDevices', ({ variables }) => {
        if (variables.after) return HttpResponse.json({ data: devicesData([last]) })
        reads.count += 1
        return HttpResponse.json({ data: devicesData([first], true) })
      }),
      graphql.mutation('RevokeDeviceRegistration', networkFailure),
    )
    const { user } = renderAppAt(VISITORS)
    await user.click(await screen.findByRole('button', { name: 'Load more TVs' }))
    await user.click(await screen.findByRole('button', { name: 'Unlink Last TV' }))
    const readsBefore = reads.count
    const dialog = screen.getByRole('dialog')
    const unlink = within(dialog).getByRole('button', { name: 'Unlink' })

    await user.click(unlink)
    await waitFor(() => expect(reads.count).toBeGreaterThan(readsBefore))

    // The list starts again from its first page, so it cannot say whether the last TV is gone.
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Unlink Last TV' })).not.toBeInTheDocument(),
    )
    await waitFor(() => expect(unlink).toBeEnabled())
    expect(dialog).toBeInTheDocument()
    expect(within(dialog).getByRole('alert')).toHaveTextContent(/^Couldn't update sharing\.$/)
    expect(
      screen.queryByText('Last TV is no longer linked to Smith Family.'),
    ).not.toBeInTheDocument()
  })

  it('shouldKeepTheServersWordsWhenItRejectsTheUnlinkAndTheTvLeavesTheList', async () => {
    const tvs = [device()]
    serveLists([], tvs)
    server.use(
      graphql.mutation('RevokeDeviceRegistration', () => {
        tvs.splice(0)
        return refusedWith('Only an admin of Smith Family may unlink this TV.')
      }),
    )
    const { user } = renderAppAt(VISITORS)
    await user.click(await screen.findByRole('button', { name: 'Unlink Living room TV' }))
    const dialog = screen.getByRole('dialog')

    await user.click(within(dialog).getByRole('button', { name: 'Unlink' }))

    expect(
      await screen.findByText('No visitor has linked a TV to Smith Family.'),
    ).toBeInTheDocument()
    expect(dialog).toBeInTheDocument()
    expect(within(dialog).getByRole('alert')).toHaveTextContent(
      /^Only an admin of Smith Family may unlink this TV\.$/,
    )
  })

  it.each<WayOut>(['Cancel', 'Escape'])(
    'shouldMoveFocusToTheHeadingWhenTheAdminLeavesARefusedUnlinkWith%sAfterTheTvLeftTheList',
    async (wayOut) => {
      const tvs = [device()]
      serveLists([], tvs)
      server.use(
        graphql.mutation('RevokeDeviceRegistration', () => {
          tvs.splice(0)
          return HttpResponse.json({
            data: unlinkRefused('RegistrationNotActiveError', 'That TV is no longer linked.'),
          })
        }),
      )
      const { user } = renderAppAt(VISITORS)
      await user.click(await screen.findByRole('button', { name: 'Unlink Living room TV' }))
      await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Unlink' }))
      await screen.findByText('No visitor has linked a TV to Smith Family.')

      await leaveTheConfirmation(user, wayOut)

      await waitFor(() =>
        expect(
          screen.getByRole('heading', { level: 1, name: 'Shared with Smith Family' }),
        ).toHaveFocus(),
      )
    },
  )

  it('shouldNotSayTheShareEndedWhenTheAnswerSaysNothingOfTheEnd', async () => {
    serve([share()])
    server.use(
      graphql.mutation('EndProfileShare', () =>
        HttpResponse.json({ data: { endProfileShare: null } }),
      ),
    )
    const { user } = renderAppAt(VISITORS)

    await user.click(await screen.findByRole('button', { name: "Stop sharing Alex's Profile" }))
    const dialog = screen.getByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: 'Stop sharing' }))

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      /^Couldn't update sharing\.$/,
    )
    expect(
      screen.queryByText("You stopped sharing Alex's Profile with Smith Family."),
    ).not.toBeInTheDocument()
  })

  it('shouldKeepTheConfirmationWithTheServersWordsWhenReadingTheTvsAfterARefusalFails', async () => {
    const tvs = { calls: 0, answer: answerWith(devicesData([device()])) }
    serveLists([], [])
    server.use(
      graphql.query('VisitorDevices', () => {
        tvs.calls += 1
        return tvs.answer()
      }),
      graphql.mutation('RevokeDeviceRegistration', () => {
        tvs.answer = serverFailure
        return HttpResponse.json({
          data: unlinkRefused('RegistrationNotActiveError', 'That TV is no longer linked.'),
        })
      }),
    )
    const { user } = renderAppAt(VISITORS)
    await user.click(await screen.findByRole('button', { name: 'Unlink Living room TV' }))
    const readsBeforeTheRefusal = tvs.calls
    const dialog = screen.getByRole('dialog')
    const unlink = within(dialog).getByRole('button', { name: 'Unlink' })

    await user.click(unlink)
    await waitFor(() => expect(tvs.calls).toBeGreaterThan(readsBeforeTheRefusal))

    // The confirmation takes another try only once the read has failed.
    await waitFor(() => expect(unlink).toBeEnabled())
    expect(dialog).toBeInTheDocument()
    expect(within(dialog).getByRole('alert')).toHaveTextContent('That TV is no longer linked.')
    expect(
      screen.queryByText("Couldn't load the TVs linked to Smith Family."),
    ).not.toBeInTheDocument()
  })

  it('shouldShowWhatWasSharedAndLinkedWhileTheAdminWasAwayWhenTheyReturn', async () => {
    const shares: ShareNode[] = []
    const tvs: DeviceNode[] = []
    serve(shares, tvs)
    const { user } = renderAppAt(VISITORS)
    await screen.findByText('No visitor has linked a TV to Smith Family.')

    await leaveForHome(user, SHARED_WITH_US)
    shares.push(share())
    tvs.push(device())
    await returnThroughTheProfileMenu(user, SHARED_WITH_US)

    expect(await screen.findByRole('button', { name: "Stop sharing Alex's Profile" })).toBeEnabled()
    expect(await screen.findByRole('button', { name: 'Unlink Living room TV' })).toBeEnabled()
  })

  it('shouldShowBothListsAsLoadingUntilTheServerAnswersWhenTheAdminReturns', async () => {
    serve()
    const { user } = renderAppAt(VISITORS)
    await screen.findByText('No visitor has linked a TV to Smith Family.')
    server.use(
      graphql.query('SharedWithHousehold', () => delay('infinite')),
      graphql.query('VisitorDevices', () => delay('infinite')),
    )

    await leaveForHomeAndReturn(user, SHARED_WITH_US)

    expect(await screen.findByRole('status', { name: 'Loading shared Profiles' })).toBeVisible()
    expect(screen.getByRole('status', { name: 'Loading linked TVs' })).toBeVisible()
  })

  it.each([
    [
      'SharedWithHousehold',
      "Couldn't load the Profiles shared with Smith Family.",
      'Profiles shared with Smith Family',
    ],
    ['VisitorDevices', "Couldn't load the TVs linked to Smith Family.", 'TVs linked by visitors'],
  ])(
    'shouldSayWhyInItsSectionAndRetryWhenAListFailsToLoad(%s)',
    async (operationName, failure, title) => {
      serve([share()], [device()])
      const data =
        operationName === 'VisitorDevices' ? devicesData([device()]) : sharesData([share()])
      const list = failsOnceThen(data)
      server.use(graphql.query(operationName, list.resolver))
      // Rendered alone, so that only Retry reads the list again.
      const { user } = renderWithProviders(<SharedWithUsScreen />)

      const section = await screen.findByRole('region', { name: title })
      expect(await within(section).findByRole('alert')).toHaveTextContent(failure)
      // The page loaded, so only the section offers a way back: Retry, and no way out.
      expect(screen.queryByRole('button', { name: 'Sign out' })).not.toBeInTheDocument()

      await user.click(within(section).getByRole('button', { name: 'Retry' }))

      await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
      expect(list.calls).toBe(2)
      expect(screen.getByRole('button', { name: "Stop sharing Alex's Profile" })).toBeEnabled()
      expect(screen.getByRole('button', { name: 'Unlink Living room TV' })).toBeEnabled()
    },
  )
})

describe('What is shared with the Household as shares change elsewhere', () => {
  const robin = liveShare({
    id: '99999999-9999-9999-9999-999999999999',
    profileId: 'robin',
    status: 'ACTIVE',
    profile: sharedProfile({ id: 'robin', name: 'Robin' }),
  })

  // The TVs are the server's list at each read, so a test changes them by changing this list.
  async function openWithAShareOfAlex(tvs: DeviceNode[] = [], alex = share()) {
    const socket = serve([alex], tvs)
    const rendered = renderAppAt(VISITORS)
    await screen.findByRole('button', { name: "Stop sharing Alex's Profile" })
    await followingShareChanges(socket)
    return { socket, ...rendered }
  }

  function sharedNames() {
    return screen
      .getAllByRole('button', { name: /^Stop sharing / })
      .map((end) => end.getAttribute('aria-label'))
  }

  function positionedShareChanged(changed: ReturnType<typeof liveShare>, orderKey: string) {
    const event = shareChanged(changed.id, changed)
    return {
      data: {
        profileShareChanged: {
          ...event.data.profileShareChanged,
          visitingProfilesPlacement: {
            __typename: 'ProfileShareEdge',
            cursor: changed.id,
            orderKey,
          },
        },
      },
    }
  }

  it('shouldKeepTheCurrentPageBoundaryWhenAnEarlierVisitsContinuationReplaysAChange', async () => {
    const tail = share({ id: 'tail', profile: sharedProfile({ id: 'tail', name: 'Tail' }) })
    const middle = share({ id: 'middle', profile: sharedProfile({ id: 'middle', name: 'Middle' }) })
    const late = share({ id: 'late', profile: sharedProfile({ id: 'late', name: 'Late' }) })
    const firstPage = sharesData([share(), tail])
    firstPage.householdShares.pageInfo.hasNextPage = true
    const nextPage = sharesData([middle], 2)
    nextPage.householdShares.pageInfo.hasNextPage = true
    const continuation = heldAnswer(sharesData([late], 3))
    let waiting = false
    const socket = serve()
    server.use(
      graphql.query('SharedWithHousehold', ({ variables }) => {
        if (variables.after === middle.id) {
          waiting = true
          return continuation.answer()
        }
        return HttpResponse.json({ data: variables.after ? nextPage : firstPage })
      }),
    )
    const { user } = renderAppAt(VISITORS)
    await user.click(await screen.findByRole('button', { name: 'Load more Profiles' }))
    await screen.findByRole('button', { name: "Stop sharing Middle's Profile" })
    await user.click(screen.getByRole('button', { name: 'Load more Profiles' }))
    await waitFor(() => expect(waiting).toBe(true))
    await leaveForHomeAndReturn(user, SHARED_WITH_US)
    await screen.findByRole('button', { name: "Stop sharing Tail's Profile" })
    await followingShareChanges(socket)
    socket.publish('ProfileShareChanged', shareChanged(tail.id, null))
    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: "Stop sharing Tail's Profile" }),
      ).not.toBeInTheDocument(),
    )
    const delivered = answerDelivered('SharedWithHousehold')
    await act(async () => {
      continuation.release()
      await delivered
    })
    socket.publish('ProfileShareChanged', positionedShareChanged(robin, 'm0000005'))

    expect(
      await screen.findByRole('button', { name: "Stop sharing Robin's Profile" }),
    ).toBeEnabled()
    expect(sharedNames()).toEqual(["Stop sharing Alex's Profile", "Stop sharing Robin's Profile"])
    expect(screen.getByRole('button', { name: 'Load more Profiles' })).toBeEnabled()
  })

  it('shouldPlaceAnOlderShareAfterTheNewerShareWhenItsShareRequestIsAcceptedElsewhere', async () => {
    const { socket } = await openWithAShareOfAlex()

    socket.publish('ProfileShareChanged', positionedShareChanged(robin, 'z'))

    await waitFor(() =>
      expect(sharedNames()).toEqual([
        "Stop sharing Alex's Profile",
        "Stop sharing Robin's Profile",
      ]),
    )
  })

  it('shouldKeepAnUpdateBeyondTheLoadedPageOutsideTheListWhenMoreSharesRemain', async () => {
    const socket = serve([share()])
    const data = sharesData([share()])
    data.householdShares.pageInfo.hasNextPage = true
    server.use(graphql.query('SharedWithHousehold', () => HttpResponse.json({ data })))
    renderAppAt(VISITORS)
    await screen.findByRole('button', { name: "Stop sharing Alex's Profile" })
    await followingShareChanges(socket)

    socket.publish('ProfileShareChanged', positionedShareChanged(robin, 'z'))
    socket.publish(
      'ProfileShareChanged',
      positionedShareChanged(
        liveShare({
          status: 'ACTIVE',
          profile: sharedProfile({ name: 'Alex updated' }),
        }),
        'm000000',
      ),
    )

    await screen.findByRole('button', { name: "Stop sharing Alex updated's Profile" })
    expect(
      screen.queryByRole('button', { name: "Stop sharing Robin's Profile" }),
    ).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Load more Profiles' })).toBeEnabled()
  })

  it.each(['not loaded', 'failed'] as const)(
    'shouldRefreshVisitorTvsWhenAnUnseenShareEndsAndTheShareReadWas%s',
    async (read) => {
      const tvs = [device()]
      const reads = { count: 0 }
      const socket = serve([], tvs)
      server.use(
        graphql.query('VisitorDevices', () => {
          reads.count += 1
          return HttpResponse.json({ data: devicesData(tvs) })
        }),
      )
      if (read === 'failed') server.use(graphql.query('SharedWithHousehold', serverFailure))
      renderAppAt(VISITORS)
      await screen.findByRole('button', { name: 'Unlink Living room TV' })
      await followingShareChanges(socket)
      await waitFor(() => expect(reads.count).toBeGreaterThanOrEqual(2))
      tvs.splice(0)

      socket.publish(
        'ProfileShareChanged',
        shareChanged(
          'unseen',
          liveShare({
            id: 'unseen',
            status: 'ENDED',
            ...HIDDEN_ONCE_OVER,
          }),
        ),
      )

      expect(await screen.findByText('No visitor has linked a TV to Smith Family.')).toBeVisible()
    },
  )

  it('shouldListAProfileFirstWhenItIsAcceptedElsewhereWhileThePageIsOpen', async () => {
    const { socket } = await openWithAShareOfAlex()

    socket.publish('ProfileShareChanged', shareChanged(robin.id, robin))

    await waitFor(() =>
      expect(sharedNames()).toEqual([
        "Stop sharing Robin's Profile",
        "Stop sharing Alex's Profile",
      ]),
    )
  })

  it('shouldTakeAShareOutWhenItEndsElsewhere', async () => {
    const { socket } = await openWithAShareOfAlex()

    socket.publish(
      'ProfileShareChanged',
      shareChanged(SHARE_ID, liveShare({ status: 'ENDED', ...HIDDEN_ONCE_OVER })),
    )

    expect(
      await screen.findByText('No Profile from another Household is shared with Smith Family.'),
    ).toBeVisible()
  })

  it('shouldCloseTheConfirmationAndSaySoWhenTheShareEndsElsewhereMeanwhile', async () => {
    const { socket, user } = await openWithAShareOfAlex()
    await user.click(screen.getByRole('button', { name: "Stop sharing Alex's Profile" }))

    socket.publish(
      'ProfileShareChanged',
      shareChanged(SHARE_ID, liveShare({ status: 'ENDED', ...HIDDEN_ONCE_OVER })),
    )

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await noticed("Alex's Profile is no longer shared with Smith Family.")
    expect(
      screen.getByRole('heading', { level: 1, name: 'Shared with Smith Family' }),
    ).toHaveFocus()
  })

  it('shouldCloseTheConfirmationAndSaySoWhenTheTvIsUnlinkedElsewhereMeanwhile', async () => {
    const tvs = [device()]
    const { user } = await openWithAShareOfAlex(tvs)
    await user.click(await screen.findByRole('button', { name: 'Unlink Living room TV' }))

    tvs.splice(0)
    comeBackOnline()

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await noticed('Living room TV is no longer linked to Smith Family.')
    expect(
      screen.getByRole('heading', { level: 1, name: 'Shared with Smith Family' }),
    ).toHaveFocus()
  })

  it('shouldMoveFocusToTheHeadingWhenTheShareTheAdminIsOnEndsElsewhere', async () => {
    const { socket } = await openWithAShareOfAlex()
    act(() => screen.getByRole('button', { name: "Stop sharing Alex's Profile" }).focus())

    socket.publish(
      'ProfileShareChanged',
      shareChanged(SHARE_ID, liveShare({ status: 'ENDED', ...HIDDEN_ONCE_OVER })),
    )

    await screen.findByText('No Profile from another Household is shared with Smith Family.')
    await waitFor(() =>
      expect(
        screen.getByRole('heading', { level: 1, name: 'Shared with Smith Family' }),
      ).toHaveFocus(),
    )
  })

  it('shouldReadTheTvsAgainWhenTheShareOfSomeonesPersonalProfileEnds', async () => {
    const tvs = [device()]
    const reads = { count: 0 }
    const socket = serve([share({ profile: sharedProfile({ personalProfile: true }) })])
    server.use(
      graphql.query('VisitorDevices', () => {
        reads.count += 1
        return HttpResponse.json({ data: devicesData(tvs) })
      }),
    )
    renderAppAt(VISITORS)
    await screen.findByRole('button', { name: 'Unlink Living room TV' })
    await followingShareChanges(socket)
    // The first read, and the read that the page makes once it follows share changes.
    await waitFor(() => expect(reads.count).toBeGreaterThanOrEqual(2))
    // The server unlinks the TVs that the person linked here as it ends the share.
    tvs.splice(0)
    const readsBeforeTheEnd = reads.count

    socket.publish(
      'ProfileShareChanged',
      shareChanged(SHARE_ID, liveShare({ status: 'ENDED', ...HIDDEN_ONCE_OVER })),
    )

    expect(await screen.findByText('No visitor has linked a TV to Smith Family.')).toBeVisible()
    expect(reads.count).toBeGreaterThan(readsBeforeTheEnd)
  })

  // The Account's own TV here turns into a visitor's when the Account moves to another Household.
  it('shouldShowTheTvsOfAMemberWhoBecomesAVisitor', async () => {
    const tvs: DeviceNode[] = []
    const { socket } = await openWithAShareOfAlex(tvs)
    expect(await screen.findByText('No visitor has linked a TV to Smith Family.')).toBeVisible()
    tvs.push(device({ displayName: 'Attic TV', authorizingAccountDisplayName: 'Robin' }))

    socket.publish(
      'ProfileShareChanged',
      shareChanged(robin.id, {
        ...robin,
        profile: sharedProfile({ id: 'robin', name: 'Robin', personalProfile: true }),
      }),
    )

    expect(await screen.findByRole('button', { name: 'Unlink Attic TV' })).toBeVisible()
  })

  // The two lists are read apart, so the one of the Profiles can know of the move first.
  it('shouldShowTheTvsOfANewVisitorWhenAReadListedTheirProfileBeforeTheTvs', async () => {
    const profile = sharedProfile({ personalProfile: true })
    const tvs: DeviceNode[] = []
    const { socket } = await openWithAShareOfAlex(tvs, share({ profile }))
    expect(await screen.findByText('No visitor has linked a TV to Smith Family.')).toBeVisible()
    tvs.push(device({ displayName: 'Attic TV' }))

    socket.publish(
      'ProfileShareChanged',
      shareChanged(SHARE_ID, liveShare({ status: 'ACTIVE', profile })),
    )

    expect(await screen.findByRole('button', { name: 'Unlink Attic TV' })).toBeVisible()
  })

  it('shouldKeepEveryLoadedTvWhenARequestWaitsForADecision', async () => {
    const socket = serve([share()])
    const reads = { first: 0 }
    server.use(
      graphql.query('VisitorDevices', ({ variables }) => {
        if (variables.after) {
          return HttpResponse.json({
            data: devicesData([device({ id: 'attic', displayName: 'Attic TV' })]),
          })
        }
        reads.first += 1
        return HttpResponse.json({ data: devicesData([device()], true) })
      }),
    )
    const { user } = renderAppAt(VISITORS)
    await followingShareChanges(socket)
    await waitFor(() => expect(reads.first).toBeGreaterThanOrEqual(2))
    await user.click(await screen.findByRole('button', { name: 'Load more TVs' }))
    await screen.findByRole('button', { name: 'Unlink Attic TV' })
    const readsBefore = reads.first

    socket.publish('ProfileShareChanged', shareChanged(robin.id, { ...robin, status: 'PENDING' }))
    socket.publish('ProfileShareChanged', shareChanged(robin.id, robin))
    await screen.findByRole('button', { name: "Stop sharing Robin's Profile" })

    expect(screen.getByRole('button', { name: 'Unlink Attic TV' })).toBeVisible()
    expect(reads.first).toBe(readsBefore)
  })

  it('shouldNotSayThatNothingIsHereWhileMoreIsLeftToLoad', async () => {
    const data = sharesData([share()])
    data.householdShares.pageInfo.hasNextPage = true
    const socket = serve()
    server.use(
      graphql.query('SharedWithHousehold', answerWith(data)),
      graphql.query('VisitorDevices', answerWith(devicesData([device()], true))),
      graphql.mutation('RevokeDeviceRegistration', () =>
        HttpResponse.json({ data: revokedPayload() }),
      ),
    )
    const { user } = renderAppAt(VISITORS)
    await screen.findByRole('button', { name: "Stop sharing Alex's Profile" })
    await followingShareChanges(socket)

    socket.publish(
      'ProfileShareChanged',
      shareChanged(SHARE_ID, liveShare({ status: 'ENDED', ...HIDDEN_ONCE_OVER })),
    )
    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: "Stop sharing Alex's Profile" }),
      ).not.toBeInTheDocument(),
    )
    await user.click(screen.getByRole('button', { name: 'Unlink Living room TV' }))
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Unlink' }))
    await noticed('Living room TV unlinked.')

    expect(screen.getByRole('button', { name: 'Load more Profiles' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Load more TVs' })).toBeVisible()
    expect(screen.queryByText(/^No Profile from another Household/)).not.toBeInTheDocument()
    expect(screen.queryByText(/^No visitor has linked a TV/)).not.toBeInTheDocument()
  })

  it('shouldTakeThePersonsTvsOffTheListWhenTheirShareEndsWhileAReadOfTheTvsIsOnItsWay', async () => {
    const tvs = [device()]
    const socket = serve([share({ profile: sharedProfile({ personalProfile: true }) })])
    const reads = readsThatCanBeHeld(() => devicesData(tvs))
    server.use(graphql.query('VisitorDevices', reads.resolver))
    renderAppAt(VISITORS)
    await screen.findByRole('button', { name: 'Unlink Living room TV' })
    await followingShareChanges(socket)
    const fromBeforeTheEnd = reads.holdNext()
    comeBackOnline()
    await fromBeforeTheEnd.arrived
    // The server unlinks the TVs that the person linked here as it ends the share.
    tvs.splice(0)

    socket.publish(
      'ProfileShareChanged',
      shareChanged(SHARE_ID, liveShare({ status: 'ENDED', ...HIDDEN_ONCE_OVER })),
    )
    expect(
      await screen.findByText('No Profile from another Household is shared with Smith Family.'),
    ).toBeVisible()
    fromBeforeTheEnd.release()

    expect(await screen.findByText('No visitor has linked a TV to Smith Family.')).toBeVisible()
  })

  it('shouldKeepTheTvsOnScreenWhenTheReadAfterAShareEndsFails', async () => {
    const tvs = { calls: 0, answer: answerWith(devicesData([device()])) }
    const socket = serve([share({ profile: sharedProfile({ personalProfile: true }) })])
    server.use(
      graphql.query('VisitorDevices', () => {
        tvs.calls += 1
        return tvs.answer()
      }),
    )
    renderAppAt(VISITORS)
    const tv = await screen.findByRole('button', { name: 'Unlink Living room TV' })
    await followingShareChanges(socket)
    // The first read, and the read that the page makes once it follows share changes.
    await waitFor(() => expect(tvs.calls).toBeGreaterThanOrEqual(2))
    tvs.answer = serverFailure
    const readsBeforeTheEnd = tvs.calls

    socket.publish(
      'ProfileShareChanged',
      shareChanged(SHARE_ID, liveShare({ status: 'ENDED', ...HIDDEN_ONCE_OVER })),
    )
    await waitFor(() => expect(tvs.calls).toBeGreaterThan(readsBeforeTheEnd))
    // The server unlinked the TV as it ended the share, and its next answer says so.
    const fresh = heldAnswer(devicesData())
    tvs.answer = fresh.answer
    await comeBackOnlineUntil(tvs, tvs.calls + 1)

    expect(tv).toBeInTheDocument()
    expect(
      screen.queryByText("Couldn't load the TVs linked to Smith Family."),
    ).not.toBeInTheDocument()
    fresh.release()
    expect(await screen.findByText('No visitor has linked a TV to Smith Family.')).toBeVisible()
  })

  it('shouldReadTheTvsAgainWhenAPersonalProfilesShareEndsAfterAReadTookItOut', async () => {
    const shares = [
      share({ profile: sharedProfile({ personalProfile: true }) }),
      share({
        id: 'mara',
        profileId: 'mara',
        profile: sharedProfile({ id: 'mara', name: 'Mara' }),
      }),
    ]
    const tvs = [device()]
    const socket = serve(shares, tvs)
    server.use(
      graphql.mutation('EndProfileShare', () => {
        // Alex's share ends elsewhere between the page's reads after ending Mara's: the read of
        // the shares leaves both out, and the read of the TVs still lists Alex's TV.
        shares.splice(0)
        return HttpResponse.json({ data: { endProfileShare: endedPayload() } })
      }),
    )
    const { user } = renderAppAt(VISITORS)
    await screen.findByRole('button', { name: 'Unlink Living room TV' })
    await followingShareChanges(socket)
    await user.click(await screen.findByRole('button', { name: "Stop sharing Mara's Profile" }))
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Stop sharing' }),
    )
    await noticed("You stopped sharing Mara's Profile with Smith Family.")
    expect(screen.getByRole('button', { name: 'Unlink Living room TV' })).toBeVisible()
    tvs.splice(0)

    socket.publish(
      'ProfileShareChanged',
      shareChanged(SHARE_ID, liveShare({ status: 'ENDED', ...HIDDEN_ONCE_OVER })),
    )

    expect(await screen.findByText('No visitor has linked a TV to Smith Family.')).toBeVisible()
  })

  it('shouldReadTheTvsAgainWhenAPersonalProfilesShareEndsBeforeThePageShowsTheReadThatListsIt', async () => {
    const leo = share({
      id: 'leo',
      profileId: 'leo',
      profile: sharedProfile({ id: 'leo', name: 'Leo', personalProfile: true }),
    })
    const held = { shares: [share()] }
    const tvs: DeviceNode[] = []
    const socket = serve([], tvs)
    const reads = readsThatCanBeHeld(() => sharesData(held.shares))
    server.use(graphql.query('SharedWithHousehold', reads.resolver))
    const { apolloClient } = renderAppAt(VISITORS)
    await screen.findByRole('button', { name: "Stop sharing Alex's Profile" })
    await followingShareChanges(socket)
    // While the browser is offline, Leo's Personal Profile is shared here and Leo links a TV.
    held.shares = [leo, share()]
    tvs.push(device({ displayName: 'Guest room TV', authorizingAccountDisplayName: 'Leo' }))
    const read = reads.holdNext()
    comeBackOnline()
    await read.arrived
    await screen.findByRole('button', { name: 'Unlink Guest room TV' })
    // Apollo tells the page's query about a cache write a task later. Leo's share ends as soon as
    // the cache holds the answer that lists Leo, so the end arrives before the page has drawn Leo.
    const stopWatching = apolloClient.cache.watch<SharedWithHouseholdQuery>({
      query: SharedWithHouseholdDocument,
      variables: { householdId: HOUSEHOLD_ID },
      optimistic: true,
      callback: ({ result }) => {
        if (!result?.householdShares?.edges?.some((edge) => edge?.node?.id === leo.id)) return
        stopWatching()
        // The server unlinks the TV that Leo linked here as it ends Leo's share.
        held.shares = [share()]
        tvs.splice(0)
        socket.publish(
          'ProfileShareChanged',
          shareChanged(
            leo.id,
            liveShare({ id: leo.id, profileId: 'leo', status: 'ENDED', ...HIDDEN_ONCE_OVER }),
          ),
        )
      },
    })

    read.release()

    expect(await screen.findByText('No visitor has linked a TV to Smith Family.')).toBeVisible()
    expect(sharedNames()).toEqual(["Stop sharing Alex's Profile"])
  })

  it('shouldLeaveOutAProfileOfTheHouseholdsOwnWhenItsShareChanges', async () => {
    const { socket } = await openWithAShareOfAlex()

    socket.publish(
      'ProfileShareChanged',
      shareChanged(
        'own',
        liveShare({ id: 'own', profileId: 'own', visitingProfile: false, status: 'ACTIVE' }),
      ),
    )
    socket.publish('ProfileShareChanged', shareChanged(robin.id, robin))

    await waitFor(() =>
      expect(sharedNames()).toEqual([
        "Stop sharing Robin's Profile",
        "Stop sharing Alex's Profile",
      ]),
    )
  })

  describe('while a read of the shares is on its way', () => {
    const mara = share({
      id: 'mara',
      profileId: 'mara',
      profile: sharedProfile({ id: 'mara', name: 'Mara' }),
    })
    const leo = liveShare({
      id: 'leo',
      profileId: 'leo',
      status: 'ACTIVE',
      profile: sharedProfile({ id: 'leo', name: 'Leo' }),
    })

    // The shares the server holds; each read answers with them as they stood when it arrived.
    async function openWithAReadOnItsWay() {
      const held = { shares: [share()] }
      const socket = serve()
      const reads = readsThatCanBeHeld(() => sharesData(held.shares))
      server.use(graphql.query('SharedWithHousehold', reads.resolver))
      renderAppAt(VISITORS)
      await screen.findByRole('button', { name: "Stop sharing Alex's Profile" })
      await followingShareChanges(socket)
      // Mara's share shows that the held read has answered.
      held.shares = [mara, ...held.shares]
      const read = reads.holdNext()
      comeBackOnline()
      await read.arrived
      return { held, socket, release: read.release }
    }

    it('shouldKeepAProfileAcceptedElsewhereWhenAReadSentBeforeItAnswers', async () => {
      const { held, socket, release } = await openWithAReadOnItsWay()

      held.shares = [leo, ...held.shares]
      socket.publish('ProfileShareChanged', shareChanged(leo.id, leo))
      await screen.findByRole('button', { name: "Stop sharing Leo's Profile" })
      release()

      await screen.findByRole('button', { name: "Stop sharing Mara's Profile" })
      expect(sharedNames()).toEqual([
        "Stop sharing Leo's Profile",
        "Stop sharing Mara's Profile",
        "Stop sharing Alex's Profile",
      ])
    })

    it('shouldLeaveOutAShareThatEndedElsewhereWhenAReadSentBeforeItsEndAnswers', async () => {
      const { held, socket, release } = await openWithAReadOnItsWay()

      held.shares = [mara]
      socket.publish(
        'ProfileShareChanged',
        shareChanged(SHARE_ID, liveShare({ status: 'ENDED', ...HIDDEN_ONCE_OVER })),
      )
      await waitFor(() =>
        expect(
          screen.queryByRole('button', { name: "Stop sharing Alex's Profile" }),
        ).not.toBeInTheDocument(),
      )
      release()

      await screen.findByRole('button', { name: "Stop sharing Mara's Profile" })
      expect(sharedNames()).toEqual(["Stop sharing Mara's Profile"])
    })
  })

  it('shouldLeaveAShareRequestOutOfSharedWithUsWhenItIsNotYetAccepted', async () => {
    const { socket } = await openWithAShareOfAlex()

    socket.publish('ProfileShareChanged', shareChanged(robin.id, { ...robin, status: 'PENDING' }))
    socket.publish(
      'ProfileShareChanged',
      shareChanged(SHARE_ID, liveShare({ status: 'ENDED', ...HIDDEN_ONCE_OVER })),
    )

    expect(
      await screen.findByText('No Profile from another Household is shared with Smith Family.'),
    ).toBeVisible()
  })
})

function endedPayload() {
  return {
    __typename: 'EndProfileSharePayload',
    share: { __typename: 'ProfileShare', id: SHARE_ID, status: 'ENDED' },
    userErrors: [],
  }
}

function revokedPayload() {
  return {
    revokeDeviceRegistration: {
      __typename: 'RevokeDeviceRegistrationPayload',
      registrationId: DEVICE_ID,
      userErrors: [],
    },
  }
}

// The confirmation holds a status of its own while a request is on its way, so the page's notice
// is the one status only once the confirmation has closed.
async function noticed(text: string) {
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(text))
}
