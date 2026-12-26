import { graphql, HttpResponse } from 'msw'
import type {
  AcceptManagerInvitationMutation,
  AcceptManagerInvitationMutationVariables,
  DeclineManagerInvitationMutation,
  DeclineManagerInvitationMutationVariables,
  LookUpManagerInvitationCodeMutation,
  LookUpManagerInvitationCodeMutationVariables,
  ManagerInvitationFieldsFragment,
  ManagerInvitationQuery,
  ManagerInvitationQueryVariables,
} from '../graphql/generated/graphql'
import { INVITATION_CODE, managerInvitation } from './profileManagersFixtures'
import { server } from './server'

/** An invitation of Kim to the reader that waits, as the reader reads it. */
export function receivedInvitation(
  overrides: Partial<ManagerInvitationFieldsFragment> = {},
): ManagerInvitationFieldsFragment {
  return managerInvitation({
    id: 'invitation-to-alex',
    inviterAccountId: '88888888-8888-8888-8888-888888888888',
    inviterDisplayName: 'Kim',
    recipientEmail: 'owner@example.com',
    addressedToReader: true,
    ...overrides,
  })
}

/**
 * Serves the one invitation that the person got, or none. A test changes the returned state where
 * someone else would; `asked` holds each request that decides on it or looks its code up.
 */
export function serveReceivedInvitation(
  invitation: ManagerInvitationFieldsFragment | null = receivedInvitation(),
) {
  const state = { invitation, asked: [] as string[][], onAccepted: () => {} }
  const decide = (id: unknown, status: 'ACCEPTED' | 'DECLINED') => {
    state.asked.push([status, String(id)])
    if (state.invitation?.id !== id) {
      const refusal = {
        __typename: 'ManagerInvitationNotFoundError' as const,
        message: 'That invitation is unavailable.',
      }
      return { invitation: null, userErrors: [refusal] }
    }
    if (state.invitation?.status !== 'PENDING') {
      const refusal = {
        __typename: 'InvitationNotPendingError' as const,
        message: 'That invitation no longer waits for an answer.',
      }
      return { invitation: null, userErrors: [refusal] }
    }
    state.invitation = { ...state.invitation, status }
    if (status === 'ACCEPTED') state.onAccepted()
    return { invitation: state.invitation, userErrors: [] }
  }
  server.use(
    graphql.query<ManagerInvitationQuery, ManagerInvitationQueryVariables>(
      'ManagerInvitation',
      ({ variables: { invitationId } }) =>
        HttpResponse.json({
          data: {
            managerInvitation: state.invitation?.id === invitationId ? state.invitation : null,
          },
        }),
    ),
    graphql.mutation<
      LookUpManagerInvitationCodeMutation,
      LookUpManagerInvitationCodeMutationVariables
    >('LookUpManagerInvitationCode', ({ variables: { input } }) => {
      state.asked.push(['look up', input.code])
      const found = input.code === INVITATION_CODE && state.invitation?.status === 'PENDING'
      return HttpResponse.json({
        data: {
          lookUpManagerInvitationCode: {
            invitation: found ? state.invitation : null,
            userErrors: found
              ? []
              : [
                  {
                    __typename: 'ManagerInvitationNotFoundError',
                    message: 'That invitation is unavailable.',
                  },
                ],
          },
        },
      })
    }),
    graphql.mutation<AcceptManagerInvitationMutation, AcceptManagerInvitationMutationVariables>(
      'AcceptManagerInvitation',
      ({ variables: { input } }) =>
        HttpResponse.json({
          data: { acceptManagerInvitation: decide(input.invitationId, 'ACCEPTED') },
        }),
    ),
    graphql.mutation<DeclineManagerInvitationMutation, DeclineManagerInvitationMutationVariables>(
      'DeclineManagerInvitation',
      ({ variables: { input } }) =>
        HttpResponse.json({
          data: { declineManagerInvitation: decide(input.invitationId, 'DECLINED') },
        }),
    ),
  )
  return state
}
