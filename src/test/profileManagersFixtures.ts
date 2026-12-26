import { graphql, http, HttpResponse } from 'msw'
import type {
  CancelManagerInvitationMutation,
  CancelManagerInvitationMutationVariables,
  DeleteProfileMutation,
  DeleteProfileMutationVariables,
  InviteProfileManagerMutation,
  InviteProfileManagerMutationVariables,
  ManagerInvitationFieldsFragment,
  ProfileManagersQuery,
  ProfileManagersQueryVariables,
  ProfileSharesQueryVariables,
  RelinquishProfileManagementMutation,
  RelinquishProfileManagementMutationVariables,
  RemoveProfileManagerMutation,
  RemoveProfileManagerMutationVariables,
} from '../graphql/generated/graphql'
import { sharesData, type ShareNode } from './profileShareFixtures'
import type { TestProfile } from './settingsProfiles'

type ManagerEdge = ProfileManagersQuery['profileManagers']['edges'][number]
type InvitationEdge = ProfileManagersQuery['pendingManagerInvitationsForProfile']['edges'][number]
export type ManagerNode = ManagerEdge['node']

const DAY = 24 * 60 * 60 * 1000

/** Alex as a manager, who reads the list. */
export const ALEX_MANAGES: ManagerNode = {
  __typename: 'ProfileManagerDetails',
  accountId: '11111111-1111-1111-1111-111111111111',
  displayName: 'Alex',
  source: 'DIRECT',
  reader: true,
}
/** Kim, whom someone once invited. */
export const KIM_MANAGES: ManagerNode = {
  ...ALEX_MANAGES,
  accountId: '88888888-8888-8888-8888-888888888888',
  displayName: 'Kim',
  reader: false,
}

/** An invitation of Alex to Jo that waits, as the Profile's managers read it. */
export function managerInvitation(
  overrides: Partial<ManagerInvitationFieldsFragment> = {},
): ManagerInvitationFieldsFragment {
  return {
    __typename: 'ManagerInvitationDetails',
    id: 'invitation-to-jo',
    profileId: '44444444-4444-4444-4444-444444444444',
    profileName: 'Robin',
    inviterAccountId: ALEX_MANAGES.accountId,
    inviterDisplayName: 'Alex',
    recipientEmail: 'jo@example.com',
    status: 'PENDING',
    expiresAt: new Date(Date.now() + 7 * DAY).toISOString(),
    addressedToReader: false,
    ...overrides,
  }
}

/** A manager's edge: the Account whose own Profile it is sorts first, then the others by name. */
export function managerEdge(node: ManagerNode): ManagerEdge {
  const orderKey = `${node.source === 'DERIVED' ? 0 : 1}-${node.displayName}`
  return { __typename: 'ProfileManagerEdge', cursor: `at-${orderKey}`, orderKey, node }
}

/** A waiting invitation's edge at position `at` of its list, whose newest invitation comes first. */
export function invitationEdge(node: ManagerInvitationFieldsFragment, at = 0): InvitationEdge {
  const orderKey = String(at).padStart(3, '0')
  return { __typename: 'ManagerInvitationEdge', cursor: `at-${orderKey}`, orderKey, node }
}

/** Both lists as the server answers them. `moreManagers` says that a page of managers follows. */
export function profileManagersData(
  managers: ManagerNode[],
  invitations: ManagerInvitationFieldsFragment[],
  { moreManagers = false } = {},
): ProfileManagersQuery {
  const managerEdges = managers.map(managerEdge)
  const invitationEdges = invitations.map((node, index) => invitationEdge(node, index + 1))
  return {
    profileManagers: {
      __typename: 'ProfileManagerConnection',
      edges: managerEdges,
      pageInfo: { hasNextPage: moreManagers, endCursor: managerEdges.at(-1)?.cursor ?? null },
    },
    pendingManagerInvitationsForProfile: {
      __typename: 'ManagerInvitationConnection',
      edges: invitationEdges,
      pageInfo: { hasNextPage: false, endCursor: invitationEdges.at(-1)?.cursor ?? null },
    },
  }
}

