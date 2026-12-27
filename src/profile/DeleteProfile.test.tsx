import { screen, waitFor, within } from '@testing-library/react'
import { graphql, http, HttpResponse } from 'msw'
import { describe, expect, it, vi } from 'vitest'
import { deferred } from '../test/deferred'
import { comeBackOnline, networkFailure } from '../test/graphqlResponses'
import { HOUSEHOLD_ID } from '../test/meFixture'
import {
  ALEX_MANAGES,
  KIM_MANAGES,
  managerInvitation,
  PASSWORD,
} from '../test/profileManagersFixtures'
import { share } from '../test/profileShareFixtures'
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
import { textsIn } from '../test/textsIn'

type User = ReturnType<typeof renderAppAt>['user']

const detailsOf = ({ id }: TestProfile) => `/settings/profile/details?profile=${id}`
const row = () => screen.findByRole('region', { name: 'Delete Profile' })
const heading = (name: string) => screen.findByRole('heading', { level: 1, name })
const field = () => screen.getByLabelText('Password of your Account')
const status = (text: string) =>
  waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(text))
/** Each sentence that says what keeps the Profile from being deleted. */
const obstacles = async () =>
  within(await row())
    .getAllByRole('listitem')
    .map(({ textContent }) => textContent)

async function askToDelete(user: User) {
  await user.click(await screen.findByRole('button', { name: "Delete Robin's Profile" }))
  return screen.findByRole('dialog', { name: "Delete Robin's Profile?" })
}
const confirm = async (user: User, question: HTMLElement) =>
  user.click(within(question).getByRole('button', { name: 'Delete Profile' }))

const INTO_SMITH_FAMILY = share({
  id: 'into-smith-family',
  householdId: HOUSEHOLD_ID,
  household: { __typename: 'HouseholdSummary', id: HOUSEHOLD_ID, name: 'Smith Family' },
  status: 'ACTIVE',
})

describe('what keeps a Profile from being deleted', () => {
  it('shouldSayWhatThePersonMustEndFirstAndLeadThere', async () => {
    const state = serveSettingsProfiles()
    state.shares.set(ROBIN.id, [INTO_SMITH_FAMILY, share({ requestedByReader: true })])
    state.invitations = [managerInvitation()]
    const { router, user } = renderAppAt(detailsOf(ROBIN))

    expect(
      await within(await row()).findByText("You can't delete Robin's Profile yet."),
    ).toBeVisible()
    expect(await obstacles()).toEqual([
      "Robin's Profile is shared with Smith Family. Stop sharing it first.",
      "Your request to share Robin's Profile with Cabin waits for an answer. Cancel the request first.",
      'Your invitation to jo@example.com waits for an answer. Cancel the invitation first.',
    ])
    expect(screen.queryByRole('button', { name: /^Delete/ })).not.toBeInTheDocument()

    await user.click(screen.getByRole('link', { name: 'Stop sharing it' }))
    expect(await heading("Sharing Robin's Profile")).toBeVisible()
    expect(router.state.location.search).toEqual({ profile: ROBIN.id })
  })

  it('shouldSayWhoElseMustEndWhatThePersonMayNot', async () => {
    const state = serveSettingsProfiles()
    state.managers.set(ROBIN.id, [ALEX_MANAGES, KIM_MANAGES])
    state.shares.set(ROBIN.id, [
      share({ status: 'ACTIVE' }),
      share({
        id: 'to-lake-house',
        householdId: 'lake-house',
        household: { __typename: 'HouseholdSummary', id: 'lake-house', name: 'Lake House' },
      }),
    ])
    state.invitations = [
      managerInvitation({ inviterAccountId: KIM_MANAGES.accountId, inviterDisplayName: 'Kim' }),
    ]
    renderAppAt(detailsOf(ROBIN))
    await within(await row()).findByText("You can't delete Robin's Profile yet.")

    expect(await obstacles()).toEqual([
      "Robin's Profile is shared with Cabin. An admin of Cabin can stop sharing it.",
      "Someone else's request to share Robin's Profile with Lake House waits for an answer. The person who made it can cancel it.",
      "Kim also manages Robin's Profile. Kim must stop managing it first.",
      "Kim's invitation to jo@example.com waits for an answer. Kim can cancel it.",
    ])
    expect(within(await row()).queryByRole('link')).not.toBeInTheDocument()
  })

  it('shouldOfferTheDeletionOnceNothingIsInTheWay', async () => {
    const state = serveSettingsProfiles()
    state.managers.set(ROBIN.id, [ALEX_MANAGES, KIM_MANAGES])
    renderAppAt(detailsOf(ROBIN))
    await within(await row()).findByText("You can't delete Robin's Profile yet.")
    state.managers.delete(ROBIN.id)

    comeBackOnline()

    expect(await screen.findByRole('button', { name: "Delete Robin's Profile" })).toBeEnabled()
    expect(screen.queryByText("You can't delete Robin's Profile yet.")).not.toBeInTheDocument()
  })

  it('shouldNotBeOfferedForAPersonalProfile', async () => {
    const state = serveSettingsProfiles({ managed: [ALEX, { ...SAM, personalProfile: true }] })
    const { router } = renderAppAt(detailsOf(ALEX))
    await within(await screen.findByRole('region', { name: 'Managers' })).findByText('You')
    expect(screen.queryByRole('region', { name: 'Delete Profile' })).not.toBeInTheDocument()

    state.managers.set(SAM.id, [ALEX_MANAGES])
    await router.navigate({ to: '.', search: { profile: SAM.id } })
    await heading('Sam')
    await within(await screen.findByRole('region', { name: 'Managers' })).findByText('You')
    expect(screen.queryByRole('region', { name: 'Delete Profile' })).not.toBeInTheDocument()
  })

  it('shouldOfferRetryWhenItCannotTellWhereTheProfileIsShared', async () => {
    serveSettingsProfiles()
    server.use(graphql.query('ProfileShares', networkFailure, { once: true }))
    const { user } = renderAppAt(detailsOf(ROBIN))

    expect(await within(await row()).findByRole('alert')).toHaveTextContent(
      "Couldn't load where Robin's Profile is shared, so you can't delete it now.",
    )
    await user.click(within(await row()).getByRole('button', { name: 'Retry' }))

    expect(await screen.findByRole('button', { name: "Delete Robin's Profile" })).toBeVisible()
  })
})

