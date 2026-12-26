import { graphql, HttpResponse } from 'msw'
import { expect, it } from 'vitest'
import { INVITATION_CODE, managerInvitation } from '../test/profileManagersFixtures'
import { server } from '../test/server'
import { createApolloClient } from './client'
import { InviteProfileManagerDocument } from './generated/graphql'
import { sendBesideClient } from './sendBesideClient'

it('shouldKeepTheAnswerOutOfTheErrorWhenTheServerSendsBoth', async () => {
  const issued = { code: INVITATION_CODE, invitation: managerInvitation() }
  server.use(
    graphql.mutation('InviteProfileManager', () =>
      HttpResponse.json({
        errors: [{ message: 'Something went wrong.', extensions: { code: 'INTERNAL' } }],
        data: { inviteProfileManager: { issued, userErrors: [] } },
      }),
    ),
  )
  const input = { profileId: 'profile-1', recipientEmail: 'jo@example.com' }

  const failure = await sendBesideClient(
    createApolloClient(() => {}),
    InviteProfileManagerDocument,
    { input },
  ).catch((error: unknown) => error)

  expect(failure).toHaveProperty('errors')
  expect(JSON.stringify(failure)).not.toContain(INVITATION_CODE)
})
