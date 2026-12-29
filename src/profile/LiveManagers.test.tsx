import { act, screen, waitFor, within } from '@testing-library/react'
import { graphql, HttpResponse } from 'msw'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { deferred } from '../test/deferred'
import {
  answerDelivered,
  comeBackOnline,
  networkFailure,
  readsThatCanBeHeld,
} from '../test/graphqlResponses'
import { SOCKET_RECONNECT_DEADLINE_MS, serveGraphqlSocket } from '../test/graphqlSocket'
import { managerChangesOf } from '../test/managerChangeFixtures'
import {
  ALEX_MANAGES,
  INVITATION_CODE,
  invitationEdge,
  KIM_MANAGES,
  managerEdge,
  managerInvitation,
  profileManagersData,
  type ManagerNode,
} from '../test/profileManagersFixtures'
import { notificationEdge, notificationsChanged } from '../test/notificationFixtures'
import { share, type ShareNode } from '../test/profileShareFixtures'
import { removedFromList } from '../test/removedFromList'
import { renderAppAt } from '../test/render'
import { managedProfilesFixture, server } from '../test/server'
import {
  ALEX,
  failReadsOfTheRight,
  ROBIN,
  SAM,
  serveSettingsProfiles,
  type TestProfile,
} from '../test/settingsProfiles'
import { textsThatAppear } from '../test/textsThatAppear'

const HOUR = 60 * 60 * 1000

const detailsOf = ({ id }: TestProfile) => `/settings/profile/details?profile=${id}`
const row = () => screen.findByRole('region', { name: 'Managers' })
const heading = (name: string) => screen.findByRole('heading', { level: 1, name })
const status = (text: string) =>
  waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(text))
const PEOPLE = ['Alex', 'Jo', 'Kim', 'Robin', 'Zoe', 'jo@example.com', 'lee@example.com']
/** Whom each card in the row is about, from the top. */
const listed = async () =>
  within(await row())
    .queryAllByRole('listitem')
    .map((card) => PEOPLE.find((name) => within(card).queryByText(name)))

const ALEX_OWNS: ManagerNode = { ...ALEX_MANAGES, source: 'DERIVED' }
const JO_MANAGES: ManagerNode = { ...KIM_MANAGES, accountId: 'account-of-jo', displayName: 'Jo' }
const ZOE_MANAGES: ManagerNode = { ...KIM_MANAGES, accountId: 'account-of-zoe', displayName: 'Zoe' }
const TO_JO = managerInvitation()
const TO_LEE = managerInvitation({
  id: 'invitation-to-lee',
  recipientEmail: 'lee@example.com',
  inviterAccountId: KIM_MANAGES.accountId,
  inviterDisplayName: 'Kim',
})

/** The news that somebody ended the person's management of Robin's Profile. */
const removalNews = () =>
  notificationEdge(
    {
      __typename: 'ProfileManagementRemovedNotification',
      id: 'no-longer-robin',
      message: 'You no longer manage “Robin”.',
      latestEventAt: new Date().toISOString(),
      unread: true,
    },
    1,
  )

