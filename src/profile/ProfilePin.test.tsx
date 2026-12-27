import { act, screen, waitFor, within } from '@testing-library/react'
import { graphql } from 'msw'
import { describe, expect, it, vi } from 'vitest'
import { deferred } from '../test/deferred'
import {
  answerDelivered,
  comeBackOnline,
  heldAnswer,
  networkFailure,
  refusedWith,
} from '../test/graphqlResponses'
import { renderAppAt } from '../test/render'
import { server } from '../test/server'
import { ALEX, ROBIN, SAM, serveSettingsProfiles, type TestProfile } from '../test/settingsProfiles'
import { textsIn } from '../test/textsIn'

type User = ReturnType<typeof renderAppAt>['user']

const WITH_PIN = { ...ROBIN, pin: true }
const detailsOf = ({ id }: TestProfile) => `/settings/profile/details?profile=${id}`
const row = () => screen.findByRole('region', { name: 'PIN' })
const field = () => screen.getByLabelText('New PIN, 4 to 8 digits')
const boxes = () =>
  screen.getAllByTestId('code-input-cell').map(({ textContent }) => textContent.trim())
const press = async (user: User, name: string) =>
  user.click(await screen.findByRole('button', { name }))
const status = (text: string) =>
  waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(text))

describe('setting the PIN of a Profile', () => {
  it('shouldTakeFourToEightDigitsInTheRow', async () => {
    const state = serveSettingsProfiles()
    const { user } = renderAppAt(detailsOf(ROBIN))

    expect(await row()).toHaveTextContent("The PIN goes with Robin's Profile into every Household.")
    await press(user, 'Set a PIN')
    expect(field()).toHaveFocus()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    await user.type(field(), '12a3{Enter}')
    expect(boxes()).toEqual(['•', '•', '•', ''])
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    await user.type(field(), '456789')
    expect(boxes()).toHaveLength(8)
    await press(user, 'Save')

    await status("You set a PIN for Robin's Profile.")
    expect(state.detailChanges).toEqual([['pin', 'Robin', '12345678']])
    expect(within(await row()).getByText('Set')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Change PIN' })).toHaveFocus()
  })

  it.each([
    [WITH_PIN, "You changed the PIN of Robin's Profile."],
    [{ ...SAM, pin: true }, "You changed the PIN of Sam's Profile."],
    [{ ...ALEX, pin: true }, 'You changed the PIN of your Profile.'],
  ])('shouldChangeThePinOfTheChosenProfile', async (profile, notice) => {
    const others = [ALEX, ROBIN, SAM].filter(({ id }) => id !== profile.id)
    const state = serveSettingsProfiles({ managed: [profile, ...others] })
    const { user } = renderAppAt(detailsOf(profile))

    await press(user, 'Change PIN')
    await user.type(field(), '2468{Enter}')

    await status(notice)
    expect(state.detailChanges).toEqual([['pin', profile.name, '2468']])
  })

  it('shouldShowTheDigitsOnlyWhileThePersonAsksForThem', async () => {
    serveSettingsProfiles()
    const { user } = renderAppAt(detailsOf(ROBIN))
    await press(user, 'Set a PIN')
    await user.type(field(), '1357')

    await press(user, 'Show PIN')
    expect(boxes()).toEqual(['1', '3', '5', '7'])
    await press(user, 'Hide PIN')

    expect(boxes()).toEqual(['•', '•', '•', '•'])
    await press(user, 'Cancel')
    await press(user, 'Set a PIN')
    expect(boxes()).toEqual(['', '', '', ''])
  })

  it('shouldKeepThePinOutOfTheAddressThePageAndWhatTheClientHolds', async () => {
    serveSettingsProfiles()
    const { apolloClient, router, user } = renderAppAt(detailsOf(ROBIN))
    const visited: string[] = []
    router.subscribe('onBeforeNavigate', ({ toLocation }) => visited.push(toLocation.href))
    const write = vi.spyOn(apolloClient.cache, 'write')

    await press(user, 'Set a PIN')
    await user.type(field(), '97531{Enter}')

    await status("You set a PIN for Robin's Profile.")
    expect(write).toHaveBeenCalled()
    expect(JSON.stringify([visited, write.mock.calls])).not.toContain('97531')
    // Apollo's own history of mutations is in here too, which it keeps in development.
    expect(textsIn(apolloClient)).toContain('Smith Family')
    expect(textsIn(apolloClient).filter((text) => text.includes('97531'))).toEqual([])
    expect(document.body).not.toHaveTextContent('97531')
  })

  // Otherwise the digits that follow would show in the name.
  it('shouldLeaveFocusInThePinThatThePersonIsTypingWhenTheNameIsRefused', async () => {
    serveSettingsProfiles()
    const { promise, resolve } = deferred()
    server.use(graphql.mutation('RenameProfile', () => promise, { once: true }))
    const { user } = renderAppAt(detailsOf(ROBIN))

    await press(user, 'Change name')
    const name = screen.getByRole('textbox', { name: 'Name' })
    await user.clear(name)
    await user.type(name, 'Alex{Enter}')
    await press(user, 'Set a PIN')
    await user.keyboard('13')
    act(resolve)
    await screen.findByRole('alert')
    await user.keyboard('57')

    expect(name).toHaveValue('Alex')
    expect(field()).toHaveValue('••••')
  })

  it('shouldSetThePinOfTheProfileThatItWasForWhenThePersonHasChosenAnother', async () => {
    const state = serveSettingsProfiles()
    const { promise, resolve } = deferred()
    server.use(graphql.mutation('SetProfilePin', () => promise, { once: true }))
    const { router, user } = renderAppAt(detailsOf(ROBIN))
    await press(user, 'Set a PIN')
    await user.type(field(), '1357{Enter}')

    act(
      () => void router.navigate({ to: '/settings/profile/details', search: { profile: SAM.id } }),
    )
    await screen.findByRole('heading', { level: 1, name: 'Sam' })
    expect(screen.queryByLabelText('New PIN, 4 to 8 digits')).not.toBeInTheDocument()
    act(resolve)

    await waitFor(() => expect(state.detailChanges).toEqual([['pin', 'Robin', '1357']]))
    expect(within(await row()).getByText('Not set')).toBeVisible()
  })

  it.each([
    ['Set a PIN', ROBIN, '1357{Enter}', "Couldn't confirm that the PIN was saved. Save it again."],
    ['Remove PIN', WITH_PIN, '', "Couldn't confirm that the PIN was removed. Try again."],
  ])('shouldAskToTryAgainWhenTheAnswerIsLost(%s)', async (action, profile, typed, reason) => {
    serveSettingsProfiles({ managed: [ALEX, profile] })
    server.use(
      graphql.mutation('SetProfilePin', networkFailure, { once: true }),
      graphql.mutation('RemoveProfilePin', networkFailure, { once: true }),
    )
    const { user } = renderAppAt(detailsOf(ROBIN))
    await press(user, action)

    if (typed) await user.type(field(), typed)
    else await press(user, 'Remove PIN')

    expect(await screen.findByRole('alert')).toHaveTextContent(reason)
    await press(user, typed ? 'Save' : 'Remove PIN')
    await status('PIN')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it.each([
    ['Set a PIN', ROBIN, '1357{Enter}'],
    ['Remove PIN', WITH_PIN, ''],
  ])('shouldSayTheServersWordsWhenItFailsWithThem(%s)', async (action, profile, typed) => {
    serveSettingsProfiles({ managed: [ALEX, profile] })
    const busy = () => refusedWith('Try again in a minute.')
    server.use(graphql.mutation('SetProfilePin', busy), graphql.mutation('RemoveProfilePin', busy))
    const { user } = renderAppAt(detailsOf(ROBIN))
    await press(user, action)

    if (typed) await user.type(field(), typed)
    else await press(user, 'Remove PIN')

    expect(await screen.findByRole('alert')).toHaveTextContent('Try again in a minute.')
  })

  it('shouldAskBeforeAnUnsavedPinIsLost', async () => {
    serveSettingsProfiles()
    const { router, user } = renderAppAt(detailsOf(ROBIN))
    await press(user, 'Set a PIN')
    await user.type(field(), '1')

    await user.click(screen.getByRole('link', { name: 'Languages' }))

    const question = await screen.findByRole('dialog', { name: 'Discard the new PIN?' })
    expect(question).toHaveTextContent("The new PIN for Robin's Profile hasn't been saved.")
    await press(user, 'Keep editing')
    await waitFor(() => expect(field()).toHaveFocus())
    await user.click(screen.getByRole('link', { name: 'Languages' }))
    await press(user, 'Discard')
    await waitFor(() => expect(router.state.location.pathname).toBe('/settings/profile/languages'))
  })

  it.each([
    ['is lost', networkFailure, 'may not have been'],
    ['is a refusal', () => refusedWith('Try again in a minute.'), "hasn't been"],
  ])(
    'shouldSayWhatIsKnownOfTheNewPinWhenThePersonLeavesAfterAnAnswerThat(%s)',
    async (_what, answer, saved) => {
      serveSettingsProfiles()
      server.use(graphql.mutation('SetProfilePin', answer, { once: true }))
      const { user } = renderAppAt(detailsOf(ROBIN))
      await press(user, 'Set a PIN')
      await user.type(field(), '1357{Enter}')
      await screen.findByRole('alert')

      await user.click(screen.getByRole('link', { name: 'Languages' }))

      const question = await screen.findByRole('dialog', { name: 'Discard the new PIN?' })
      expect(question).toHaveTextContent(`The new PIN for Robin's Profile ${saved} saved.`)
    },
  )

  it('shouldNotSayThatAPinWasNeverSavedWhenThePersonTypesAnotherAfterALostAnswer', async () => {
    serveSettingsProfiles()
    server.use(graphql.mutation('SetProfilePin', networkFailure, { once: true }))
    const { user } = renderAppAt(detailsOf(ROBIN))
    await press(user, 'Set a PIN')
    await user.type(field(), '1357{Enter}')
    await screen.findByRole('alert')
    await user.type(field(), '9')

    await user.click(screen.getByRole('link', { name: 'Languages' }))

    const question = await screen.findByRole('dialog', { name: 'Discard the new PIN?' })
    expect(question).toHaveTextContent("The new PIN for Robin's Profile may not have been saved.")
  })

  it('shouldBelongToAnAdminWhoSupervisesARestrictedProfileToo', async () => {
    const supervised = { ...ROBIN, restricted: true, authority: 'SUPERVISES' as const }
    const state = serveSettingsProfiles({
      managed: [ALEX],
      watching: ROBIN,
      selectable: [ALEX, supervised],
    })
    const { user } = renderAppAt(detailsOf(ROBIN))

    await press(user, 'Set a PIN')
    await user.type(field(), '1357{Enter}')
    await status("You set a PIN for Robin's Profile.")
    await press(user, 'Remove PIN')
    await press(user, 'Remove PIN')

    await status("You removed the PIN of Robin's Profile.")
    expect(state.detailChanges).toEqual([
      ['pin', 'Robin', '1357'],
      ['no pin', 'Robin'],
    ])
  })

  it('shouldDropTheTypedPinWhenTheAccountStopsManagingTheWatchedProfile', async () => {
    const state = serveSettingsProfiles({ watching: ROBIN })
    const { user } = renderAppAt(detailsOf(ROBIN))
    await press(user, 'Set a PIN')
    state.managed = [ALEX]

    await user.type(field(), '1357{Enter}')

    await status('You no longer manage Robin.')
    expect(screen.queryByLabelText('New PIN, 4 to 8 digits')).not.toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'PIN' })).not.toBeInTheDocument()
  })
})

