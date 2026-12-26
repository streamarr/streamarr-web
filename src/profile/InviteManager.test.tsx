import { act, screen, waitFor, within } from '@testing-library/react'
import { graphql, HttpResponse } from 'msw'
import { describe, expect, it, vi } from 'vitest'
import { deferred } from '../test/deferred'
import {
  answerDelivered,
  comeBackOnline,
  networkFailure,
  serverFailure,
  sessionEnded,
  PROFILE_REQUIRED,
} from '../test/graphqlResponses'
import { serveGraphqlSocket } from '../test/graphqlSocket'
import { managerChangesOf } from '../test/managerChangeFixtures'
import {
  ALEX_MANAGES,
  INVITATION_CODE,
  invitationEdge,
  KIM_MANAGES,
  managerInvitation,
} from '../test/profileManagersFixtures'
import { renderAppAt } from '../test/render'
import { server } from '../test/server'
import {
  ALEX,
  failReadsOfTheRight,
  ROBIN,
  serveSettingsProfiles,
  type TestProfile,
} from '../test/settingsProfiles'
import { textsThatAppear } from '../test/textsThatAppear'
import { textsIn } from '../test/textsIn'

type User = ReturnType<typeof renderAppAt>['user']

const detailsOf = ({ id }: TestProfile) => `/settings/profile/details?profile=${id}`
const LINK = `${window.location.origin}/manager-invitation?code=${INVITATION_CODE}`
const row = () => screen.findByRole('region', { name: 'Managers' })
const field = () => screen.getByRole('textbox', { name: 'Email of the person to invite' })
const press = async (user: User, name: string) =>
  user.click(await screen.findByRole('button', { name }))
const status = (text: string) =>
  waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(text))

async function invite(user: User, email: string) {
  await press(user, 'Invite a manager')
  await user.type(field(), `${email}{Enter}`)
}

/** Invites Jo, whose invitation reaches the page as a change before the server's answer does. */
async function inviteWithALateAnswer() {
  const socket = serveGraphqlSocket()
  const state = serveSettingsProfiles()
  const invitation = managerInvitation()
  const answer = deferred()
  server.use(
    graphql.mutation('InviteProfileManager', async () => {
      await answer.promise
      const issued = { __typename: 'IssuedManagerInvitation', code: INVITATION_CODE, invitation }
      return HttpResponse.json({ data: { inviteProfileManager: { issued, userErrors: [] } } })
    }),
  )
  const { user } = renderAppAt(detailsOf(ROBIN))
  const changes = managerChangesOf(socket, ROBIN)
  await changes.followed()
  await invite(user, 'jo@example.com')
  state.invitations = [invitation]
  changes.invitation(invitationEdge(invitation))
  return { state, user, release: answer.resolve }
}