/** Opens a Profile's settings, and waits until the page follows its managers and has read them. */
async function follow(
  profile: TestProfile,
  {
    managers = [ALEX_MANAGES],
    invitations = [],
    moreManagers = false,
    managedListFails = false,
    shares = [],
    options,
  }: {
    managers?: ManagerNode[]
    invitations?: (typeof TO_JO)[]
    moreManagers?: boolean
    managedListFails?: boolean
    shares?: ShareNode[]
    options?: Parameters<typeof serveSettingsProfiles>[0]
  } = {},
) {
  const socket = serveGraphqlSocket()
  const state = serveSettingsProfiles(options)
  state.managers.set(profile.id, managers)
  state.moreManagers = moreManagers
  state.shares.set(profile.id, shares)
  if (managedListFails) server.use(graphql.query('ManagedProfiles', networkFailure))
  state.invitations = invitations.map((each) => ({ ...each, profileId: profile.id }))
  const page = renderAppAt(detailsOf(profile))
  const changes = managerChangesOf(socket, profile)
  await changes.followed()
  // One read as the page opens, and one once it follows the changes.
  await waitFor(() => expect(state.managersRead).toHaveLength(2))
  await waitFor(async () =>
    expect(await listed()).toHaveLength(managers.length + invitations.length),
  )
  return { ...page, socket, state, changes }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('the open list of a Profile’s managers', () => {
  it('shouldShowWhatChangedBeforeThePageFollowedTheChanges', async () => {
    const socket = serveGraphqlSocket()
    const state = serveSettingsProfiles()
    state.managers.set(ROBIN.id, [ALEX_MANAGES, KIM_MANAGES])
    server.use(
      graphql.query(
        'ProfileManagers',
        () => HttpResponse.json({ data: profileManagersData([ALEX_MANAGES], []) }),
        { once: true },
      ),
    )
    renderAppAt(detailsOf(ROBIN))

    await managerChangesOf(socket, ROBIN).followed()

    await waitFor(async () => expect(await listed()).toEqual(['Alex', 'Kim']))
  })

  it('shouldPutANewManagerWhereTheServerSortsThem', async () => {
    const { changes, state } = await follow(ROBIN, { managers: [ALEX_MANAGES, KIM_MANAGES] })

    changes.manager(managerEdge(JO_MANAGES))

    await waitFor(async () => expect(await listed()).toEqual(['Alex', 'Jo', 'Kim']))
    expect(state.managersRead).toHaveLength(2)
  })

  it('shouldTakeOutAManagerWhoLeaves', async () => {
    const { changes, state } = await follow(ROBIN, { managers: [ALEX_MANAGES, KIM_MANAGES] })

    changes.manager(removedFromList(KIM_MANAGES.accountId))

    await waitFor(async () => expect(await listed()).toEqual(['Alex']))
    expect(state.managersRead).toHaveLength(2)
  })

  it('shouldMoveAManagerOnceItIsTheirOwnUnrestrictedProfile', async () => {
    const robin = { ...KIM_MANAGES, displayName: 'Robin' }
    const { changes } = await follow(ROBIN, { managers: [ALEX_MANAGES, robin] })

    changes.manager(managerEdge({ ...robin, source: 'DERIVED' }))

    await waitFor(async () => expect(await listed()).toEqual(['Robin', 'Alex']))
    expect(within(await row()).getByText("Robin's own Account")).toBeVisible()
  })

  it('shouldShowTheInvitationThatAnotherManagerSends', async () => {
    const { changes, state } = await follow(ROBIN, {
      managers: [ALEX_MANAGES, KIM_MANAGES],
      invitations: [TO_JO],
    })

    changes.invitation(invitationEdge(TO_LEE))

    await waitFor(async () =>
      expect(await listed()).toEqual(['Alex', 'Kim', 'lee@example.com', 'jo@example.com']),
    )
    expect(within(await row()).getByText('Kim invited this person')).toBeVisible()
    expect(state.managersRead).toHaveLength(2)
  })

  it('shouldTakeOutAnInvitationThatNoLongerWaits', async () => {
    const { changes, state } = await follow(ROBIN, {
      managers: [ALEX_MANAGES, KIM_MANAGES],
      invitations: [TO_LEE, TO_JO],
    })

    changes.invitation(removedFromList(TO_LEE.id))

    await waitFor(async () => expect(await listed()).toEqual(['Alex', 'Kim', 'jo@example.com']))
    expect(state.managersRead).toHaveLength(2)
  })

  it.each([['the manager'], ['the end of the invitation']])(
    'shouldMakeAManagerOfWhoAcceptsWhenTheFirstChangeIs(%s)',
    async (first) => {
      const { changes } = await follow(ROBIN, { invitations: [TO_JO] })
      const accept = [
        () => changes.manager(managerEdge(JO_MANAGES)),
        () => changes.invitation(removedFromList(TO_JO.id)),
      ]

      for (const each of first === 'the manager' ? accept : accept.toReversed()) each()

      await waitFor(async () => expect(await listed()).toEqual(['Alex', 'Jo']))
    },
  )

  it('shouldKeepEachChangeWhenTheAnswerToAnEarlierReadComesAfterIt', async () => {
    const { changes, state } = await follow(ROBIN, {
      managers: [ALEX_MANAGES, KIM_MANAGES],
      invitations: [TO_JO],
    })
    // Zoe became a manager before the read, and shows that its answer has arrived.
    const reads = readsThatCanBeHeld(() =>
      profileManagersData([ALEX_MANAGES, KIM_MANAGES, ZOE_MANAGES], state.invitations),
    )
    server.use(graphql.query('ProfileManagers', reads.resolver))
    const read = reads.holdNext()
    comeBackOnline()
    await read.arrived

    changes.manager(removedFromList(KIM_MANAGES.accountId))
    changes.manager(managerEdge(JO_MANAGES))
    changes.invitation(invitationEdge(TO_LEE))
    await waitFor(async () => expect(await listed()).toContain('lee@example.com'))
    read.release()

    // The answer to that read lacks all three changes.
    await waitFor(async () => expect(await listed()).toContain('Zoe'))
    expect(await listed()).toEqual(['Alex', 'Jo', 'Zoe', 'lee@example.com', 'jo@example.com'])
  })

  it('shouldTakeAnInvitationThatArrivedOutWhenItsTimeRunsOut', async () => {
    const { changes } = await follow(ROBIN)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true })
    const expiresAt = new Date(Date.now() + HOUR).toISOString()
    changes.invitation(invitationEdge({ ...TO_JO, expiresAt }))
    await waitFor(async () => expect(await listed()).toEqual(['Alex', 'jo@example.com']))

    await vi.advanceTimersByTimeAsync(HOUR)

    await waitFor(async () => expect(await listed()).toEqual(['Alex']))
  })

  it('shouldReadTheListsAgainAfterAChangeThatTheServerCouldNotRead', async () => {
    const { changes } = await follow(ROBIN, { managers: [ALEX_MANAGES, KIM_MANAGES] })
    const reads = readsThatCanBeHeld(() => profileManagersData([ALEX_MANAGES], [TO_LEE]))
    server.use(graphql.query('ProfileManagers', reads.resolver))
    const read = reads.holdNext()

    changes.manager(null)

    await read.arrived
    // It never means that a manager is gone.
    expect(await listed()).toEqual(['Alex', 'Kim'])
    read.release()
    await waitFor(async () => expect(await listed()).toEqual(['Alex', 'lee@example.com']))
  })

  it.each(['ProfileManagerChanged', 'ManagerInvitationChanged'])(
    'shouldReadTheListsAgainAfterTheServerEnds(%s)BecauseOfTooManyChanges',
    async (operation) => {
      const { changes, socket, state } = await follow(ROBIN, {
        managers: [ALEX_MANAGES, KIM_MANAGES],
      })
      state.managers.set(ROBIN.id, [ALEX_MANAGES])
      state.invitations = [TO_JO]

      act(() =>
        socket.reject(operation, {
          message: 'Too many changes',
          extensions: { code: 'SUBSCRIPTION_OVERFLOW' },
        }),
      )

      await waitFor(async () => expect(await listed()).toEqual(['Alex', 'jo@example.com']), {
        timeout: SOCKET_RECONNECT_DEADLINE_MS,
      })
      expect(changes.isFollowed()).toBe(true)
    },
  )

  it('shouldReadTheListsAgainAfterAReconnect', async () => {
    const { changes, socket, state } = await follow(ROBIN, {
      managers: [ALEX_MANAGES, KIM_MANAGES],
    })
    state.managers.set(ROBIN.id, [ALEX_MANAGES])
    state.invitations = [TO_JO]

    act(() => socket.closeAll(1001))

    await waitFor(async () => expect(await listed()).toEqual(['Alex', 'jo@example.com']), {
      timeout: SOCKET_RECONNECT_DEADLINE_MS,
    })
    expect(changes.isFollowed()).toBe(true)
  })

  it('shouldFollowTheListsAgainWhenThePersonManagesTheProfileAgainRightAfterARefusal', async () => {
    const { changes } = await follow(ROBIN)

    // The server refuses for good, and the reads that follow find the person managing it again.
    changes.refuse()

    await changes.followed()
    changes.manager(managerEdge(KIM_MANAGES))
    await waitFor(async () => expect(await listed()).toEqual(['Alex', 'Kim']))
  })

  it('shouldFollowTheListsAgainWhenARetrySucceedsAfterARefusalAndAFailedRead', async () => {
    const { changes, user } = await follow(ROBIN)
    server.use(graphql.query('ProfileManagers', networkFailure, { once: true }))

    changes.refuse()
    await user.click(await screen.findByRole('button', { name: 'Retry' }))

    await changes.followed()
    changes.manager(managerEdge(KIM_MANAGES))
    await waitFor(async () => expect(await listed()).toEqual(['Alex', 'Kim']))
  })

  it('shouldApplyAChangeAlsoAfterAReadThatFailed', async () => {
    const { changes, user } = await follow(ROBIN, {
      managers: [ALEX_MANAGES, KIM_MANAGES],
      invitations: [TO_JO],
    })
    server.use(graphql.query('ProfileManagers', networkFailure))
    await user.click(screen.getByRole('button', { name: 'Cancel invitation to jo@example.com' }))
    await user.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Cancel invitation' }),
    )
    await screen.findByText("Couldn't load who manages Robin's Profile.")

    changes.manager(removedFromList(KIM_MANAGES.accountId))

    await waitFor(async () => expect(await listed()).toEqual(['Alex']))
  })

  it('shouldNotShowAnItemThatCameWithAnError', async () => {
    const { socket } = await follow(ROBIN)
    const reads = readsThatCanBeHeld(() => profileManagersData([ALEX_MANAGES], [TO_JO]))
    server.use(graphql.query('ProfileManagers', reads.resolver))
    const read = reads.holdNext()
    const placement = invitationEdge({ ...TO_LEE, inviterAccountId: null })

    act(() =>
      socket.publish('ManagerInvitationChanged', {
        data: { managerInvitationChanged: { profileId: ROBIN.id, placement } },
        errors: [
          {
            message: 'boom',
            path: ['managerInvitationChanged', 'placement', 'node', 'inviterAccountId'],
          },
        ],
      }),
    )

    // The page reads the lists again instead.
    await read.arrived
    expect(await listed()).toEqual(['Alex'])
    read.release()
    await waitFor(async () => expect(await listed()).toEqual(['Alex', 'jo@example.com']))
  })

  it('shouldLeaveTheListsAsTheyAreWhenALaterServerPlacesAnItemInAWayItDoesNotKnow', async () => {
    const { changes, socket } = await follow(ROBIN)
    const placement = { __typename: 'MovedElsewhere' }

    act(() => {
      const { id: profileId } = ROBIN
      socket.publish('ProfileManagerChanged', {
        data: { profileManagerChanged: { profileId, placement } },
      })
      socket.publish('ManagerInvitationChanged', {
        data: { managerInvitationChanged: { profileId, placement } },
      })
    })
    changes.manager(managerEdge(KIM_MANAGES))

    await waitFor(async () => expect(await listed()).toEqual(['Alex', 'Kim']))
  })

  // Nothing told of what changed while the person didn't manage the Profile.
  it('shouldReadTheListsAgainOnceThePersonManagesTheProfileAgain', async () => {
    const { changes, state } = await follow(ROBIN, { managers: [ALEX_MANAGES, KIM_MANAGES] })
    state.managers.set(ROBIN.id, [ALEX_MANAGES, JO_MANAGES])

    changes.manager(managerEdge(ALEX_MANAGES))

    await waitFor(async () => expect(await listed()).toEqual(['Alex', 'Jo']))
  })

  it('shouldReadWhereTheProfileIsSharedAgainOnceThePersonManagesTheProfileAgain', async () => {
    const request = share({ requestedByReader: true })
    const { changes, state } = await follow(ROBIN, { shares: [request] })
    const waits = /^Your request to share Robin's Profile with Cabin waits/
    expect(await screen.findByText(waits)).toBeVisible()
    state.shares.set(ROBIN.id, [])

    changes.manager(managerEdge(ALEX_MANAGES))

    await waitFor(() => expect(screen.queryByText(waits)).not.toBeInTheDocument())
  })

  it('shouldStayWhenAReadFromBeforeThePersonManagedTheProfileAgainAnswersLate', async () => {
    const { changes, socket, state } = await follow(ROBIN)
    const reads = readsThatCanBeHeld(() => ({ ...managedProfilesFixture(state.managed) }))
    server.use(graphql.query('ManagedProfiles', reads.resolver))
    const read = reads.holdNext()
    state.managed = [ALEX, SAM]
    act(() => socket.publish('NotificationsChanged', notificationsChanged([removalNews()])))
    await read.arrived
    state.managed = [ALEX, ROBIN, SAM]
    state.managers.set(ROBIN.id, [ALEX_MANAGES, KIM_MANAGES])

    const readAgain = answerDelivered('ManagedProfiles')
    changes.manager(managerEdge(ALEX_MANAGES))
    await waitFor(async () => expect(await listed()).toEqual(['Alex', 'Kim']))
    await act(() => readAgain)
    const seen = textsThatAppear()
    const late = answerDelivered('ManagedProfiles')
    await act(async () => {
      read.release()
      await late
    })

    changes.manager(managerEdge(JO_MANAGES))
    await waitFor(async () => expect(await listed()).toEqual(['Alex', 'Jo', 'Kim']))
    expect(await heading('Robin')).toBeVisible()
    expect(seen().filter((text) => text.includes('You no longer manage Robin.'))).toEqual([])
  })
})

