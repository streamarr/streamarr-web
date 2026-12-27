import type { Page } from '@playwright/test'
import { ROBIN, type ManagedProfile } from './settingsProfiles'

export const PASSWORD = 'correct horse battery'
const CODE = 'mgr-4f9c2d7e81b04c6f9a3d5e8c7b2a1f06'
const DAY = 24 * 60 * 60 * 1000

export interface Manager {
  accountId: string
  displayName: string
  source: 'DIRECT' | 'DERIVED'
  reader: boolean
}
interface Invitation {
  id: string
  recipientEmail: string
  inviterAccountId: string
  inviterDisplayName: string
  status: 'PENDING' | 'ACCEPTED' | 'DECLINED' | 'CANCELED'
  addressedToReader: boolean
}
interface Share {
  household: string
  status: 'PENDING' | 'ACTIVE'
  requestedByReader?: boolean
}

export const ALEX_MANAGES: Manager = {
  accountId: 'account-1',
  displayName: 'Alex',
  source: 'DIRECT',
  reader: true,
}
export const KIM_MANAGES: Manager = {
  accountId: 'account-kim',
  displayName: 'Kim',
  source: 'DIRECT',
  reader: false,
}

export function invitationTo(
  recipientEmail: string,
  overrides: Partial<Invitation> = {},
): Invitation {
  return {
    id: `invitation-to-${recipientEmail}`,
    recipientEmail,
    inviterAccountId: ALEX_MANAGES.accountId,
    inviterDisplayName: ALEX_MANAGES.displayName,
    status: 'PENDING',
    addressedToReader: false,
    ...overrides,
  }
}

/**
 * Answers who manages Robin's Profile and changes that, on top of `serveSettingsProfiles`, whose
 * list of managed `profiles` it changes too. A test sees and changes the rest in what it returns.
 */
export async function serveManagers(
  page: Page,
  profiles: ManagedProfile[],
  {
    managers = [ALEX_MANAGES],
    invitations = [] as Invitation[],
    shares = [] as Share[],
    profileName = ROBIN.name,
  } = {},
) {
  const state = { managers, invitations, shares, confirmed: false, lookUps: 0 }
  const details = (invitation: Invitation) => ({
    __typename: 'ManagerInvitationDetails',
    profileId: ROBIN.id,
    profileName,
    expiresAt: new Date(Date.now() + 7 * DAY).toISOString(),
    ...invitation,
  })
  const leave = () => {
    profiles.splice(0, profiles.length, ...profiles.filter(({ id }) => id !== ROBIN.id))
  }
  const answer = (id: string, status: 'ACCEPTED' | 'DECLINED' | 'CANCELED') => {
    state.invitations = state.invitations.map((each) =>
      each.id === id ? { ...each, status } : each,
    )
    return {
      invitation: details(state.invitations.find((each) => each.id === id)!),
      userErrors: [],
    }
  }
  const answers: Record<string, (input: Record<string, string>) => object> = {
    ProfileManagers: () => ({
      profileManagers: {
        __typename: 'ProfileManagerConnection',
        edges: state.managers.map((node) => ({
          __typename: 'ProfileManagerEdge',
          node: { __typename: 'ProfileManagerDetails', ...node },
        })),
      },
      pendingManagerInvitationsForProfile: {
        __typename: 'ManagerInvitationConnection',
        edges: state.invitations
          .filter(({ status }) => status === 'PENDING')
          .map((each) => ({ __typename: 'ManagerInvitationEdge', node: details(each) })),
      },
    }),
    ProfileShares: () => ({
      profileShares: {
        __typename: 'ProfileShareConnection',
        edges: state.shares.map(({ household, status, requestedByReader = false }) => ({
          __typename: 'ProfileShareEdge',
          cursor: household,
          orderKey: household,
          node: {
            __typename: 'ProfileShare',
            id: `share-with-${household}`,
            householdId: household === 'Smith Family' ? 'household-1' : `household-${household}`,
            status,
            requiredByAccountMembership: false,
            expiresAt: null,
            endedAt: null,
            invalidationReason: null,
            requestedByReader,
            household: { __typename: 'HouseholdSummary', id: `id-${household}`, name: household },
          },
        })),
        pageInfo: { __typename: 'PageInfo', hasNextPage: false, endCursor: null },
      },
    }),
    InviteProfileManager: ({ recipientEmail }) => {
      const invitation = invitationTo(recipientEmail)
      state.invitations = [invitation, ...state.invitations]
      return {
        inviteProfileManager: {
          issued: {
            __typename: 'IssuedManagerInvitation',
            code: CODE,
            invitation: details(invitation),
          },
          userErrors: [],
        },
      }
    },
    CancelManagerInvitation: ({ invitationId }) => ({
      cancelManagerInvitation: answer(invitationId, 'CANCELED'),
    }),
    RemoveProfileManager: ({ accountId }) => {
      state.managers = state.managers.filter((each) => each.accountId !== accountId)
      return { removeProfileManager: { profileId: ROBIN.id, userErrors: [] } }
    },
    RelinquishProfileManagement: () => {
      leave()
      return { relinquishProfileManagement: { profileId: ROBIN.id, userErrors: [] } }
    },
    DeleteProfile: () => {
      if (!state.confirmed) throw new Error('The password was not confirmed.')
      leave()
      return { deleteProfile: { deletedProfileId: ROBIN.id, userErrors: [] } }
    },
    ManagerInvitation: ({ invitationId }) => {
      const found = state.invitations.find(({ id }) => id === invitationId)
      return { managerInvitation: found ? details(found) : null }
    },
    LookUpManagerInvitationCode: ({ code }) => {
      state.lookUps += 1
      return {
        lookUpManagerInvitationCode: {
          invitation: code === CODE ? details(state.invitations[0]) : null,
          userErrors: [],
        },
      }
    },
    AcceptManagerInvitation: ({ invitationId }) => {
      profiles.push({ ...ROBIN, name: profileName })
      return { acceptManagerInvitation: answer(invitationId, 'ACCEPTED') }
    },
    DeclineManagerInvitation: ({ invitationId }) => ({
      declineManagerInvitation: answer(invitationId, 'DECLINED'),
    }),
  }
  await page.route('**/api/auth/reauth', (route) => {
    const { password } = route.request().postDataJSON() as { password: string }
    if (password !== PASSWORD)
      return route.fulfill({
        status: 401,
        json: { code: 'INVALID_CREDENTIALS', message: 'Invalid email or password.' },
      })
    state.confirmed = true
    return route.fulfill({
      json: { accessTokenExpiresAt: new Date(Date.now() + DAY).toISOString(), scope: 'profile' },
    })
  })
  await page.route('**/graphql', (route) => {
    const { operationName, variables } = route.request().postDataJSON() as {
      operationName?: string
      variables?: Record<string, string> & { input?: Record<string, string> }
    }
    const respond = answers[operationName ?? '']
    if (!respond) return route.fallback()
    return route.fulfill({ json: { data: respond(variables?.input ?? variables ?? {}) } })
  })
  return state
}

/** The link that `serveManagers` answers for. */
export const LINK_PATH = `/manager-invitation?code=${CODE}`