/** The managers of each Profile and what waits for it, which these handlers change as the server would. */
export interface ServedManagers {
  managed: TestProfile[]
  /** The managers of a Profile by its id; Alex alone where nothing is set. */
  managers: Map<string, ManagerNode[]>
  /** Whether each Profile has more managers than the server sends. */
  moreManagers: boolean
  /** The invitations that wait, newest first. */
  invitations: ManagerInvitationFieldsFragment[]
  /** Each Profile's shares and share requests, by its id; none where nothing is set. */
  shares: Map<string, ShareNode[]>
  /** The Profile of each read of both lists that reached the server. */
  managersRead: string[]
  /** Each change of the managers that reached the server, with the Profile that it names. */
  managerChanges: string[][]
  /** Why the server refuses that a manager leaves, or null when the Profile doesn't need them. */
  managerNeeded: string | null
  /** Whether the person has confirmed their password, as the deletion of a Profile needs. */
  passwordConfirmed: boolean
}

/** The password of Alex's Account. */
export const PASSWORD = 'correct horse battery'

/** The code of every invitation that these handlers issue. */
export const INVITATION_CODE = 'mgr-4f9c2d7e81'

/** Answers who manages a Profile, and nothing to an Account that doesn't. */
export function profileManagerHandlers(state: ServedManagers) {
  const manages = (id: string) => state.managed.some((each) => each.id === id)
  const managersOf = (id: string) => state.managers.get(id) ?? [ALEX_MANAGES]
  const nameOf = (id: string) => state.managed.find((each) => each.id === id)?.name ?? id
  const refusalFor = (id: string) =>
    manages(id)
      ? null
      : { __typename: 'ProfileNotFoundError' as const, message: 'Profile not found.' }

  return [
    graphql.query<ProfileManagersQuery, ProfileManagersQueryVariables>(
      'ProfileManagers',
      ({ variables: { profileId } }) => {
        const id = String(profileId)
        state.managersRead.push(nameOf(id))
        return HttpResponse.json({
          data: profileManagersData(
            manages(id) ? managersOf(id) : [],
            state.invitations.filter((each) => manages(id) && each.profileId === id),
            { moreManagers: state.moreManagers },
          ),
        })
      },
    ),
    graphql.mutation<InviteProfileManagerMutation, InviteProfileManagerMutationVariables>(
      'InviteProfileManager',
      ({ variables: { input } }) => {
        const id = String(input.profileId)
        const email = input.recipientEmail.trim()
        state.managerChanges.push(['invite', nameOf(id), email])
        const refusal =
          refusalFor(id) ??
          (email.includes('@')
            ? null
            : {
                __typename: 'EmailInvalidError' as const,
                message: 'Enter a valid email address.',
              })
        if (refusal) {
          return HttpResponse.json({
            data: { inviteProfileManager: { issued: null, userErrors: [refusal] } },
          })
        }
        const invitation = managerInvitation({
          id: `invitation-${state.managerChanges.length}`,
          profileId: id,
          profileName: nameOf(id),
          recipientEmail: email,
        })
        // A new invitation to an address takes the place of the one that waits.
        state.invitations = [
          invitation,
          ...state.invitations.filter(
            (each) =>
              each.profileId !== id || each.recipientEmail.toLowerCase() !== email.toLowerCase(),
          ),
        ]
        return HttpResponse.json({
          data: {
            inviteProfileManager: {
              issued: {
                __typename: 'IssuedManagerInvitation',
                code: INVITATION_CODE,
                invitation,
              },
              userErrors: [],
            },
          },
        })
      },
    ),
    graphql.mutation<CancelManagerInvitationMutation, CancelManagerInvitationMutationVariables>(
      'CancelManagerInvitation',
      ({ variables: { input } }) => {
        const canceled = state.invitations.find(({ id }) => id === input.invitationId)
        state.managerChanges.push([
          'cancel',
          canceled?.recipientEmail ?? String(input.invitationId),
        ])
        if (!canceled) {
          return HttpResponse.json({
            data: {
              cancelManagerInvitation: {
                invitation: null,
                userErrors: [
                  {
                    __typename: 'InvitationNotPendingError',
                    message: 'That invitation no longer waits for an answer.',
                  },
                ],
              },
            },
          })
        }
        state.invitations = state.invitations.filter((each) => each !== canceled)
        return HttpResponse.json({
          data: {
            cancelManagerInvitation: {
              invitation: { ...canceled, status: 'CANCELED' },
              userErrors: [],
            },
          },
        })
      },
    ),
    graphql.mutation<RemoveProfileManagerMutation, RemoveProfileManagerMutationVariables>(
      'RemoveProfileManager',
      ({ variables: { input } }) => {
        const id = String(input.profileId)
        const removed = managersOf(id).find(({ accountId }) => accountId === input.accountId)
        state.managerChanges.push(['remove', nameOf(id), removed?.displayName ?? 'nobody'])
        const refusal =
          refusalFor(id) ??
          (removed
            ? null
            : {
                __typename: 'NotAManagerError' as const,
                message: 'That Account does not manage the Profile.',
              })
        if (!refusal) {
          state.managers.set(
            id,
            managersOf(id).filter((each) => each !== removed),
          )
          state.invitations = state.invitations.filter(
            (each) => each.profileId !== id || each.inviterAccountId !== removed?.accountId,
          )
        }
        return HttpResponse.json({
          data: {
            removeProfileManager: refusal
              ? { profileId: null, userErrors: [refusal] }
              : { profileId: id, userErrors: [] },
          },
        })
      },
    ),
    graphql.mutation<
      RelinquishProfileManagementMutation,
      RelinquishProfileManagementMutationVariables
    >('RelinquishProfileManagement', ({ variables: { input } }) => {
      const id = String(input.profileId)
      state.managerChanges.push(['stop', nameOf(id)])
      const refusal = manages(id)
        ? state.managerNeeded && {
            __typename: 'ProfileRequiresEligibleManagerError' as const,
            message: state.managerNeeded,
          }
        : {
            __typename: 'ManagementAlreadyRemovedError' as const,
            message: 'You no longer manage that Profile.',
          }
      if (!refusal) state.managed = state.managed.filter((each) => each.id !== id)
      return HttpResponse.json({
        data: {
          relinquishProfileManagement: refusal
            ? { profileId: null, userErrors: [refusal] }
            : { profileId: id, userErrors: [] },
        },
      })
    }),
    graphql.query<object, ProfileSharesQueryVariables>(
      'ProfileShares',
      ({ variables: { profileId } }) => {
        const id = String(profileId)
        return HttpResponse.json({
          data: sharesData(manages(id) ? (state.shares.get(id) ?? []) : []),
        })
      },
    ),
    http.post('/api/auth/reauth', async ({ request }) => {
      const { password } = (await request.json()) as { password: string }
      if (password !== PASSWORD) {
        return HttpResponse.json(
          { code: 'INVALID_CREDENTIALS', message: 'Invalid email or password.' },
          { status: 401 },
        )
      }
      state.passwordConfirmed = true
      return HttpResponse.json({
        accessTokenExpiresAt: new Date(Date.now() + DAY / 24).toISOString(),
        scope: 'profile',
      })
    }),
    graphql.mutation<DeleteProfileMutation, DeleteProfileMutationVariables>(
      'DeleteProfile',
      ({ variables: { input } }) => {
        const id = String(input.profileId)
        state.managerChanges.push(['delete', nameOf(id)])
        const kept =
          (state.shares.get(id) ?? []).length > 0 ||
          managersOf(id).length > 1 ||
          state.invitations.some(({ profileId }) => profileId === id)
        const refusal =
          refusalFor(id) ??
          (state.passwordConfirmed
            ? null
            : {
                __typename: 'ReauthenticationRequiredError' as const,
                message: 'Confirm your password before retrying this action.',
              }) ??
          (kept
            ? {
                __typename: 'ProfileNotDeletableError' as const,
                message:
                  'Deletion needs an unlinked, unshared Profile with you as its only manager and no invitation to manage it waiting.',
              }
            : null)
        if (!refusal) state.managed = state.managed.filter((each) => each.id !== id)
        return HttpResponse.json({
          data: {
            deleteProfile: refusal
              ? { deletedProfileId: null, userErrors: [refusal] }
              : { deletedProfileId: id, userErrors: [] },
          },
        })
      },
    ),
  ]
}