describe('what the person is doing when a change arrives', () => {
  it('shouldCloseTheQuestionAboutAManagerWhoLeaves', async () => {
    const { changes, user } = await follow(ALEX, { managers: [ALEX_OWNS, KIM_MANAGES] })
    await user.click(screen.getByRole('button', { name: 'Remove Kim' }))
    await screen.findByRole('dialog')

    changes.manager(removedFromList(KIM_MANAGES.accountId))

    await status('Kim no longer manages your Profile.')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    await waitFor(async () => expect(await heading('Alex')).toHaveFocus())
  })

  it('shouldCloseTheQuestionAboutAnInvitationThatIsAnswered', async () => {
    const { changes, user } = await follow(ROBIN, { invitations: [TO_JO] })
    await user.click(screen.getByRole('button', { name: 'Cancel invitation to jo@example.com' }))
    await screen.findByRole('dialog')

    changes.invitation(removedFromList(TO_JO.id))

    await status('That invitation to jo@example.com no longer waits for an answer.')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    await waitFor(async () => expect(await heading('Robin')).toHaveFocus())
  })

  it('shouldCloseTheQuestionAboutAnInvitationWhoseTimeRunsOutAfterAReadThatFailed', async () => {
    const { user, changes } = await follow(ROBIN, { invitations: [TO_JO] })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true })
    const expiresAt = new Date(Date.now() + HOUR).toISOString()
    changes.invitation(
      invitationEdge({ ...TO_LEE, inviterAccountId: ALEX_MANAGES.accountId, expiresAt }),
    )
    await waitFor(async () => expect(await listed()).toContain('lee@example.com'))
    server.use(graphql.query('ProfileManagers', networkFailure))
    await user.click(screen.getByRole('button', { name: 'Cancel invitation to jo@example.com' }))
    await user.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Cancel invitation' }),
    )
    await screen.findByText("Couldn't load who manages Robin's Profile.")
    await user.click(screen.getByRole('button', { name: 'Cancel invitation to lee@example.com' }))
    await screen.findByRole('dialog')

    await vi.advanceTimersByTimeAsync(HOUR)

    expect(
      await screen.findByText('That invitation to lee@example.com no longer waits for an answer.'),
    ).toBeVisible()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('shouldTakeAwayTheNoticeThatAManagerLeftOnceTheyManageTheProfileAgain', async () => {
    const { changes, user } = await follow(ALEX, { managers: [ALEX_OWNS, KIM_MANAGES] })
    await user.click(screen.getByRole('button', { name: 'Remove Kim' }))
    await screen.findByRole('dialog')
    changes.manager(removedFromList(KIM_MANAGES.accountId))
    await status('Kim no longer manages your Profile.')

    changes.manager(managerEdge(KIM_MANAGES))

    await waitFor(async () => expect(await listed()).toEqual(['Alex', 'Kim']))
    await waitFor(() =>
      expect(screen.queryByText('Kim no longer manages your Profile.')).not.toBeInTheDocument(),
    )
  })

  it('shouldSayInAnOpenQuestionWhatIsStillCanceledWithTheManager', async () => {
    const { changes, user } = await follow(ALEX, {
      managers: [ALEX_OWNS, KIM_MANAGES],
      invitations: [TO_LEE],
    })
    await user.click(screen.getByRole('button', { name: 'Remove Kim' }))
    const question = await screen.findByRole('dialog')
    expect(question).toHaveTextContent("Kim's invitation to lee@example.com is canceled too.")

    changes.invitation(removedFromList(TO_LEE.id))
    changes.invitation(
      invitationEdge({ ...TO_LEE, id: 'to-max', recipientEmail: 'max@example.com' }),
    )

    await waitFor(() =>
      expect(question).toHaveTextContent("Kim's invitation to max@example.com is canceled too."),
    )
    expect(question).not.toHaveTextContent('lee@example.com')
  })

  it('shouldMoveFocusToTheHeadingWhenItsRowLeaves', async () => {
    const { changes } = await follow(ROBIN, { invitations: [TO_JO] })
    act(() => screen.getByRole('button', { name: 'Cancel invitation to jo@example.com' }).focus())

    changes.invitation(removedFromList(TO_JO.id))

    await waitFor(async () => expect(await heading('Robin')).toHaveFocus())
  })

  it('shouldLeaveFocusWhenOtherRowsChange', async () => {
    const { changes } = await follow(ROBIN, {
      managers: [ALEX_MANAGES, KIM_MANAGES],
      invitations: [TO_JO],
    })
    const cancel = screen.getByRole('button', { name: 'Cancel invitation to jo@example.com' })
    act(() => cancel.focus())

    changes.manager(removedFromList(KIM_MANAGES.accountId))
    changes.manager(managerEdge(JO_MANAGES))
    changes.invitation(invitationEdge(TO_LEE))

    await waitFor(async () =>
      expect(await listed()).toEqual(['Alex', 'Jo', 'lee@example.com', 'jo@example.com']),
    )
    expect(cancel).toHaveFocus()
  })

  it('shouldKeepAHalfTypedEmail', async () => {
    const { changes, user } = await follow(ROBIN, { managers: [ALEX_MANAGES, KIM_MANAGES] })
    await user.click(screen.getByRole('button', { name: 'Invite a manager' }))
    await user.keyboard('max@exa')

    changes.manager(removedFromList(KIM_MANAGES.accountId))
    changes.invitation(invitationEdge(TO_JO))
    await waitFor(async () => expect(await listed()).toEqual(['Alex', 'jo@example.com']))
    await user.keyboard('mple.com')

    expect(screen.getByLabelText('Email of the person to invite')).toHaveValue('max@example.com')
  })

  it('shouldSayThatTheLinkNoLongerWorksOnceTheInvitationIsAnswered', async () => {
    const { changes, state, user } = await follow(ROBIN)
    await user.click(screen.getByRole('button', { name: 'Invite a manager' }))
    await user.keyboard('jo@example.com{Enter}')
    await screen.findByText(new RegExp(INVITATION_CODE))
    await waitFor(async () => expect(await listed()).toEqual(['Alex', 'jo@example.com']))

    changes.invitation(removedFromList(state.invitations[0].id))

    expect(
      await screen.findByText(
        'This invitation to jo@example.com no longer waits for an answer, so its link no longer works.',
      ),
    ).toBeVisible()
    expect(screen.queryByText(new RegExp(INVITATION_CODE))).not.toBeInTheDocument()
  })

  it('shouldSayThatTheLinkNoLongerWorksWhenTheInvitationIsAnsweredBeforeTheListIsReadAgain', async () => {
    const { changes, state, user } = await follow(ROBIN)
    const reads = readsThatCanBeHeld(() => profileManagersData([ALEX_MANAGES], []))
    server.use(graphql.query('ProfileManagers', reads.resolver))
    const read = reads.holdNext()
    await user.click(screen.getByRole('button', { name: 'Invite a manager' }))
    await user.keyboard('jo@example.com{Enter}')
    await read.arrived

    changes.invitation(removedFromList(state.invitations[0].id))
    await waitFor(async () => expect(await listed()).toEqual(['Alex']))
    read.release()

    expect(
      await screen.findByText(/^This invitation to jo@example\.com no longer waits/),
    ).toBeVisible()
    expect(screen.queryByText(new RegExp(INVITATION_CODE))).not.toBeInTheDocument()
  })

  it('shouldListANewInvitationOnceAtItsPlaceWhenItsChangeComesBeforeTheAnswer', async () => {
    const { changes, user } = await follow(ROBIN)
    const sent = managerInvitation({ id: 'invitation-1', profileId: ROBIN.id })
    const answer = deferred()
    server.use(
      graphql.mutation('InviteProfileManager', async () => {
        await answer.promise
        return undefined
      }),
      graphql.query('ProfileManagers', networkFailure),
    )
    await user.click(screen.getByRole('button', { name: 'Invite a manager' }))
    await user.keyboard('jo@example.com{Enter}')

    changes.invitation(invitationEdge(sent, 2))
    await waitFor(async () => expect(await listed()).toEqual(['Alex', 'jo@example.com']))
    answer.resolve()
    await screen.findByText(new RegExp(INVITATION_CODE))
    changes.invitation(invitationEdge(TO_LEE, 1))

    await waitFor(async () =>
      expect(await listed()).toEqual(['Alex', 'lee@example.com', 'jo@example.com']),
    )
  })

  it('shouldOfferTheDeletionOnceTheLastOtherManagerLeaves', async () => {
    const { changes } = await follow(ROBIN, { managers: [ALEX_MANAGES, KIM_MANAGES] })
    expect(
      await screen.findByText("Kim also manages Robin's Profile. Kim must stop managing it first."),
    ).toBeVisible()

    changes.manager(removedFromList(KIM_MANAGES.accountId))

    expect(await screen.findByRole('button', { name: "Delete Robin's Profile" })).toBeVisible()
  })

  // Only the deletion of the Account deletes such a Profile, and its owner can't stop managing it.
  it('shouldNoLongerSpeakOfTheDeletionWhenTheProfileBecomesSomeonesOwn', async () => {
    const { changes } = await follow(ROBIN)
    expect(await screen.findByRole('button', { name: "Delete Robin's Profile" })).toBeVisible()

    changes.manager(managerEdge({ ...KIM_MANAGES, displayName: 'Robin', source: 'DERIVED' }))

    expect(await screen.findByText("Robin's own Account")).toBeVisible()
    expect(screen.queryByText(/must stop managing it first/)).not.toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Delete Profile' })).not.toBeInTheDocument()
  })

  it('shouldFollowOnlyTheProfileThatThePersonChose', async () => {
    const { changes, socket, state, user } = await follow(ROBIN, { invitations: [TO_JO] })
    const ofSam = managerChangesOf(socket, SAM)
    expect(ofSam.isFollowed()).toBe(false)

    await user.click(await screen.findByRole('button', { name: /, choose another Profile$/ }))
    await user.click(screen.getByRole('button', { name: 'Sam, Belongs to Cabin' }))
    await heading('Sam')
    await ofSam.followed()
    await waitFor(() => expect(state.managersRead).toHaveLength(4))

    await changes.abandoned()
    ofSam.manager(managerEdge(KIM_MANAGES))
    await waitFor(async () => expect(await listed()).toEqual(['Alex', 'Kim']))
  })

  it('shouldShowOnlyTheServersAnswerWhenThePersonComesBackToAProfile', async () => {
    const { changes, user } = await follow(ROBIN, { invitations: [TO_JO] })
    const choose = async (name: string) => {
      await user.click(await screen.findByRole('button', { name: /, choose another Profile$/ }))
      await user.click(screen.getByRole('button', { name }))
    }
    await choose('Sam, Belongs to Cabin')
    await heading('Sam')
    await changes.abandoned()
    const reads = readsThatCanBeHeld(() => profileManagersData([ALEX_MANAGES], []))
    server.use(graphql.query('ProfileManagers', reads.resolver))
    const read = reads.holdNext()
    const seen = textsThatAppear()

    await choose('Robin')
    await heading('Robin')
    await changes.followed()
    await read.arrived
    changes.manager(managerEdge(KIM_MANAGES))
    read.release()

    await waitFor(async () => expect(await listed()).toEqual(['Alex', 'Kim']))
    // What the page held before may be long out of date.
    expect(seen().filter((text) => text.includes('jo@example.com'))).toEqual([])
  })
})

