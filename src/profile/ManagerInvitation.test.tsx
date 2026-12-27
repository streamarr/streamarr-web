import { act, screen, waitFor, within } from '@testing-library/react'
import { graphql, http, HttpResponse } from 'msw'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ProfileManagerInvitationStatus } from '../graphql/generated/graphql'
import { deferred } from '../test/deferred'
import {
  PROFILE_REQUIRED,
  answerDelivered,
  answersInTurn,
  comeBackOnline,
  heldAnswer,
  invalidIdResponse,
  networkFailure,
  serverFailure,
} from '../test/graphqlResponses'
import { serveGraphqlSocket } from '../test/graphqlSocket'
import {
  followingNotificationChanges,
  notificationEdge,
  notificationsChanged,
} from '../test/notificationFixtures'
import { INVITATION_CODE } from '../test/profileManagersFixtures'
import { receivedInvitation, serveReceivedInvitation } from '../test/receivedInvitationFixtures'
import { renderAppAt } from '../test/render'
import { server } from '../test/server'
import { ALEX, ROBIN, serveSettingsProfiles } from '../test/settingsProfiles'
import { textsIn } from '../test/textsIn'

const HOUR = 60 * 60 * 1000
const PAGE = '/manager-invitation?invitation=invitation-to-alex'
const LINK = `/manager-invitation?code=${INVITATION_CODE}`
const NONE = 'There is no invitation for you at this address.'

const button = (name: string) => screen.findByRole('button', { name })
const noDecision = () => {
  expect(screen.queryByRole('button', { name: 'Accept' })).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Decline' })).not.toBeInTheDocument()
}