describe('inviting a manager', () => {
  it('shouldInviteAPersonByEmailInTheRow', async () => {
    const state = serveSettingsProfiles()
    const { user } = renderAppAt(detailsOf(ROBIN))

    await press(user, 'Invite a manager')
    expect(field()).toHaveFocus()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Send invitation' })).toBeDisabled()
    await user.type(field(), ' jo@example.com ')
    await press(user, 'Send invitation')

    const said = await screen.findByText(
      "If jo@example.com belongs to an Account on this server that may manage Robin's Profile, that person has your invitation in Notifications now.",
    )
    expect(said).toHaveFocus()
    expect(state.managerChanges).toEqual([['invite', 'Robin', 'jo@example.com']])
    expect(within(await row()).getByText('You invited this person')).toBeVisible()
  })

  it('shouldShowTheLinkOnceForThePersonToSend', async () => {
    serveSettingsProfiles()
    const { user } = renderAppAt(detailsOf(ROBIN))
    await invite(user, 'jo@example.com')

    expect(await screen.findByText(LINK)).toBeVisible()
    expect(
      screen.getByText(
        'You can also send that person this link. It opens the invitation for that Account only, and you see it only this once.',
      ),
    ).toBeVisible()
    await press(user, 'Copy link')
    await status('Link copied.')
    expect(await navigator.clipboard.readText()).toBe(LINK)
    await press(user, 'Done')

    expect(screen.queryByText(LINK)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Invite a manager' })).toHaveFocus()
    expect(within(await row()).getByText('jo@example.com')).toBeVisible()
  })

  it('shouldSelectTheLinkWhenTheBrowserDoesNotCopyIt', async () => {
    serveSettingsProfiles()
    const { user } = renderAppAt(detailsOf(ROBIN))
    await invite(user, 'jo@example.com')
    await screen.findByText(LINK)
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(
      new DOMException('Write permission denied.', 'NotAllowedError'),
    )

    await press(user, 'Copy link')

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't copy the link. Your browser blocked this site from using the clipboard. The link is selected, so you can copy it yourself.",
    )
    expect(document.getSelection()?.toString()).toBe(LINK)
  })

  it('shouldKeepTheCodeOutOfTheAddressAndOutOfWhatTheClientHolds', async () => {
    serveSettingsProfiles()
    const { apolloClient, router, user } = renderAppAt(detailsOf(ROBIN))
    const visited: string[] = []
    router.subscribe('onBeforeNavigate', ({ toLocation }) => visited.push(toLocation.href))
    const write = vi.spyOn(apolloClient.cache, 'write')

    await invite(user, 'jo@example.com')
    await screen.findByText(LINK)

    expect(JSON.stringify([visited, write.mock.calls])).not.toContain(INVITATION_CODE)
    expect(textsIn(apolloClient)).toContain('jo@example.com')
    expect(textsIn(apolloClient).filter((text) => text.includes(INVITATION_CODE))).toEqual([])
  })

  it.each([
    ['Enter a valid email address.', 'EmailInvalidError', 'jo'],
    [
      'Ten invitations to manage this Profile already wait for an answer. Cancel one before inviting someone else.',
      'ManagerInvitationLimitReachedError',
      'jo@example.com',
    ],
  ])('shouldKeepTheEmailWithTheServersWords(%s)', async (message, __typename, email) => {
    serveSettingsProfiles()
    server.use(
      graphql.mutation('InviteProfileManager', () =>
        HttpResponse.json({
          data: { inviteProfileManager: { issued: null, userErrors: [{ __typename, message }] } },
        }),
      ),
    )
    const { user } = renderAppAt(detailsOf(ROBIN))

    await invite(user, email)

    expect(await screen.findByRole('alert')).toHaveTextContent(message)
    expect(field()).toHaveValue(email)
    expect(field()).toHaveFocus()
    await user.type(field(), 'n')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it.each(['owner@example.com', ' Owner@EXAMPLE.com '])(
    'shouldSayThatTheEmailIsThePersonsOwnAndSendNothing(%s)',
    async (email) => {
      const state = serveSettingsProfiles()
      const { user } = renderAppAt(detailsOf(ROBIN))

      await invite(user, email)

      expect(await screen.findByRole('alert')).toHaveTextContent(/^This is your own email\.$/)
      expect(field()).toBeInvalid()
      expect(field()).toHaveFocus()
      expect(state.managerChanges).toEqual([])
      // Written anew, or a screen reader would say nothing the second time.
      const said = screen.getByText('This is your own email.')
      await user.keyboard('{Enter}')
      expect(screen.getByText('This is your own email.')).not.toBe(said)
      await user.clear(field())
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      await user.type(field(), 'jo@example.com{Enter}')
      expect(await screen.findByText(LINK)).toBeVisible()
      expect(state.managerChanges).toEqual([['invite', 'Robin', 'jo@example.com']])
    },
  )

  it('shouldSayThatTheInvitationIsNotConfirmedWhenTheAnswerIsLost', async () => {
    const state = serveSettingsProfiles()
    server.use(
      graphql.mutation(
        'InviteProfileManager',
        () => {
          state.invitations = [managerInvitation()]
          return networkFailure()
        },
        { once: true },
      ),
    )
    const { user } = renderAppAt(detailsOf(ROBIN))

    await invite(user, 'jo@example.com')

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't confirm that jo@example.com was invited. Send the invitation again. It takes the place of the first one.",
    )
    // The server had made it, so it is in the list.
    expect(await within(await row()).findByText('You invited this person')).toBeVisible()
    await press(user, 'Send invitation')
    expect(await screen.findByText(LINK)).toBeVisible()
    expect(within(await row()).getAllByText('You invited this person')).toHaveLength(1)
  })

  it('shouldSendOneInvitationWhileTheAnswerIsOnItsWay', async () => {
    const state = serveSettingsProfiles()
    const { promise, resolve } = deferred()
    server.use(
      graphql.mutation(
        'InviteProfileManager',
        async () => {
          await promise
          return undefined
        },
        { once: true },
      ),
    )
    const { user } = renderAppAt(detailsOf(ROBIN))

    await invite(user, 'jo@example.com')
    await user.type(field(), 'x{Enter}')
    expect(field()).toHaveValue('jo@example.com')
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    resolve()

    await screen.findByText(LINK)
    expect(state.managerChanges).toHaveLength(1)
  })

  it('shouldSayThatTheLinkNoLongerWorksWhenItsInvitationIsOver', async () => {
    const state = serveSettingsProfiles()
    const { user } = renderAppAt(detailsOf(ROBIN))
    await invite(user, 'jo@example.com')
    await screen.findByText(LINK)
    act(() => screen.getByRole('button', { name: 'Copy link' }).focus())
    state.invitations = []

    comeBackOnline()

    // For a reader whose focus is elsewhere, as on Done.
    expect(screen.getByText(/^If jo@example\.com belongs/)).toHaveAttribute('aria-live', 'polite')
    const ended = await screen.findByText(
      'This invitation to jo@example.com no longer waits for an answer, so its link no longer works.',
    )
    expect(ended).toBeVisible()
    await waitFor(() => expect(ended).toHaveFocus())
    expect(screen.queryByText(LINK)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Copy link' })).not.toBeInTheDocument()
    await press(user, 'Done')
    expect(screen.getByRole('button', { name: 'Invite a manager' })).toHaveFocus()
  })

  it('shouldKeepTheLinkWhenTheListCannotBeReadAfterIt', async () => {
    serveSettingsProfiles()
    const { user } = renderAppAt(detailsOf(ROBIN))
    await screen.findByRole('button', { name: 'Invite a manager' })
    await within(await row()).findByText('You')
    server.use(graphql.query('ProfileManagers', networkFailure))

    await invite(user, 'jo@example.com')

    expect(await screen.findByText(LINK)).toBeVisible()
    expect(within(await row()).getByText('You invited this person')).toBeVisible()
    expect(within(await row()).getByText('You')).toBeVisible()
  })

  it('shouldCountTheInvitationAmongWhatWaitsAlsoWhenTheListCannotBeReadAfterIt', async () => {
    const state = serveSettingsProfiles()
    state.invitations = [managerInvitation()]
    const { user } = renderAppAt(detailsOf(ROBIN))
    await within(await row()).findByText('jo@example.com')
    server.use(graphql.query('ProfileManagers', networkFailure))
    // The server lets one invitation wait for an email, however it is written.
    await invite(user, 'Jo@example.com')
    await screen.findByText(LINK)
    await press(user, 'Done')
    await invite(user, 'lee@example.com')
    await press(user, 'Done')

    await press(user, "Stop managing Robin's Profile")

    expect(await screen.findByRole('dialog')).toHaveTextContent(
      'Your invitations to lee@example.com and Jo@example.com are canceled too.',
    )
  })

  it('shouldSayThatTheLinkNoLongerWorksAfterACancelThatNoReadFollows', async () => {
    serveSettingsProfiles()
    const { user } = renderAppAt(detailsOf(ROBIN))
    await invite(user, 'jo@example.com')
    await screen.findByText(LINK)
    server.use(graphql.query('ProfileManagers', networkFailure))

    await press(user, 'Cancel invitation to jo@example.com')
    const question = await screen.findByRole('dialog')
    await user.click(within(question).getByRole('button', { name: 'Cancel invitation' }))

    await screen.findByText("Couldn't load who manages Robin's Profile.")
    expect(screen.getByText(/so its link no longer works\.$/)).toBeVisible()
    expect(screen.queryByText(LINK)).not.toBeInTheDocument()
  })

  it('shouldSayThatTheLinkNoLongerWorksWhenThePersonCanceledBeforeItShowed', async () => {
    const { state, user, release } = await inviteWithALateAnswer()

    await press(user, 'Cancel invitation to jo@example.com')
    const question = await screen.findByRole('dialog')
    // Kim shows once the lists have been read again after the cancel.
    state.managers.set(ROBIN.id, [ALEX_MANAGES, KIM_MANAGES])
    await user.click(within(question).getByRole('button', { name: 'Cancel invitation' }))
    await within(await row()).findByText('Kim')
    const seen = textsThatAppear()
    release()

    expect(await screen.findByText(/so its link no longer works\.$/)).toBeVisible()
    expect(seen().filter((text) => text.includes(LINK))).toEqual([])
  })

  it('shouldLeaveFocusInAQuestionThatIsOpenWhenTheLinkShows', async () => {
    const { user, release } = await inviteWithALateAnswer()
    await press(user, 'Cancel invitation to jo@example.com')
    const goBack = await screen.findByRole('button', { name: 'Go back' })
    await waitFor(() => expect(goBack).toHaveFocus())
    expect(screen.queryByText(LINK)).not.toBeInTheDocument()
    release()

    await screen.findByText(LINK)
    expect(goBack).toHaveFocus()
  })

  it('shouldShowNothingOfALateAnswerOnAnotherProfile', async () => {
    const state = serveSettingsProfiles()
    const held = deferred()
    server.use(
      graphql.mutation(
        'InviteProfileManager',
        async () => {
          await held.promise
          return undefined
        },
        { once: true },
      ),
    )
    // Alex's settings have loaded before, so nothing of them waits when the page comes back.
    const { router, user } = renderAppAt(detailsOf(ALEX))
    await within(await row()).findByText('You')
    await act(() => router.navigate({ href: detailsOf(ROBIN) }))
    await screen.findByRole('heading', { level: 1, name: 'Robin' })
    await within(await row()).findByText('You')
    await invite(user, 'jo@example.com')

    await act(() => router.navigate({ href: detailsOf(ALEX) }))
    await screen.findByRole('heading', { level: 1, name: 'Alex' })
    await within(await row()).findByText('You')
    const answered = answerDelivered('InviteProfileManager')
    held.resolve()
    await answered

    // The button works once the page has settled, also after the late answer.
    await press(user, 'Invite a manager')
    expect(field()).toHaveValue('')
    expect(field()).toHaveFocus()
    expect(screen.queryByText(LINK)).not.toBeInTheDocument()
    expect(within(await row()).queryByText('jo@example.com')).not.toBeInTheDocument()
    expect(state.managerChanges).toEqual([['invite', 'Robin', 'jo@example.com']])
  })

  it('shouldSayOnlyThatNothingIsConfirmedWhenNoReadFollowsTheLostAnswer', async () => {
    serveSettingsProfiles()
    const { user } = renderAppAt(detailsOf(ROBIN))
    await within(await row()).findByText('You')
    const delivered = answerDelivered('ManagedProfiles')
    server.use(
      graphql.mutation('InviteProfileManager', networkFailure),
      graphql.query('ManagedProfiles', serverFailure),
    )

    await invite(user, 'jo@example.com')

    expect(await screen.findByText(/^Couldn't confirm that jo@example\.com was/)).toBeVisible()
    await act(() => delivered)
    expect(screen.queryByText("Couldn't load the Profiles you manage.")).not.toBeInTheDocument()
  })

  it('shouldSayThatManagementEndedWhenThatIsWhyTheAnswerIsLost', async () => {
    const state = serveSettingsProfiles()
    server.use(
      graphql.mutation('InviteProfileManager', () => {
        state.managed = [ALEX]
        return networkFailure()
      }),
    )
    const { user } = renderAppAt(detailsOf(ROBIN))

    await invite(user, 'jo@example.com')

    await status('You no longer manage Robin.')
    expect(await screen.findByRole('heading', { level: 1, name: 'Alex' })).toBeVisible()
  })

  it('shouldKeepTheLinkWhenTheListHasNeverBeenRead', async () => {
    serveSettingsProfiles()
    server.use(graphql.query('ProfileManagers', networkFailure))
    const { user } = renderAppAt(detailsOf(ROBIN))

    await invite(user, 'jo@example.com')

    expect(await screen.findByText(LINK)).toBeVisible()
  })

  it('shouldNotSayThatAnInvitationWasNeverSentWhenItsAnswerIsLost', async () => {
    serveSettingsProfiles()
    server.use(graphql.mutation('InviteProfileManager', networkFailure, { once: true }))
    const { user } = renderAppAt(detailsOf(ROBIN))
    await invite(user, 'jo@example.com')
    await screen.findByText(/^Couldn't confirm/)
    await user.clear(field())
    await user.type(field(), 'jo{Enter}')
    await screen.findByText('Enter a valid email address.')

    await user.click(screen.getByRole('link', { name: 'Languages' }))

    const question = await screen.findByRole('dialog', { name: 'Discard the invitation?' })
    expect(question).toHaveTextContent(
      "The invitation to manage Robin's Profile may not have been sent.",
    )
  })

  it('shouldAskBeforeATypedEmailIsLost', async () => {
    serveSettingsProfiles()
    const { user } = renderAppAt(detailsOf(ROBIN))
    await press(user, 'Invite a manager')
    await user.type(field(), 'jo@example.com')

    await user.click(screen.getByRole('link', { name: 'Languages' }))

    const question = await screen.findByRole('dialog', { name: 'Discard the invitation?' })
    expect(question).toHaveTextContent("The invitation to manage Robin's Profile hasn't been sent.")
    await user.click(within(question).getByRole('button', { name: 'Keep editing' }))
    await waitFor(() => expect(field()).toHaveFocus())
    expect(field()).toHaveValue('jo@example.com')
  })

  it('shouldLeadToTheSignInAndBackWithoutAQuestionWhenTheSessionHasEnded', async () => {
    serveSettingsProfiles()
    const { router, user } = renderAppAt(detailsOf(ROBIN))
    await press(user, 'Invite a manager')
    await user.type(field(), 'jo@example.com')
    const late = deferred()
    server.use(
      graphql.query('ProfileManagers', sessionEnded),
      graphql.query('ProfileDetails', async () => {
        await late.promise
        return sessionEnded()
      }),
    )

    comeBackOnline()

    await screen.findByRole('button', { name: 'Sign in' })
    const answered = answerDelivered('ProfileDetails')
    late.resolve()
    await answered
    await act(() => router.invalidate())
    expect(router.state.location.pathname).toBe('/login')
    expect(router.state.location.search).toEqual({ redirect: detailsOf(ROBIN) })
  })

  it('shouldLeadToTheProfilePickerWithoutAQuestionWhenTheSessionGoesBackToIt', async () => {
    serveSettingsProfiles()
    const { router, user } = renderAppAt(detailsOf(ROBIN))
    await press(user, 'Invite a manager')
    await user.type(field(), 'jo@example.com')
    server.use(graphql.query('ProfileManagers', () => HttpResponse.json(PROFILE_REQUIRED)))

    comeBackOnline()

    await waitFor(() => expect(router.state.location.pathname).toBe('/select-profile'))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('shouldCloseTheFormWhenThePersonCancels', async () => {
    const state = serveSettingsProfiles()
    const { user } = renderAppAt(detailsOf(ROBIN))
    await press(user, 'Invite a manager')
    await user.type(field(), 'jo@example.com')

    await press(user, 'Cancel')

    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Invite a manager' })).toHaveFocus()
    expect(state.managerChanges).toEqual([])
  })

  it('shouldSayThatManagementEndedWhenTheAccountMayNoLongerInvite', async () => {
    const state = serveSettingsProfiles()
    const { user } = renderAppAt(detailsOf(ROBIN))
    await press(user, 'Invite a manager')
    state.managed = [ALEX]
    failReadsOfTheRight()

    await user.type(field(), 'jo@example.com{Enter}')

    await status('You no longer manage Robin.')
    expect(await screen.findByRole('heading', { level: 1, name: 'Alex' })).toBeVisible()
  })
})
