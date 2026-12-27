import type { APIRequestContext, Page } from '@playwright/test'
import { STUB_URL } from './ports'
import { THREE_SHARE_REQUESTS } from './sharingPages'

export const PIN = '4242'
const HOUR = 60 * 60 * 1000

/** A Household's name that is too long for one line of any menu or button. */
export const LONG_NAME = 'The Montgomery-Fitzgerald-Featherstonehaugh Family of Northumberland'

interface Household {
  id: string
  name: string
}

/** Answers one page as the server answers the session of an Account that may watch in two Households. */
export async function serveHouseholds(
  page: Page,
  request: APIRequestContext,
  {
    visiting = false,
    pin = false,
    homeName = 'Smith Family',
  }: { visiting?: boolean; pin?: boolean; homeName?: string } = {},
) {
  const home = { id: 'household-1', name: homeName }
  const cabin = { id: 'household-2', name: 'Cabin' }
  const session = { household: visiting ? cabin : home, profileSelected: true }
  const summary = (household: Household) => ({ __typename: 'HouseholdSummary', ...household })
  const me = () => {
    const alex = {
      __typename: 'SelectableProfile',
      id: 'profile-1',
      name: 'Alex',
      picture: null,
      kind: 'ADULT',
      personal: true,
      pinConfigured: pin,
      locked: false,
      selected: session.profileSelected,
    }
    return {
      __typename: 'Me',
      accountId: 'account-1',
      email: 'sam@streamarr.test',
      displayName: 'Sam',
      serverAdmin: false,
      scope: session.profileSelected ? 'profile' : 'account',
      deviceBound: false,
      householdRole: 'ADMIN',
      household: summary(home),
      contextHousehold: summary(session.household),
      usableHouseholds: {
        __typename: 'UsableHouseholdConnection',
        edges: [home, cabin].map((household) => ({
          __typename: 'UsableHouseholdEdge',
          node: {
            __typename: 'UsableHousehold',
            membership: household === home,
            household: summary(household),
          },
        })),
      },
      selectableProfiles: {
        __typename: 'SelectableProfileConnection',
        edges: [{ __typename: 'SelectableProfileEdge', node: alex }],
      },
      selectedProfile: session.profileSelected ? alex : null,
    }
  }
  const answers: Record<string, () => object> = {
    Me: () => ({ me: me() }),
    PendingShareRequestCount: () => ({
      householdAdministration: {
        __typename: 'HouseholdAdministration',
        pendingShareRequestCount: 3,
      },
    }),
    PendingShareRequests: () => THREE_SHARE_REQUESTS,
    Notifications: () => shareRequestToReview(),
    MarkNotificationsRead: () => ({
      markNotificationsRead: {
        __typename: 'MarkNotificationsReadPayload',
        unreadNotificationCount: 0,
        userErrors: [],
      },
    }),
  }

  await request.post(`${STUB_URL}/__test/mode`, { data: { mode: 'renewable' } })
  await request.post(`${STUB_URL}/api/auth/refresh`)
  await page.route('**/graphql', (route) => {
    const { operationName = '' } = route.request().postDataJSON() as { operationName?: string }
    // What a page plays or lists needs a Profile, and the Account's own reads don't.
    if (!(operationName in answers)) {
      if (session.profileSelected) return route.fallback()
      const code = 'PROFILE_REQUIRED'
      return route.fulfill({
        json: { errors: [{ message: 'A profile must be selected.', extensions: { code } }] },
      })
    }
    return route.fulfill({ json: { data: answers[operationName]() } })
  })
  const tokens = () => ({
    accessTokenExpiresAt: new Date(Date.now() + 600_000).toISOString(),
    scope: session.profileSelected ? 'profile' : 'account',
  })
  await page.route('**/api/auth/select-household', (route) => {
    const { householdId } = route.request().postDataJSON() as { householdId: string }
    session.household = householdId === home.id ? home : cabin
    session.profileSelected = false
    return route.fulfill({ json: tokens() })
  })
  await page.route('**/api/auth/select-profile', (route) => {
    const sent = route.request().postDataJSON() as { pin?: string }
    if (pin && sent.pin !== PIN) {
      const refusal = { code: 'INVALID_PROFILE_PIN', message: 'The PIN is incorrect.' }
      return route.fulfill({ status: 401, json: refusal })
    }
    session.profileSelected = true
    return route.fulfill({ json: tokens() })
  })
  return session
}

function shareRequestToReview() {
  return {
    notifications: {
      __typename: 'NotificationConnection',
      edges: [
        {
          __typename: 'NotificationEdge',
          cursor: 'cursor-001',
          orderKey: 'key-001',
          node: {
            __typename: 'ProfileShareRequestedNotification',
            id: 'share-request-for-mara',
            message: 'Review the request to share the Profile “Mara” with your Household.',
            latestEventAt: new Date(Date.now() - HOUR).toISOString(),
            unread: true,
            expiresAt: new Date(Date.now() + 72 * HOUR).toISOString(),
            resolution: null,
          },
        },
      ],
      pageInfo: { __typename: 'PageInfo', hasNextPage: false, endCursor: 'cursor-001' },
    },
  }
}
