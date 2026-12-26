import type { Page } from '@playwright/test'
import { routeGraphqlSocket } from './graphqlSocket'
import { ROBIN, type ManagedProfile } from './settingsProfiles'

export const PASSWORD = 'correct horse battery'
const CODE = 'mgr-4f9c2d7e81b04c6f9a3d5e8c7b2a1f06'
const DAY = 24 * 60 * 60 * 1000

export interface Manager {
  accountId: string
  displayName: string
  source: 'DIRECT' | 'DERIVED'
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
}
export const KIM_MANAGES: Manager = {
  accountId: 'account-kim',
  displayName: 'Kim',
  source: 'DIRECT',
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

interface Managed {
  managers: Manager[]
  /** Newest first. */
  invitations: Invitation[]
  shares: Share[]
  /** The Profile's name. */
  profileName: string
  /** The pages that follow the changes, each with the Account that reads it. */
  followers: { reader: string; socket: Awaited<ReturnType<typeof routeGraphqlSocket>> }[]
}

const placed = (typename: string, orderKey: string, node: object) => ({
  __typename: typename,
  cursor: orderKey,
  orderKey,
  node,
})
const removed = (nodeId: string) => ({ __typename: 'RemovedFromList', nodeId })
const WHOLE = { __typename: 'PageInfo', hasNextPage: false, endCursor: null }

/** Has every page whose reader still manages the Profile receive a change, as the server sends it. */
function announce(
  { managers, followers }: Managed,
  operation: 'ProfileManagerChanged' | 'ManagerInvitationChanged',
  placement: (reader: string) => object,
) {
  const field = operation.replace(/^./, (first) => first.toLowerCase())
  for (const { reader, socket } of followers) {
    if (!managers.some(({ accountId }) => accountId === reader)) continue
    socket.publish(operation, {
      data: { [field]: { profileId: ROBIN.id, placement: placement(reader) } },
    })
  }
}

/**
 * Answers who manages Robin's Profile and changes that, on top of `serveSettingsProfiles`, whose
 * list of managed `profiles` it changes too. A test sees and changes the rest in what it returns,
 * and has a second person's page share it as `together`.
 */
export async function serveManagers(
  page: Page,
  profiles: ManagedProfile[],
  {
    managers = [ALEX_MANAGES],
    invitations = [] as Invitation[],
    shares = [] as Share[],
    profileName = ROBIN.name,
    reader = ALEX_MANAGES,
    together = undefined as Managed | undefined,
  } = {},
) {
  const managed = together ?? { managers, invitations, shares, profileName, followers: [] }
  const state = Object.assign(managed, { confirmed: false, lookUps: 0 })
  state.followers.push({ reader: reader.accountId, socket: await routeGraphqlSocket(page) })
  const details = (invitation: Invitation) => ({
    __typename: 'ManagerInvitationDetails',
    profileId: ROBIN.id,
    profileName: state.profileName,
    expiresAt: new Date(Date.now() + 7 * DAY).toISOString(),
    ...invitation,
  })
  const managerEdge = (manager: Manager, readBy: string) =>
    placed('ProfileManagerEdge', `${manager.source === 'DERIVED' ? 0 : 1}-${manager.displayName}`, {
      __typename: 'ProfileManagerDetails',
      ...manager,
      reader: manager.accountId === readBy,
    })
  // The newest invitation has the lowest key, however many came before it.
  const invitationEdge = (invitation: Invitation) =>
    placed(
      'ManagerInvitationEdge',
      String(1000 + state.invitations.indexOf(invitation) - state.invitations.length),
      details(invitation),
    )
  const takeOut = (accountId: string) => {
    state.managers = state.managers.filter((each) => each.accountId !== accountId)
    announce(state, 'ProfileManagerChanged', () => removed(accountId))
    for (const { id, inviterAccountId, status } of state.invitations)
      if (inviterAccountId === accountId && status === 'PENDING') end(id, 'CANCELED')
  }
  const end = (id: string, status: Invitation['status']) => {
    state.invitations = state.invitations.map((each) =>
      each.id === id ? { ...each, status } : each,
    )
    announce(state, 'ManagerInvitationChanged', () => removed(id))
  }
  const leave = () => {
    profiles.splice(0, profiles.length, ...profiles.filter(({ id }) => id !== ROBIN.id))
  }
  const answer = (id: string, status: 'ACCEPTED' | 'DECLINED' | 'CANCELED') => {
    end(id, status)
    return {
      invitation: details(state.invitations.find((each) => each.id === id)!),
      userErrors: [],
    }
  }
  const answers: Record<string, (input: Record<string, string>) => object> = {
    ProfileManagers: () => ({
      profileManagers: {
        __typename: 'ProfileManagerConnection',
        edges: state.managers.map((each) => managerEdge(each, reader.accountId)),
        pageInfo: WHOLE,
      },
      pendingManagerInvitationsForProfile: {
        __typename: 'ManagerInvitationConnection',
        edges: state.invitations.filter(({ status }) => status === 'PENDING').map(invitationEdge),
        pageInfo: WHOLE,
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
      const invitation = invitationTo(recipientEmail, {
        inviterAccountId: reader.accountId,
        inviterDisplayName: reader.displayName,
      })
      state.invitations = [invitation, ...state.invitations]
      announce(state, 'ManagerInvitationChanged', () => invitationEdge(invitation))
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
      takeOut(accountId)
      return { removeProfileManager: { profileId: ROBIN.id, userErrors: [] } }
    },
    RelinquishProfileManagement: () => {
      takeOut(reader.accountId)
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
  return Object.assign(state, {
    /** The person whom the invitation names declines it. */
    decline: (id: string) => end(id, 'DECLINED'),
  })
}

/** The link that `serveManagers` answers for. */
export const LINK_PATH = `/manager-invitation?code=${CODE}`