describe('answering an invitation to manage a Profile', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('shouldSayWhoInvitesThePersonAndWhatAManagerCanDo', async () => {
    serveSettingsProfiles()
    serveReceivedInvitation()
    renderAppAt(PAGE)

    expect(await screen.findByText("Kim invited you to manage Robin's Profile.")).toBeVisible()
    expect(
      screen.getByRole('heading', { level: 1, name: 'Invitation to manage a Profile' }),
    ).toBeVisible()
    expect(
      screen.getByText(
        "If you accept, you can change the settings of Robin's Profile and invite other managers.",
      ),
    ).toBeVisible()
    expect(screen.getByText('Expires in 7 days')).toBeVisible()
    expect(await button('Accept')).toBeEnabled()
    expect(await button('Decline')).toBeEnabled()
  })

  it('shouldAcceptAndLeadToTheSettingsOfTheProfile', async () => {
    const state = serveSettingsProfiles({ managed: [ALEX] })
    const received = serveReceivedInvitation(receivedInvitation({ profileId: ROBIN.id }))
    received.onAccepted = () => {
      state.managed = [ALEX, ROBIN]
    }
    // The list of managed Profiles is in the cache from an earlier visit.
    const { router, user } = renderAppAt('/settings/profile/details')
    await screen.findByRole('heading', { level: 1, name: 'Alex' })
    await screen.findByRole('region', { name: 'Managers' })
    await act(() => router.navigate({ href: PAGE }))

    await user.click(await button('Accept'))

    const said = await screen.findByText("You accepted the invitation to manage Robin's Profile.")
    expect(said).toHaveFocus()
    expect(received.asked).toEqual([['ACCEPTED', 'invitation-to-alex']])
    noDecision()
    await user.click(screen.getByRole('link', { name: "Open the settings of Robin's Profile" }))
    expect(await screen.findByRole('heading', { level: 1, name: 'Robin' })).toBeVisible()
    expect(await screen.findByRole('region', { name: 'Managers' })).toBeVisible()
    expect(screen.queryByText(/You don't manage/)).not.toBeInTheDocument()
  })

  it('shouldLeadToTheSettingsAlsoWhenThePersonAcceptedElsewhere', async () => {
    const state = serveSettingsProfiles({ managed: [ALEX] })
    serveReceivedInvitation(receivedInvitation({ profileId: ROBIN.id, status: 'ACCEPTED' }))
    const { router, user } = renderAppAt('/settings/profile/details')
    await screen.findByRole('region', { name: 'Managers' })
    state.managed = [ALEX, ROBIN]
    await act(() => router.navigate({ href: PAGE }))

    await user.click(
      await screen.findByRole('link', { name: "Open the settings of Robin's Profile" }),
    )

    expect(await screen.findByRole('heading', { level: 1, name: 'Robin' })).toBeVisible()
    expect(screen.queryByText(/You don't manage/)).not.toBeInTheDocument()
  })

  it('shouldDeclineAfterAQuestion', async () => {
    serveSettingsProfiles()
    const received = serveReceivedInvitation()
    const { user } = renderAppAt(PAGE)

    await user.click(await button('Decline'))
    const question = await screen.findByRole('dialog', {
      name: "Decline the invitation to manage Robin's Profile?",
    })
    expect(question).toHaveTextContent('To manage it later, a manager must invite you again.')
    expect(received.asked).toEqual([])
    await user.click(within(question).getByRole('button', { name: 'Decline' }))

    const said = await screen.findByText("You declined the invitation to manage Robin's Profile.")
    await waitFor(() => expect(said).toHaveFocus())
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(received.asked).toEqual([['DECLINED', 'invitation-to-alex']])
    noDecision()
    expect(screen.queryByRole('link', { name: /^Open the settings/ })).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open Notifications' })).toHaveAttribute(
      'href',
      '/notifications',
    )
  })

  it.each<[ProfileManagerInvitationStatus, string]>([
    ['ACCEPTED', "You accepted the invitation to manage Robin's Profile."],
    ['DECLINED', "You declined the invitation to manage Robin's Profile."],
    ['CANCELED', "The invitation to manage Robin's Profile was canceled."],
    ['EXPIRED', "The invitation to manage Robin's Profile expired."],
    [
      'INVALIDATED',
      "The invitation to manage Robin's Profile no longer works. If someone invited you again, the new invitation is in your Notifications.",
    ],
  ])('shouldSayHowAnInvitationEnded(%s)', async (status, sentence) => {
    serveSettingsProfiles()
    serveReceivedInvitation(receivedInvitation({ status }))
    renderAppAt(PAGE)

    expect(await screen.findByText(sentence)).toBeVisible()
    expect(screen.getByRole('link', { name: 'Open Notifications' })).toBeVisible()
    noDecision()
  })

  it.each([
    ['does not exist', null],
    ['is for someone else', receivedInvitation({ addressedToReader: false })],
  ])('shouldSayTheSameOfAnInvitationThat(%s)', async (_, invitation) => {
    serveSettingsProfiles()
    serveReceivedInvitation(invitation)
    renderAppAt(PAGE)

    expect(await screen.findByText(NONE)).toBeVisible()
    expect(screen.getByRole('link', { name: 'Open Notifications' })).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
    expect(screen.queryByText(/Robin/)).not.toBeInTheDocument()
    noDecision()
  })

  it.each([
    ['names no invitation', '/manager-invitation'],
    ['cannot be read', '/manager-invitation?invitation=abc'],
  ])('shouldSayTheSameOfAnAddressThat(%s)', async (_, address) => {
    serveSettingsProfiles()
    server.use(graphql.query('ManagerInvitation', () => invalidIdResponse('managerInvitation')))
    renderAppAt(address)

    expect(await screen.findByText(NONE)).toBeVisible()
  })

  it('shouldSayThatItWasCanceledWhenThatHappensWithThePageOpen', async () => {
    const socket = serveGraphqlSocket()
    serveSettingsProfiles()
    const received = serveReceivedInvitation()
    const { user } = renderAppAt(PAGE)
    await user.click(await button('Decline'))
    await screen.findByRole('dialog')
    await followingNotificationChanges(socket)
    received.invitation = receivedInvitation({ status: 'CANCELED' })

    socket.publish(
      'NotificationsChanged',
      notificationsChanged([
        notificationEdge(
          {
            __typename: 'ProfileManagerInvitationReceivedNotification',
            id: 'to-alex',
            message: 'The invitation to manage “Robin” was canceled.',
            latestEventAt: new Date().toISOString(),
            unread: false,
            expiresAt: null,
            resolution: 'WITHDRAWN',
            invitationId: 'invitation-to-alex',
          },
          1,
        ),
      ]),
    )

    const said = await screen.findByText("The invitation to manage Robin's Profile was canceled.")
    await waitFor(() => expect(said).toHaveFocus())
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    noDecision()
  })

  it('shouldSayThatItExpiredWhenItsTimeRunsOutWithThePageOpen', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true })
    serveSettingsProfiles()
    serveReceivedInvitation(
      receivedInvitation({ expiresAt: new Date(Date.now() + HOUR).toISOString() }),
    )
    renderAppAt(PAGE)
    await button('Accept')

    await act(() => vi.advanceTimersByTimeAsync(HOUR))

    expect(
      await screen.findByText("The invitation to manage Robin's Profile expired."),
    ).toHaveFocus()
    noDecision()
  })

  it('shouldSayHowItEndedWhenTheServerRefusesTheAnswer', async () => {
    serveSettingsProfiles()
    const received = serveReceivedInvitation()
    const { user } = renderAppAt(PAGE)
    const accept = await button('Accept')
    received.invitation = receivedInvitation({ status: 'CANCELED' })

    await user.click(accept)

    expect(
      await screen.findByText("The invitation to manage Robin's Profile was canceled."),
    ).toHaveFocus()
  })

  it.each([
    [
      'ProfileManagerNotEligibleError',
      'That Account cannot manage Profiles because its Personal Profile is restricted.',
    ],
    ['AlreadyManagerError', 'That Account already manages the Profile.'],
  ])('shouldKeepTheInvitationWithTheServersWords(%s)', async (__typename, message) => {
    serveSettingsProfiles()
    serveReceivedInvitation()
    server.use(
      graphql.mutation('AcceptManagerInvitation', () =>
        HttpResponse.json({
          data: {
            acceptManagerInvitation: { invitation: null, userErrors: [{ __typename, message }] },
          },
        }),
      ),
    )
    const { user } = renderAppAt(PAGE)

    await user.click(await button('Accept'))

    expect(await screen.findByRole('alert')).toHaveTextContent(message)
    await waitFor(async () => expect(await button('Accept')).toBeEnabled())
  })

  it('shouldSayWhatIsNotConfirmedWhenTheAnswerIsLost', async () => {
    serveSettingsProfiles()
    serveReceivedInvitation()
    server.use(
      graphql.mutation('AcceptManagerInvitation', networkFailure),
      graphql.mutation('DeclineManagerInvitation', networkFailure),
    )
    const { user } = renderAppAt(PAGE)

    await user.click(await button('Accept'))
    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't confirm that you accepted the invitation. Try again.",
    )
    await user.click(await button('Decline'))
    const question = await screen.findByRole('dialog')
    await user.click(within(question).getByRole('button', { name: 'Decline' }))

    expect(await within(question).findByRole('alert')).toHaveTextContent(
      "Couldn't confirm that you declined the invitation. Try again.",
    )
  })

  it('shouldOfferRetryWhenTheInvitationCannotBeRead', async () => {
    serveSettingsProfiles()
    serveReceivedInvitation()
    server.use(graphql.query('ManagerInvitation', networkFailure, { once: true }))
    const { user } = renderAppAt(PAGE)

    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load the invitation.")
    await user.click(await button('Retry'))

    expect(await screen.findByText("Kim invited you to manage Robin's Profile.")).toBeVisible()
    expect(screen.getByRole('heading', { level: 1 })).toHaveFocus()
  })
})

