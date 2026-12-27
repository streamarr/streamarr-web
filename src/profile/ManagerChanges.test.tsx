import { screen, waitFor, within } from '@testing-library/react'
import { graphql, HttpResponse } from 'msw'
import { describe, expect, it } from 'vitest'
import { comeBackOnline, networkFailure } from '../test/graphqlResponses'
import { ALEX_MANAGES, KIM_MANAGES, managerInvitation } from '../test/profileManagersFixtures'
import { share, sharesData } from '../test/profileShareFixtures'
import { renderAppAt } from '../test/render'
import { server } from '../test/server'
import {
  ALEX,
  failReadsOfTheRight,
  ROBIN,
  SAM,
  serveSettingsProfiles,
  type TestProfile,
} from '../test/settingsProfiles'

type User = ReturnType<typeof renderAppAt>['user']

const detailsOf = ({ id }: TestProfile) => `/settings/profile/details?profile=${id}`
const row = () => screen.findByRole('region', { name: 'Managers' })
const heading = (name: string) => screen.findByRole('heading', { level: 1, name })
const press = async (user: User, name: string) =>
  user.click(await screen.findByRole('button', { name }))
const status = (text: string) =>
  waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(text))
const answer = async (user: User, question: HTMLElement, name: string) =>
  user.click(within(question).getByRole('button', { name }))

const TO_LEE = managerInvitation({
  id: 'invitation-to-lee',
  recipientEmail: 'lee@example.com',
  inviterAccountId: KIM_MANAGES.accountId,
  inviterDisplayName: 'Kim',
})
const LAKE_HOUSE = { __typename: 'HouseholdSummary' as const, id: 'lake-house', name: 'Lake House' }

describe('canceling an invitation to manage a Profile', () => {
  const askToCancel = async (user: User) => {
    await press(user, 'Cancel invitation to jo@example.com')
    return screen.findByRole('dialog', { name: 'Cancel your invitation to jo@example.com?' })
  }

  it('shouldCancelTheInvitationAfterAQuestion', async () => {
    const state = serveSettingsProfiles()
    state.invitations = [managerInvitation()]
    const { user } = renderAppAt(detailsOf(ROBIN))

    const question = await askToCancel(user)
    expect(question).toHaveTextContent(
      "The invitation and its link stop working. To have this person manage Robin's Profile later, send a new invitation.",
    )
    expect(state.managerChanges).toEqual([])
    await answer(user, question, 'Cancel invitation')

    await status('You canceled your invitation to jo@example.com.')
    expect(state.managerChanges).toEqual([['cancel', 'jo@example.com']])
    await waitFor(async () =>
      expect(within(await row()).queryByText('jo@example.com')).not.toBeInTheDocument(),
    )
    expect(await heading('Robin')).toHaveFocus()
  })

  it('shouldTakeTheInvitationOutOfTheListAlsoWhenTheListCannotBeReadAfterIt', async () => {
    const state = serveSettingsProfiles()
    state.invitations = [managerInvitation()]
    const { user } = renderAppAt(detailsOf(ROBIN))
    const question = await askToCancel(user)
    server.use(graphql.query('ProfileManagers', networkFailure))

    await answer(user, question, 'Cancel invitation')

    await status('You canceled your invitation to jo@example.com.')
    expect(within(await row()).queryByText('jo@example.com')).not.toBeInTheDocument()
    expect(within(await row()).getByText('You')).toBeVisible()
  })

  it('shouldKeepTheInvitationWhenThePersonGoesBack', async () => {
    const state = serveSettingsProfiles()
    state.invitations = [managerInvitation()]
    const { user } = renderAppAt(detailsOf(ROBIN))

    await answer(user, await askToCancel(user), 'Go back')

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(state.managerChanges).toEqual([])
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Cancel invitation to jo@example.com' }),
      ).toHaveFocus(),
    )
  })

  it('shouldBelongToTheManagerWhoSentTheInvitation', async () => {
    const state = serveSettingsProfiles()
    state.managers.set(ROBIN.id, [ALEX_MANAGES, KIM_MANAGES])
    state.invitations = [TO_LEE]
    renderAppAt(detailsOf(ROBIN))

    expect(await within(await row()).findByText('Kim invited this person')).toBeVisible()
    expect(screen.queryByRole('button', { name: /^Cancel invitation/ })).not.toBeInTheDocument()
  })

  it('shouldKeepTheServersWordsInTheQuestionAndReadTheListAgain', async () => {
    const state = serveSettingsProfiles()
    state.invitations = [managerInvitation()]
    const { user } = renderAppAt(detailsOf(ROBIN))
    const question = await askToCancel(user)
    state.invitations = []

    await answer(user, question, 'Cancel invitation')

    expect(await within(question).findByRole('alert')).toHaveTextContent(
      'That invitation no longer waits for an answer.',
    )
    await waitFor(async () =>
      expect(within(await row()).queryByText('jo@example.com')).not.toBeInTheDocument(),
    )
    await answer(user, question, 'Go back')
    expect(await heading('Robin')).toHaveFocus()
  })

  it('shouldSayWhenTheCancelIsNotConfirmed', async () => {
    const state = serveSettingsProfiles()
    state.invitations = [managerInvitation()]
    const { user } = renderAppAt(detailsOf(ROBIN))
    server.use(graphql.mutation('CancelManagerInvitation', networkFailure))
    const question = await askToCancel(user)

    await answer(user, question, 'Cancel invitation')

    expect(await within(question).findByRole('alert')).toHaveTextContent(
      "Couldn't confirm that the invitation was canceled. Try again.",
    )
  })

  it('shouldCloseTheQuestionWhenTheInvitationIsAnsweredMeanwhile', async () => {
    const state = serveSettingsProfiles()
    state.invitations = [managerInvitation()]
    const { user } = renderAppAt(detailsOf(ROBIN))
    await askToCancel(user)
    state.invitations = []

    comeBackOnline()

    await status('Your invitation to jo@example.com no longer waits for an answer.')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })
})

