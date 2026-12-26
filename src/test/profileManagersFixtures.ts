import { graphql, HttpResponse } from 'msw'
import type {
  InviteProfileManagerMutation,
  InviteProfileManagerMutationVariables,
  ManagerInvitationFieldsFragment,
  ProfileManagersQuery,
  ProfileManagersQueryVariables,
} from '../graphql/generated/graphql'
import type { TestProfile } from './settingsProfiles'

export type ManagerNode = ProfileManagersQuery['profileManagers']['edges'][number]['node']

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

/** The managers of each Profile and what waits for it, which these handlers change as the server would. */
export interface ServedManagers {
  managed: TestProfile[]
  /** The managers of a Profile by its id; Alex alone where nothing is set. */
  managers: Map<string, ManagerNode[]>
  /** The invitations that wait, newest first. */
  invitations: ManagerInvitationFieldsFragment[]
  /** Each change of the managers that reached the server, with the Profile that it names. */
  managerChanges: string[][]
}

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
        return HttpResponse.json({
          data: {
            profileManagers: {
              __typename: 'ProfileManagerConnection',
              edges: (manages(id) ? managersOf(id) : []).map((node) => ({
                __typename: 'ProfileManagerEdge',
                node,
              })),
            },
            pendingManagerInvitationsForProfile: {
              __typename: 'ManagerInvitationConnection',
              edges: state.invitations
                .filter((each) => manages(id) && each.profileId === id)
                .map((node) => ({ __typename: 'ManagerInvitationEdge', node })),
            },
          },
        })
      },
    ),
    graphql.mutation<InviteProfileManagerMutation, InviteProfileManagerMutationVariables>(
      'InviteProfileManager',
      ({ variables: { input } }) => {
        const id = String(input.profileId)
        const email = input.email.trim()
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
            (each) => each.profileId !== id || each.recipientEmail !== email,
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
  ]
}