describe('deleting a Profile', () => {
  it('shouldLeadToSignInAndBackWhenTheSessionHasEnded', async () => {
    serveSettingsProfiles()
    server.use(
      http.post('/api/auth/reauth', () =>
        HttpResponse.json(
          { code: 'AUTHENTICATION_REQUIRED', message: 'Sign in to continue.' },
          { status: 401 },
        ),
      ),
    )
    const { router, user } = renderAppAt(detailsOf(ROBIN))
    // What the page still holds was for the session that ended, so nothing asks to keep it.
    await user.click(await screen.findByRole('button', { name: 'Invite a manager' }))
    await user.type(screen.getByRole('textbox'), 'jo@example.com')
    await askToDelete(user)

    await user.type(field(), `${PASSWORD}{Enter}`)

    await waitFor(() => expect(router.state.location.pathname).toBe('/login'))
    expect(router.state.location.search).toEqual({ redirect: detailsOf(ROBIN) })
    await screen.findByRole('button', { name: 'Sign in' })
  })

  it('shouldDeleteItOnceThePersonConfirmsWithTheirPassword', async () => {
    const state = serveSettingsProfiles()
    const { user } = renderAppAt(detailsOf(ROBIN))

    const question = await askToDelete(user)
    expect(question).toHaveTextContent(
      "Robin's watch history, progress and preferences are deleted with the Profile. Nobody can undo this.",
    )
    await waitFor(() => expect(field()).toHaveFocus())
    expect(within(question).getByRole('button', { name: 'Delete Profile' })).toBeDisabled()
    await user.type(field(), PASSWORD)
    await confirm(user, question)

    await status("You deleted Robin's Profile.")
    expect(state.managerChanges).toEqual([['delete', 'Robin']])
    expect(await heading('Alex')).toHaveFocus()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.queryByText(/no longer manage/)).not.toBeInTheDocument()
  })

  it('shouldTakeEnterInTheFieldAsTheConfirmation', async () => {
    const state = serveSettingsProfiles()
    const { user } = renderAppAt(detailsOf(ROBIN))
    await askToDelete(user)

    await user.type(field(), `{Enter}${PASSWORD}{Enter}`)

    await status("You deleted Robin's Profile.")
    expect(state.managerChanges).toHaveLength(1)
  })

  it('shouldKeepTheProfileAndAskAgainWhenThePasswordIsWrong', async () => {
    const state = serveSettingsProfiles()
    const { user } = renderAppAt(detailsOf(ROBIN))
    const question = await askToDelete(user)

    await user.type(field(), 'wrong')
    await confirm(user, question)

    expect(await within(question).findByRole('alert')).toBeVisible()
    expect(field()).toHaveAccessibleDescription("That isn't the password of your Account.")
    expect(state.managerChanges).toEqual([])
    expect(field()).toHaveFocus()
    await user.clear(field())
    await user.type(field(), `${PASSWORD}{Enter}`)
    await status("You deleted Robin's Profile.")
  })

  it('shouldSayHowLongToWaitAfterTooManyAttempts', async () => {
    serveSettingsProfiles()
    server.use(
      http.post('/api/auth/reauth', () =>
        HttpResponse.json(
          {
            code: 'TOO_MANY_CREDENTIAL_ATTEMPTS',
            message: 'Too many attempts.',
          },
          { status: 429, headers: { 'Retry-After': '90' } },
        ),
      ),
    )
    const { user } = renderAppAt(detailsOf(ROBIN))
    const question = await askToDelete(user)

    await user.type(field(), PASSWORD)
    await confirm(user, question)

    expect(await within(question).findByRole('alert')).toHaveTextContent(
      'Too many attempts. Try again in 2 minutes.',
    )
    expect(field()).not.toHaveAccessibleDescription()
    expect(within(question).getByRole('button', { name: 'Cancel' })).toHaveFocus()
  })

  it.each([
    [
      'the check of the password',
      http.post('/api/auth/reauth', networkFailure),
      "Couldn't check your password. Try again.",
    ],
    [
      'the deletion',
      graphql.mutation('DeleteProfile', networkFailure),
      "Couldn't confirm that Robin's Profile was deleted. Try again.",
    ],
  ])('shouldSayWhatIsNotConfirmedWhenTheAnswerIsLostTo(%s)', async (_, handler, words) => {
    serveSettingsProfiles()
    server.use(handler)
    const { user } = renderAppAt(detailsOf(ROBIN))
    const question = await askToDelete(user)

    await user.type(field(), `${PASSWORD}{Enter}`)

    expect(await within(question).findByRole('alert')).toHaveTextContent(words)
    expect(field()).not.toHaveAccessibleDescription()
  })

  it('shouldKeepTheServersWordsAndShowWhatIsInTheWayNow', async () => {
    const state = serveSettingsProfiles()
    const { user } = renderAppAt(detailsOf(ROBIN))
    const question = await askToDelete(user)
    state.managers.set(ROBIN.id, [ALEX_MANAGES, KIM_MANAGES])

    await user.type(field(), PASSWORD)
    await confirm(user, question)

    expect(await within(question).findByRole('alert')).toHaveTextContent(
      'Deletion needs an unlinked, unshared Profile with you as its only manager and no invitation to manage it waiting.',
    )
    // The password was right, so the field isn't what the person must change.
    expect(within(question).getByRole('button', { name: 'Cancel' })).toHaveFocus()
    await user.click(within(question).getByRole('button', { name: 'Cancel' }))
    expect(await obstacles()).toEqual([
      "Kim also manages Robin's Profile. Kim must stop managing it first.",
    ])
    await waitFor(async () => expect(await heading('Robin')).toHaveFocus())
  })

  it('shouldForgetThePasswordWhenThePersonLeavesTheQuestion', async () => {
    serveSettingsProfiles()
    const { user } = renderAppAt(detailsOf(ROBIN))
    await askToDelete(user)
    await user.type(field(), 'wrong{Enter}')
    const question = screen.getByRole('dialog')
    await within(question).findByRole('alert')

    await user.click(within(question).getByRole('button', { name: 'Cancel' }))
    await askToDelete(user)

    expect(field()).toHaveValue('')
    expect(within(screen.getByRole('dialog')).queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shouldKeepThePasswordOutOfTheAddressAndOutOfWhatTheClientHolds', async () => {
    serveSettingsProfiles()
    const { apolloClient, router, user } = renderAppAt(detailsOf(ROBIN))
    const visited: string[] = []
    router.subscribe('onBeforeNavigate', ({ toLocation }) => visited.push(toLocation.href))
    const write = vi.spyOn(apolloClient.cache, 'write')
    await askToDelete(user)

    await user.type(field(), `${PASSWORD}{Enter}`)
    await status("You deleted Robin's Profile.")

    expect(JSON.stringify([visited, write.mock.calls])).not.toContain(PASSWORD)
    expect(textsIn(apolloClient).filter((text) => text.includes(PASSWORD))).toEqual([])
    expect(document.body).not.toHaveTextContent(PASSWORD)
  })

  it('shouldNotBeDismissedWhileItIsOnItsWay', async () => {
    const state = serveSettingsProfiles()
    const { promise, resolve } = deferred()
    server.use(
      graphql.mutation(
        'DeleteProfile',
        async () => {
          await promise
          return undefined
        },
        { once: true },
      ),
    )
    const { user } = renderAppAt(detailsOf(ROBIN))
    const question = await askToDelete(user)

    await user.type(field(), `${PASSWORD}{Enter}{Enter}`)
    await waitFor(() =>
      expect(within(question).getByRole('button', { name: 'Cancel' })).toBeDisabled(),
    )
    await user.keyboard('{Escape}')
    expect(screen.getByRole('dialog')).toBeVisible()
    resolve()

    await status("You deleted Robin's Profile.")
    expect(state.managerChanges).toEqual([['delete', 'Robin']])
  })

  it('shouldSayThatManagementEndedWhenThePersonNoLongerManagesTheProfile', async () => {
    const state = serveSettingsProfiles()
    const { user } = renderAppAt(detailsOf(ROBIN))
    await askToDelete(user)
    state.managed = [ALEX]
    failReadsOfTheRight()

    await user.type(field(), `${PASSWORD}{Enter}`)

    await status('You no longer manage Robin.')
    expect(await heading('Alex')).toBeVisible()
  })
})