describe('the link of an invitation to manage a Profile', () => {
  it('shouldOpenTheInvitationAndLeaveNoCodeInTheAddress', async () => {
    serveSettingsProfiles()
    const received = serveReceivedInvitation()
    const { apolloClient, router } = renderAppAt(LINK)
    const write = vi.spyOn(apolloClient.cache, 'write')

    expect(await screen.findByText("Kim invited you to manage Robin's Profile.")).toBeVisible()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(router.state.location.href).toBe(PAGE)
    expect(router.history).toHaveLength(1)
    expect(received.asked).toEqual([['look up', INVITATION_CODE]])
    expect(JSON.stringify(write.mock.calls)).not.toContain(INVITATION_CODE)
    expect(textsIn(apolloClient).filter((text) => text.includes(INVITATION_CODE))).toEqual([])
  })

  it('shouldAskForTheCodeOnceAlsoWhenThePageReadsAgain', async () => {
    serveSettingsProfiles()
    const received = serveReceivedInvitation()
    const { user } = renderAppAt(LINK)
    await user.click(await button('Accept'))
    await screen.findByText("You accepted the invitation to manage Robin's Profile.")
    received.invitation = receivedInvitation({ status: 'ACCEPTED', profileName: 'Robyn' })

    comeBackOnline()

    await screen.findByText("You accepted the invitation to manage Robyn's Profile.")
    expect(received.asked).toEqual([
      ['look up', INVITATION_CODE],
      ['ACCEPTED', 'invitation-to-alex'],
    ])
  })

  it('shouldStayWhereThePersonWentWhileTheCodeWasLookedUp', async () => {
    serveSettingsProfiles()
    const received = serveReceivedInvitation()
    const held = heldAnswer({
      lookUpManagerInvitationCode: { invitation: received.invitation, userErrors: [] },
    })
    server.use(graphql.mutation('LookUpManagerInvitationCode', held.answer))
    const { router } = renderAppAt(LINK)
    await screen.findByRole('status', { name: 'Loading the invitation' })
    await act(() => router.navigate({ to: '/settings/profile/details' }))
    await screen.findByRole('heading', { level: 1, name: 'Alex' })
    const answered = answerDelivered('LookUpManagerInvitationCode')

    held.release()
    await answered
    // A move of the page by the late answer would be under way by then.
    await act(() => router.invalidate())

    expect(router.state.location.pathname).toBe('/settings/profile/details')
  })

  it('shouldStayAtTheInvitationThatThePersonOpenedWhileTheCodeWasLookedUp', async () => {
    serveSettingsProfiles()
    const received = serveReceivedInvitation()
    const held = heldAnswer({
      lookUpManagerInvitationCode: { invitation: received.invitation, userErrors: [] },
    })
    server.use(graphql.mutation('LookUpManagerInvitationCode', held.answer))
    const { router } = renderAppAt(LINK)
    await screen.findByRole('status', { name: 'Loading the invitation' })
    const other = { invitation: 'invitation-to-someone-else' }
    await act(() => router.navigate({ to: '/manager-invitation', search: other }))
    await screen.findByText(NONE)
    const answered = answerDelivered('LookUpManagerInvitationCode')

    held.release()
    await answered
    await act(() => router.invalidate())

    expect(router.state.location.search).toEqual(other)
    act(() => router.history.back())
    expect(await screen.findByText("Kim invited you to manage Robin's Profile.")).toBeVisible()
    expect(router.state.location.href).toBe(PAGE)
  })

  it('shouldNotSayThatThereIsNoInvitationBeforeTheServerHasAnswered', async () => {
    serveSettingsProfiles()
    serveReceivedInvitation()
    const { router } = renderAppAt(PAGE)
    await screen.findByText("Kim invited you to manage Robin's Profile.")
    const shown: (string | null)[] = []
    const watch = new MutationObserver((changes) =>
      shown.push(...changes.flatMap(({ addedNodes }) => [...addedNodes].map((n) => n.textContent))),
    )
    watch.observe(document.body, { childList: true, subtree: true })

    await act(() => router.navigate({ href: LINK }))
    await screen.findByText("Kim invited you to manage Robin's Profile.")
    watch.disconnect()

    expect(shown.join(' ')).not.toContain(NONE)
  })

  it('shouldLeaveTheLookupOfALaterVisitAloneWhenAnEarlierOneFails', async () => {
    serveSettingsProfiles()
    const received = serveReceivedInvitation()
    const [first, second] = [deferred(), deferred()]
    const found = { invitation: received.invitation, userErrors: [] }
    const lookUps = answersInTurn(
      async () => {
        await first.promise
        return serverFailure()
      },
      async () => {
        await second.promise
        return HttpResponse.json({ data: { lookUpManagerInvitationCode: found } })
      },
    )
    server.use(graphql.mutation('LookUpManagerInvitationCode', lookUps.resolver))
    const { router } = renderAppAt(LINK)
    await waitFor(() => expect(lookUps.calls).toBe(1))
    const other = { invitation: 'invitation-to-someone-else' }
    await act(() => router.navigate({ to: '/manager-invitation', search: other }))
    act(() => router.history.back())
    await waitFor(() => expect(lookUps.calls).toBe(2))
    const answered = answerDelivered('LookUpManagerInvitationCode')

    first.resolve()
    await answered
    await act(() => router.invalidate())

    expect(screen.getByRole('status', { name: 'Loading the invitation' })).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
    second.resolve()
    expect(await screen.findByText("Kim invited you to manage Robin's Profile.")).toBeVisible()
  })

  // Someone who has just signed in watches as nobody, and the top bar's reads open the picker.
  it.each(['Before', 'After'])(
    'shouldLeadBackToTheInvitationWhenThePickerOpens%sTheServerHasAnswered',
    async (moment) => {
      const state = serveSettingsProfiles({ watching: null })
      const received = serveReceivedInvitation()
      const held = heldAnswer({
        lookUpManagerInvitationCode: { invitation: received.invitation, userErrors: [] },
      })
      const libraries = deferred()
      server.use(
        graphql.mutation('LookUpManagerInvitationCode', held.answer, { once: true }),
        graphql.query('Libraries', async () => {
          await libraries.promise
          return HttpResponse.json(state.watching ? { data: { libraries: [] } } : PROFILE_REQUIRED)
        }),
        http.post('/api/auth/select-profile', () => {
          state.watching = ALEX
          return HttpResponse.json({
            accessTokenExpiresAt: '2026-08-05T12:00:00Z',
            scope: 'profile',
          })
        }),
      )
      const { router, user } = renderAppAt(LINK)
      await screen.findByRole('status', { name: 'Loading the invitation' })
      if (moment === 'After') {
        held.release()
        await screen.findByText("Kim invited you to manage Robin's Profile.")
      }
      libraries.resolve()

      const alex = await screen.findByRole('button', { name: 'Alex' })
      held.release()
      await user.click(alex)

      expect(await screen.findByText("Kim invited you to manage Robin's Profile.")).toBeVisible()
      expect(router.state.location.href).toBe(PAGE)
      expect(router.history).toHaveLength(1)
    },
  )

  it('shouldKeepTheCodeForAReloadUntilTheServerHasAnswered', async () => {
    serveSettingsProfiles()
    serveReceivedInvitation()
    server.use(graphql.mutation('LookUpManagerInvitationCode', networkFailure, { once: true }))
    const { router, user } = renderAppAt(LINK)
    await screen.findByRole('alert')

    expect(router.state.location.href).toBe(LINK)
    await user.click(await button('Retry'))

    await screen.findByText("Kim invited you to manage Robin's Profile.")
    expect(router.state.location.href).toBe(PAGE)
  })

  it('shouldSayTheSameOfACodeThatDoesNotWork', async () => {
    serveSettingsProfiles()
    serveReceivedInvitation(null)
    const { router } = renderAppAt(LINK)

    expect(await screen.findByText(NONE)).toBeVisible()
    expect(router.state.location.href).toBe('/manager-invitation')
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
  })

  it('shouldLookTheCodeUpAgainWhenTheAnswerIsLost', async () => {
    serveSettingsProfiles()
    serveReceivedInvitation()
    const lookUps = answersInTurn(networkFailure)
    server.use(graphql.mutation('LookUpManagerInvitationCode', lookUps.resolver, { once: true }))
    const { user } = renderAppAt(LINK)

    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load the invitation.")
    await user.click(await button('Retry'))

    expect(await screen.findByText("Kim invited you to manage Robin's Profile.")).toBeVisible()
    expect(screen.getByRole('heading', { level: 1 })).toHaveFocus()
  })

  it('shouldSayHowLongToWaitAfterTooManyAttempts', async () => {
    serveSettingsProfiles()
    server.use(
      graphql.mutation('LookUpManagerInvitationCode', () =>
        HttpResponse.json({
          errors: [
            {
              message: 'Too many failed credential attempts. Try again later.',
              extensions: { code: 'TOO_MANY_CREDENTIAL_ATTEMPTS', retryAfterSeconds: 60 },
            },
          ],
          data: null,
        }),
      ),
    )
    renderAppAt(LINK)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /^Too many attempts\. Try again in 1 minute\.$/,
    )
  })
})