describe('removing a manager', () => {
  const ALEX_OWNS = { ...ALEX_MANAGES, source: 'DERIVED' as const }
  const askToRemoveKim = async (user: User) => {
    await press(user, 'Remove Kim')
    return screen.findByRole('dialog', { name: 'Remove Kim as a manager of your Profile?' })
  }

  it('shouldRemoveAManagerOfThePersonsOwnProfileAfterAQuestion', async () => {
    const state = serveSettingsProfiles()
    state.managers.set(ALEX.id, [ALEX_OWNS, KIM_MANAGES])
    const { user } = renderAppAt(detailsOf(ALEX))

    const question = await askToRemoveKim(user)
    expect(question).toHaveTextContent(
      'Kim can no longer change the settings of your Profile as a manager. To have Kim manage it again, you must invite Kim, and Kim must accept.',
    )
    expect(question).not.toHaveTextContent('cancel')
    await answer(user, question, 'Remove')

    await status('You removed Kim as a manager of your Profile.')
    expect(state.managerChanges).toEqual([['remove', 'Alex', 'Kim']])
    await waitFor(async () =>
      expect(within(await row()).queryByText('Kim')).not.toBeInTheDocument(),
    )
  })

  it('shouldSayWhatElseIsCanceled', async () => {
    const state = serveSettingsProfiles()
    state.managers.set(ALEX.id, [ALEX_OWNS, KIM_MANAGES])
    state.invitations = [{ ...TO_LEE, profileId: ALEX.id }]
    state.shares.set(ALEX.id, [share({ requestedByReader: true }), share({ id: 'theirs' })])
    const { user } = renderAppAt(detailsOf(ALEX))
    await screen.findByText('lee@example.com')

    const question = await askToRemoveKim(user)

    expect(question).toHaveTextContent("Kim's invitation to lee@example.com is canceled too.")
    await waitFor(() =>
      expect(question).toHaveTextContent(
        'A request to share your Profile with Cabin waits. If Kim made it, it is canceled too.',
      ),
    )
  })

  it('shouldSayThatSeveralInvitationsAndRequestsAreCanceled', async () => {
    const state = serveSettingsProfiles()
    state.managers.set(ALEX.id, [ALEX_OWNS, KIM_MANAGES])
    state.invitations = [
      { ...TO_LEE, profileId: ALEX.id },
      { ...TO_LEE, id: 'another', recipientEmail: 'max@example.com', profileId: ALEX.id },
    ]
    state.shares.set(ALEX.id, [
      share({ id: 'to-cabin' }),
      share({ id: 'to-lake-house', householdId: LAKE_HOUSE.id, household: LAKE_HOUSE }),
    ])
    const { user } = renderAppAt(detailsOf(ALEX))
    await screen.findByText('max@example.com')

    const question = await askToRemoveKim(user)

    expect(question).toHaveTextContent(
      "Kim's invitations to lee@example.com and max@example.com are canceled too.",
    )
    await waitFor(() =>
      expect(question).toHaveTextContent(
        'Requests to share your Profile with Cabin and Lake House wait. Those that Kim made are canceled too.',
      ),
    )
  })

  it('shouldSayThatManagementEndedWhenThePersonMayNoLongerRemoveAnyone', async () => {
    const state = serveSettingsProfiles({ watching: ROBIN })
    state.managers.set(ALEX.id, [ALEX_OWNS, KIM_MANAGES])
    const { user } = renderAppAt(detailsOf(ALEX))
    const question = await askToRemoveKim(user)
    state.managed = [ROBIN]
    failReadsOfTheRight()

    await answer(user, question, 'Remove')

    await status('You no longer manage your Profile.')
    expect(await heading('Robin')).toBeVisible()
  })

  it('shouldTakeTheManagerAndTheirInvitationsOutAlsoWhenTheListCannotBeReadAfterIt', async () => {
    const state = serveSettingsProfiles()
    state.managers.set(ALEX.id, [ALEX_OWNS, KIM_MANAGES])
    state.invitations = [
      { ...TO_LEE, profileId: ALEX.id },
      managerInvitation({ profileId: ALEX.id }),
    ]
    const { user } = renderAppAt(detailsOf(ALEX))
    const question = await askToRemoveKim(user)
    server.use(graphql.query('ProfileManagers', networkFailure))

    await answer(user, question, 'Remove')

    await screen.findByText("Couldn't load who manages your Profile.")
    expect(within(await row()).queryByText('Kim')).not.toBeInTheDocument()
    expect(within(await row()).queryByText('lee@example.com')).not.toBeInTheDocument()
    expect(within(await row()).getByText('jo@example.com')).toBeVisible()
  })

  it('shouldBelongToThePersonWhoseOwnProfileItIs', async () => {
    const state = serveSettingsProfiles()
    state.managers.set(ROBIN.id, [ALEX_MANAGES, KIM_MANAGES])
    renderAppAt(detailsOf(ROBIN))

    expect(await within(await row()).findByText('Kim')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Remove Kim' })).not.toBeInTheDocument()
  })

  // The session names at most 100 Profiles to watch as, and the person's own can be past them.
  it('shouldBelongToThatPersonAlsoWhenTheirProfileIsNotAmongThoseToWatchAs', async () => {
    const state = serveSettingsProfiles({ watching: ROBIN, selectable: [ROBIN] })
    state.managers.set(ALEX.id, [ALEX_OWNS, KIM_MANAGES])
    renderAppAt(detailsOf(ALEX))

    expect(await screen.findByRole('button', { name: 'Remove Kim' })).toBeVisible()
  })

  it('shouldCloseTheQuestionWhenTheManagerLeavesMeanwhile', async () => {
    const state = serveSettingsProfiles()
    state.managers.set(ALEX.id, [ALEX_OWNS, KIM_MANAGES])
    const { user } = renderAppAt(detailsOf(ALEX))
    await askToRemoveKim(user)
    state.managers.set(ALEX.id, [ALEX_OWNS])

    comeBackOnline()

    await status('Kim no longer manages your Profile.')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })
})

describe('giving up the management of a Profile', () => {
  const askToStop = async (user: User, name = 'Robin') => {
    await press(user, `Stop managing ${name}'s Profile`)
    return screen.findByRole('dialog', { name: `Stop managing ${name}'s Profile?` })
  }

  it('shouldEndAfterAQuestionAndOpenTheWatchedProfile', async () => {
    const state = serveSettingsProfiles()
    const { user } = renderAppAt(detailsOf(ROBIN))

    const question = await askToStop(user)
    expect(question).toHaveTextContent(
      "You can no longer change the settings of Robin's Profile as a manager. To manage it again, a manager must invite you.",
    )
    await waitFor(() => expect(question).not.toHaveTextContent('cancel'))
    await answer(user, question, 'Stop managing')

    await status('You no longer manage Robin.')
    expect(state.managerChanges).toEqual([['stop', 'Robin']])
    expect(await heading('Alex')).toHaveFocus()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('shouldLeaveOnlyFactsOfTheProfileThatThePersonWatchesAs', async () => {
    serveSettingsProfiles({ watching: ROBIN })
    const { user } = renderAppAt(detailsOf(ROBIN))

    await answer(user, await askToStop(user), 'Stop managing')

    await status('You no longer manage Robin.')
    expect(await screen.findByText("Robin's managers change these settings.")).toBeVisible()
    expect(screen.queryByRole('region', { name: 'Managers' })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Sharing' })).not.toBeInTheDocument()
    await waitFor(async () => expect(await heading('Robin')).toHaveFocus())
  })

  it('shouldSayWhichInvitationsAndRequestsOfThePersonAreCanceled', async () => {
    const state = serveSettingsProfiles()
    state.managers.set(ROBIN.id, [ALEX_MANAGES, KIM_MANAGES])
    state.invitations = [managerInvitation(), TO_LEE]
    state.shares.set(ROBIN.id, [
      share({ requestedByReader: true }),
      share({ id: 'of-kim', householdId: LAKE_HOUSE.id, household: LAKE_HOUSE }),
    ])
    const { user } = renderAppAt(detailsOf(ROBIN))
    await screen.findByText('jo@example.com')

    const question = await askToStop(user)

    expect(question).toHaveTextContent('Your invitation to jo@example.com is canceled too.')
    await waitFor(() =>
      expect(question).toHaveTextContent(
        "Your request to share Robin's Profile with Cabin is canceled too. To ask again, you need a new share code from Cabin.",
      ),
    )
    expect(question).not.toHaveTextContent('lee@example.com')
    expect(question).not.toHaveTextContent('Lake House')
  })

  it('shouldNameEveryHouseholdWhoseRequestIsCanceled', async () => {
    const state = serveSettingsProfiles()
    state.shares.set(ROBIN.id, [
      share({ requestedByReader: true }),
      share({
        id: 'to-lake-house',
        requestedByReader: true,
        householdId: LAKE_HOUSE.id,
        household: LAKE_HOUSE,
      }),
      share({ id: 'shared-already', requestedByReader: true, status: 'ACTIVE' }),
    ])
    const { user } = renderAppAt(detailsOf(ROBIN))

    const question = await askToStop(user)

    await waitFor(() =>
      expect(question).toHaveTextContent(
        "Your requests to share Robin's Profile with Cabin and Lake House are canceled too. To ask again, you need a new share code from each of them.",
      ),
    )
  })

  it('shouldSayThatRequestsAreCanceledAlsoWhenTheyCannotBeRead', async () => {
    serveSettingsProfiles()
    server.use(graphql.query('ProfileShares', networkFailure))
    const { user } = renderAppAt(detailsOf(ROBIN))

    expect(await askToStop(user)).toHaveTextContent(
      "Any request of yours to share Robin's Profile that still waits is canceled too.",
    )
  })

  it('shouldKeepTheServersWordsInTheQuestionWhenTheProfileNeedsTheManager', async () => {
    const state = serveSettingsProfiles()
    state.managerNeeded = 'The Profile needs an eligible Profile manager in its Household.'
    const { user } = renderAppAt(detailsOf(SAM))
    const question = await askToStop(user, 'Sam')

    await answer(user, question, 'Stop managing')

    expect(await within(question).findByRole('alert')).toHaveTextContent(
      'The Profile needs an eligible Profile manager in its Household.',
    )
    expect(await heading('Sam')).toBeInTheDocument()
  })

  it('shouldSayThatManagementEndedWhenSomeoneElseEndedItFirst', async () => {
    const state = serveSettingsProfiles()
    const { user } = renderAppAt(detailsOf(ROBIN))
    const question = await askToStop(user)
    state.managed = [ALEX]
    failReadsOfTheRight()

    await answer(user, question, 'Stop managing')

    await status('You no longer manage Robin.')
    expect(await heading('Alex')).toBeVisible()
  })

  it('shouldEndAlsoWhenTheServersAnswerIsLost', async () => {
    const state = serveSettingsProfiles()
    server.use(
      graphql.mutation('RelinquishProfileManagement', () => {
        state.managed = [ALEX]
        return networkFailure()
      }),
    )
    const { user } = renderAppAt(detailsOf(ROBIN))

    await answer(user, await askToStop(user), 'Stop managing')

    expect(await heading('Alex')).toBeVisible()
    await status('You no longer manage Robin.')
  })

  it('shouldSayThatRequestsAreCanceledAlsoWhenTheServerHasMoreOfThem', async () => {
    serveSettingsProfiles()
    const { profileShares } = sharesData([share({ requestedByReader: true })])
    const pageInfo = { hasNextPage: true, endCursor: 'share-1' }
    server.use(
      graphql.query('ProfileShares', () =>
        HttpResponse.json({ data: { profileShares: { ...profileShares, pageInfo } } }),
      ),
    )
    const { user } = renderAppAt(detailsOf(ROBIN))
    // The page names the one that it knows where that is true.
    await screen.findByText(/^Your request to share Robin's Profile with Cabin waits/)

    const question = await askToStop(user)

    expect(question).toHaveTextContent(
      "Any request of yours to share Robin's Profile that still waits is canceled too.",
    )
    expect(question).not.toHaveTextContent('Cabin')
  })

  it('shouldNotBeOfferedToThePersonWhoseOwnProfileItIs', async () => {
    const state = serveSettingsProfiles()
    state.managers.set(ALEX.id, [{ ...ALEX_MANAGES, source: 'DERIVED' }])
    renderAppAt(detailsOf(ALEX))

    expect(await within(await row()).findByText('You')).toBeVisible()
    expect(screen.queryByRole('button', { name: /^Stop managing/ })).not.toBeInTheDocument()
  })
})