describe('removing the PIN of a Profile', () => {
  it('shouldAskInTheRowAndSayWhatARemovalDoes', async () => {
    const state = serveSettingsProfiles({ managed: [ALEX, WITH_PIN] })
    const { user } = renderAppAt(detailsOf(ROBIN))

    await press(user, 'Remove PIN')

    const question = screen.getByRole('heading', { name: "Remove the PIN of Robin's Profile?" })
    expect(question).toHaveFocus()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(await row()).toHaveTextContent(
      "Anyone in a Household where Robin's Profile is available can then select it without a PIN.",
    )
    expect(await row()).toHaveTextContent(
      "The PIN stays set if a Household with a Kids Profile would lock Robin's Profile without it.",
    )
    expect(state.detailChanges).toEqual([])
    await press(user, 'Remove PIN')

    await status("You removed the PIN of Robin's Profile.")
    expect(state.detailChanges).toEqual([['no pin', 'Robin']])
    expect(within(await row()).getByText('Not set')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Set a PIN' })).toHaveFocus()
  })

  it('shouldKeepThePinWhenThePersonCancels', async () => {
    const state = serveSettingsProfiles({ managed: [ALEX, WITH_PIN] })
    const { user } = renderAppAt(detailsOf(ROBIN))

    await press(user, 'Remove PIN')
    await press(user, 'Cancel')

    expect(screen.getByRole('button', { name: 'Remove PIN' })).toHaveFocus()
    expect(within(await row()).getByText('Set')).toBeVisible()
    expect(state.detailChanges).toEqual([])
  })

  it('shouldSayWhyThePinIsStillSetWhenAHouseholdNeedsIt', async () => {
    const state = serveSettingsProfiles({ managed: [ALEX, WITH_PIN] })
    state.pinNeeded = 'Removing this PIN would lock the Profile in "Cabin".'
    const { user } = renderAppAt(detailsOf(ROBIN))

    await press(user, 'Remove PIN')
    await press(user, 'Remove PIN')

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The PIN is still set. Removing this PIN would lock the Profile in "Cabin".',
    )
    expect(screen.getByRole('button', { name: 'Remove PIN' })).toHaveFocus()
    await press(user, 'Cancel')
    expect(within(await row()).getByText('Set')).toBeVisible()
  })

  // A manager may read that Household, and a supervising admin of another one may not.
  it('shouldForgetWhichHouseholdNeedsThePinWhenTheAccountOnlySupervisesTheProfile', async () => {
    const restricted = { ...WITH_PIN, restricted: true }
    const state = serveSettingsProfiles({ managed: [ALEX, restricted], watching: ROBIN })
    state.pinNeeded = 'Removing this PIN would lock the Profile in "Cabin".'
    const { user } = renderAppAt(detailsOf(ROBIN))
    await press(user, 'Remove PIN')
    await press(user, 'Remove PIN')
    await screen.findByText(/"Cabin"/)
    state.managed = [ALEX]
    state.selectable = [ALEX, { ...restricted, authority: 'SUPERVISES' }]
    server.use(graphql.query('ManagedProfiles', networkFailure))

    comeBackOnline()

    await waitFor(() => expect(screen.queryByText(/"Cabin"/)).not.toBeInTheDocument())
    expect(screen.getByRole('button', { name: 'Change PIN' })).toBeVisible()
  })

  it('shouldFindOutThatThePinIsRemovedWhenOnlyTheAnswerIsLost', async () => {
    const state = serveSettingsProfiles({ managed: [ALEX, WITH_PIN] })
    server.use(
      graphql.mutation('RemoveProfilePin', () => {
        state.managed = [ALEX, ROBIN]
        return networkFailure()
      }),
    )
    const { user } = renderAppAt(detailsOf(ROBIN))
    await press(user, 'Remove PIN')

    await press(user, 'Remove PIN')

    expect(await screen.findByRole('button', { name: 'Set a PIN' })).toHaveFocus()
    expect(within(await row()).getByText('Not set')).toBeVisible()
  })

  it('shouldStopAskingWhenThePinIsRemovedElsewhere', async () => {
    const state = serveSettingsProfiles({ managed: [ALEX, WITH_PIN] })
    const { user } = renderAppAt(detailsOf(ROBIN))
    await press(user, 'Remove PIN')
    state.managed = [ALEX, ROBIN]

    comeBackOnline()

    expect(await screen.findByRole('button', { name: 'Set a PIN' })).toHaveFocus()
    expect(screen.queryByRole('button', { name: 'Remove PIN' })).not.toBeInTheDocument()
  })

  it('shouldStayRemovedWhenAnAnswerFromBeforeTheRemovalComesLate', async () => {
    serveSettingsProfiles({ managed: [ALEX, WITH_PIN] })
    const { user } = renderAppAt(detailsOf(ROBIN))
    await press(user, 'Remove PIN')
    const before = heldAnswer({
      profileAdministration: {
        __typename: 'ProfileAdministration',
        id: ROBIN.id,
        name: ROBIN.name,
        pinConfigured: true,
        restricted: false,
        readerAuthority: 'MANAGES',
      },
    })
    server.use(graphql.query('ProfileDetails', before.answer, { once: true }))
    comeBackOnline()
    await press(user, 'Remove PIN')
    await status("You removed the PIN of Robin's Profile.")
    const delivered = answerDelivered('ProfileDetails')

    before.release()
    await act(() => delivered)

    await waitFor(async () => expect(await row()).toHaveTextContent('Not set'))
    expect(screen.queryByRole('button', { name: 'Remove PIN' })).not.toBeInTheDocument()
  })

  it('shouldTakeFocusBackOnlyOnce', async () => {
    const state = serveSettingsProfiles({ managed: [ALEX, WITH_PIN] })
    const { user } = renderAppAt(detailsOf(ROBIN))
    await press(user, 'Remove PIN')
    await press(user, 'Cancel')
    await press(user, 'Change name')
    state.managed = [ALEX, ROBIN]
    comeBackOnline()
    await screen.findByRole('button', { name: 'Set a PIN' })
    state.managed = [ALEX, WITH_PIN]

    comeBackOnline()

    await screen.findByRole('button', { name: 'Remove PIN' })
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveFocus()
  })

  it('shouldTakeNoSecondChangeWhileTheAnswerIsOnItsWay', async () => {
    const state = serveSettingsProfiles({ managed: [ALEX, WITH_PIN] })
    const { promise, resolve } = deferred()
    server.use(
      graphql.mutation(
        'RemoveProfilePin',
        async () => {
          await promise
          return undefined
        },
        { once: true },
      ),
    )
    const { user } = renderAppAt(detailsOf(ROBIN))

    await press(user, 'Remove PIN')
    await press(user, 'Remove PIN')

    expect(screen.getByRole('button', { name: 'Remove PIN' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    act(resolve)
    await status("You removed the PIN of Robin's Profile.")
    expect(state.detailChanges).toHaveLength(1)
  })
})

describe('an answer that comes once the right to change the PIN has ended', () => {
  it.each([
    [
      'a new PIN',
      'SetProfilePin',
      ROBIN,
      async (user: User) => {
        await press(user, 'Set a PIN')
        await user.type(field(), '2468{Enter}')
      },
    ],
    [
      'a removal',
      'RemoveProfilePin',
      WITH_PIN,
      async (user: User) => {
        await press(user, 'Remove PIN')
        await press(user, 'Remove PIN')
      },
    ],
  ])('shouldNotReplaceTheNoticeThatSaysSo(%s)', async (_, operation, robin, change) => {
    const state = serveSettingsProfiles({ managed: [ALEX, robin], watching: ROBIN })
    const { promise, resolve } = deferred()
    server.use(
      graphql.mutation(
        operation,
        async () => {
          await promise
          return undefined
        },
        { once: true },
      ),
    )
    const { user } = renderAppAt(detailsOf(ROBIN))
    await change(user)
    const { managed } = state
    state.managed = [ALEX]
    comeBackOnline()
    await status('You no longer manage Robin.')
    // The server had made the change before that.
    state.managed = managed
    const delivered = answerDelivered(operation)

    resolve()
    await act(() => delivered)

    expect(screen.getByRole('status')).toHaveTextContent('You no longer manage')
  })
})

describe('a Profile that is locked for want of a PIN', () => {
  it('shouldSayInWhichHouseholdAndWhyUntilThePinIsSet', async () => {
    const locked = { ...ROBIN, locked: true }
    serveSettingsProfiles({ managed: [ALEX, locked], selectable: [ALEX, locked] })
    const { user } = renderAppAt(detailsOf(ROBIN))

    expect(await row()).toHaveTextContent(
      "Smith Family has a Kids Profile, so Robin's Profile is locked there until it has a PIN.",
    )
    await press(user, 'Set a PIN')
    await user.type(field(), '1357{Enter}')

    await status("You set a PIN for Robin's Profile.")
    expect(await row()).not.toHaveTextContent('locked')
  })

  it('shouldSayWhyAlsoToSomeoneWhoMayOnlyReadTheSettings', async () => {
    const locked = { ...ROBIN, locked: true, authority: null }
    serveSettingsProfiles({ managed: [ALEX], watching: locked, selectable: [ALEX, locked] })
    renderAppAt(detailsOf(ROBIN))

    expect(await row()).toHaveTextContent(
      "Smith Family has a Kids Profile, so Robin's Profile is locked there until it has a PIN.",
    )
    expect(within(await row()).queryByRole('button')).not.toBeInTheDocument()
  })

  it('shouldNotSayThatItIsLockedWhenAnotherManagerHasSetThePin', async () => {
    serveSettingsProfiles({
      managed: [ALEX, WITH_PIN],
      // The session's own answer is from before that.
      selectable: [ALEX, { ...ROBIN, locked: true }],
    })
    renderAppAt(detailsOf(ROBIN))

    expect(within(await row()).getByText('Set')).toBeVisible()
    expect(await row()).not.toHaveTextContent('locked')
  })
})