describe('the end of the person’s own management while its list is open', () => {
  // The server lists no manager to someone who doesn't manage the Profile.
  it('shouldNotSayThatAnInvitationIsOverWhenOnlyTheirManagementEnded', async () => {
    // Only the Profile's own page knows then that the person managed it, so it gives the notice.
    const { state, user } = await follow(ROBIN, {
      invitations: [TO_JO],
      managedListFails: true,
      options: { watching: ROBIN },
    })
    await user.click(screen.getByRole('button', { name: 'Cancel invitation to jo@example.com' }))
    await screen.findByRole('dialog')
    state.managed = [ALEX, SAM]
    failReadsOfTheRight()
    // A screen reader hears a notice also when another one follows it at once.
    const seen = textsThatAppear()

    comeBackOnline()

    await status('You no longer manage Robin.')
    expect(seen().filter((text) => text.includes('no longer waits for an answer'))).toEqual([])
    expect(screen.queryByRole('region', { name: 'Managers' })).not.toBeInTheDocument()
  })

  it('shouldSaySoAndFollowNothingWhenTheServerRefusesTheChanges', async () => {
    const { changes, socket, state } = await follow(ROBIN, { options: { watching: ROBIN } })
    state.managed = [ALEX, SAM]
    failReadsOfTheRight()
    const before = socket.state.subscribes.length

    changes.refuse()

    await status('You no longer manage Robin.')
    expect(changes.isFollowed()).toBe(false)
    expect(socket.state.subscribes.slice(before)).toEqual([])
  })

  // A ServerAdmin still reads the list, so the change that ends their management arrives.
  it('shouldSaySoWhenTheChangeSaysIt', async () => {
    const { changes } = await follow(ROBIN, {
      managers: [ALEX_MANAGES, KIM_MANAGES],
      options: { authority: { serverAdmin: true } },
    })
    failReadsOfTheRight()

    changes.manager(removedFromList(ALEX_MANAGES.accountId))

    await status('You no longer manage Robin.')
    expect(screen.queryByRole('region', { name: 'Managers' })).not.toBeInTheDocument()
  })

  it('shouldSaySoOnceWhenTheChangeComesBeforeTheAnswerToTheirOwnRequest', async () => {
    const { changes, state, user } = await follow(ROBIN, {
      managers: [ALEX_MANAGES, KIM_MANAGES],
      options: { authority: { serverAdmin: true }, watching: ROBIN },
    })
    const answer = deferred()
    server.use(
      graphql.mutation('RelinquishProfileManagement', async () => {
        await answer.promise
        return undefined
      }),
    )
    await user.click(screen.getByRole('button', { name: "Stop managing Robin's Profile" }))
    const question = await screen.findByRole('dialog')
    await user.click(within(question).getByRole('button', { name: 'Stop managing' }))
    failReadsOfTheRight()

    changes.manager(removedFromList(ALEX_MANAGES.accountId))

    await status('You no longer manage Robin.')
    expect(await screen.findByText("Robin's managers change these settings.")).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Dismiss notification' }))
    const readAfterTheAnswer = vi.fn(networkFailure)
    server.use(graphql.query('ManagedProfiles', readAfterTheAnswer))
    answer.resolve()
    await waitFor(() => expect(readAfterTheAnswer).toHaveBeenCalled())
    expect(state.managerChanges).toEqual([['stop', 'Robin']])
    expect(screen.queryByText('You no longer manage Robin.')).not.toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })
})

describe('a list of managers with more of them than the page has read', () => {
  it('shouldLeaveOutAManagerWhoSortsAfterThoseItHasRead', async () => {
    const { changes } = await follow(ROBIN, {
      managers: [ALEX_MANAGES, KIM_MANAGES],
      moreManagers: true,
    })

    changes.manager(managerEdge(ZOE_MANAGES))
    changes.manager(managerEdge(JO_MANAGES))

    await waitFor(async () => expect(await listed()).toEqual(['Alex', 'Jo', 'Kim']))
  })

  it('shouldNotSayThatAManagerLeftWhoIsBeyondWhatItRead', async () => {
    const { state, user } = await follow(ALEX, {
      managers: [ALEX_OWNS, KIM_MANAGES],
      moreManagers: true,
    })
    await user.click(screen.getByRole('button', { name: 'Remove Kim' }))
    const question = await screen.findByRole('dialog')
    state.managers.set(ALEX.id, [ALEX_OWNS, JO_MANAGES])

    comeBackOnline()

    await waitFor(async () => expect(await listed()).toEqual(['Alex', 'Jo']))
    expect(question).toBeVisible()
    expect(screen.queryByText('Kim no longer manages your Profile.')).not.toBeInTheDocument()
  })

  it('shouldKeepTheSettingsWhenThePersonIsBeyondWhatItRead', async () => {
    const { state } = await follow(ROBIN, { moreManagers: true })
    state.managers.set(ROBIN.id, [JO_MANAGES])

    comeBackOnline()

    await waitFor(async () => expect(await listed()).toEqual(['Jo']))
    expect(await heading('Robin')).toBeVisible()
  })
})
