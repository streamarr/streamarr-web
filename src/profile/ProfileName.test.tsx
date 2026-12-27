import { act, screen, waitFor, within } from '@testing-library/react'
import { graphql, HttpResponse } from 'msw'
import { describe, expect, it } from 'vitest'
import { deferred } from '../test/deferred'
import {
  answerDelivered,
  answersInTurn,
  answerWith,
  comeBackOnline,
  heldAnswer,
  networkFailure,
  refusedWith,
  serverFailure,
  sessionEnded,
} from '../test/graphqlResponses'
import { renderAppAt } from '../test/render'
import { managedProfilesFixture, server } from '../test/server'
import { ALEX, ROBIN, SAM, serveSettingsProfiles, type TestProfile } from '../test/settingsProfiles'

type User = ReturnType<typeof renderAppAt>['user']

const TOO_LONG = 'This name is too long. It can have at most 100 characters.'

const detailsOf = ({ id }: TestProfile) => `/settings/profile/details?profile=${id}`
const heading = (name: string) => screen.findByRole('heading', { level: 1, name })
const field = () => screen.getByRole('textbox', { name: 'Name' })
const save = () =>
  within(screen.getByRole('region', { name: 'Name' })).getByRole('button', { name: 'Save' })
const status = (text: string) =>
  waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(text))

async function type(user: User, name: string) {
  await user.click(await screen.findByRole('button', { name: 'Change name' }))
  await user.clear(field())
  await user.type(field(), name)
}

/** Has the Languages page, which reads the same Profile, read no newer answer. */
function keepWhatTheProfileAnswered() {
  server.use(graphql.query('LanguageSettings', networkFailure))
}

/** Has the server take the next rename and never answer it before `release`. */
function holdRename() {
  const { promise, resolve } = deferred()
  server.use(
    graphql.mutation(
      'RenameProfile',
      async () => {
        await promise
        return undefined
      },
      { once: true },
    ),
  )
  return resolve
}

describe('renaming a Profile', () => {
  it('shouldOpenTheEditorInTheRowWithTheNameInIt', async () => {
    serveSettingsProfiles()
    const { user } = renderAppAt(detailsOf(ROBIN))

    await user.click(await screen.findByRole('button', { name: 'Change name' }))

    expect(field()).toHaveValue('Robin')
    expect(field()).toHaveFocus()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(save()).toBeDisabled()
  })

  it.each([
    [ROBIN, "You renamed Robin's Profile to Robbie."],
    [SAM, "You renamed Sam's Profile to Robbie."],
    [ALEX, 'You renamed your Profile to Robbie.'],
  ])('shouldRenameTheChosenProfileEverywhereAndSaySo', async (profile, notice) => {
    const state = serveSettingsProfiles()
    const { user } = renderAppAt(detailsOf(profile))

    await type(user, '  Robbie {Enter}')

    await status(notice)
    expect(await heading('Robbie')).toBeVisible()
    expect(state.detailChanges).toEqual([['name', profile.name, 'Robbie']])
    expect(screen.queryByRole('textbox', { name: 'Name' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Change name' })).toHaveFocus()
    expect(screen.getByRole('button', { name: /^Robbie.*, choose another Profile$/ })).toBeVisible()
  })

  it('shouldNameTheWatchedProfileAnewInTheTopBar', async () => {
    serveSettingsProfiles({ watching: ROBIN })
    const { user } = renderAppAt(detailsOf(ROBIN))
    expect(await screen.findByRole('button', { name: /^Profile menu.*Robin/ })).toBeVisible()

    await type(user, 'Robbie{Enter}')

    expect(await screen.findByRole('button', { name: /^Profile menu.*Robbie/ })).toBeVisible()
  })

  it('shouldSaveNothingWhenTheNameIsBlankOrTheSame', async () => {
    const state = serveSettingsProfiles()
    const { user } = renderAppAt(detailsOf(ROBIN))

    await type(user, '   {Enter}')
    expect(save()).toBeDisabled()
    await user.clear(field())
    await user.type(field(), ' Robin {Enter}')

    expect(save()).toBeDisabled()
    expect(state.detailChanges).toEqual([])
  })

  it('shouldKeepAPastedNameWholeAndSayThatItIsTooLongWhenItHasMoreThan100Characters', async () => {
    const state = serveSettingsProfiles()
    const { user } = renderAppAt(detailsOf(ROBIN))
    await user.click(await screen.findByRole('button', { name: 'Change name' }))
    await user.clear(field())

    await user.paste('N'.repeat(101))

    expect(field()).toHaveValue('N'.repeat(101))
    expect(field()).toHaveAccessibleDescription(TOO_LONG)
    expect(screen.getByRole('alert')).toHaveTextContent(TOO_LONG)
    expect(save()).toBeDisabled()
    await user.keyboard('{Enter}')
    expect(state.detailChanges).toEqual([])

    await user.keyboard('{Backspace}')

    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(save()).toBeEnabled()
    await user.keyboard('{Enter}')
    expect(await heading('N'.repeat(100))).toBeVisible()
    expect(state.detailChanges).toEqual([['name', 'Robin', 'N'.repeat(100)]])
  })

  it('shouldSaveANameOf100CharactersWithoutTheSpacesAroundIt', async () => {
    const longest = '\u{1F98A}'.repeat(100)
    const state = serveSettingsProfiles()
    const { user } = renderAppAt(detailsOf(ROBIN))
    await user.click(await screen.findByRole('button', { name: 'Change name' }))
    await user.clear(field())

    await user.paste(`  ${longest} `)
    await user.keyboard('{Enter}')

    expect(await heading(longest)).toBeVisible()
    expect(state.detailChanges).toEqual([['name', 'Robin', longest]])
  })

  it.each([
    ['without spaces around it', 'N'.repeat(101)],
    // The setup once stored a name with the spaces around it.
    ['with spaces around it', ` ${'N'.repeat(101)} `],
  ])('shouldNotComplainOfALongNameThatTheProfileAlreadyHas(%s)', async (_case, given) => {
    serveSettingsProfiles({ managed: [ALEX, { ...ROBIN, name: given }] })
    const { user } = renderAppAt(detailsOf(ROBIN))

    await user.click(await screen.findByRole('button', { name: 'Change name' }))

    expect(field()).toHaveValue(given)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(save()).toBeDisabled()
    await user.type(field(), 'N')
    expect(field()).toHaveAccessibleDescription(TOO_LONG)
  })

  it('shouldKeepTheNameWhenThePersonCancels', async () => {
    const state = serveSettingsProfiles()
    const { user } = renderAppAt(detailsOf(ROBIN))

    await type(user, 'Robbie')
    await user.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(screen.getByRole('region', { name: 'Name' })).toHaveTextContent('Robin')
    expect(screen.getByRole('button', { name: 'Change name' })).toHaveFocus()
    expect(state.detailChanges).toEqual([])
    await user.click(screen.getByRole('button', { name: 'Change name' }))
    expect(field()).toHaveValue('Robin')
  })

  it.each([
    [
      ROBIN,
      'alex',
      `Another Profile in a Household where Robin's Profile is available already has the name "alex".`,
    ],
    [
      ALEX,
      'Robin',
      'Another Profile in a Household where your Profile is available already has the name "Robin".',
    ],
  ])('shouldSayBesideTheFieldThatTheNameIsTaken', async (profile, name, reason) => {
    serveSettingsProfiles()
    const { user } = renderAppAt(detailsOf(profile))

    await type(user, `${name}{Enter}`)

    expect(await screen.findByRole('alert')).toHaveTextContent(reason)
    expect(field()).toHaveAccessibleDescription(reason)
    expect(field()).toHaveValue(name)
    expect(field()).toHaveFocus()
    // A correction doesn't sit under the refusal that it answers.
    await user.type(field(), 'y')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shouldShowTheServersOwnSentenceWhenItRefusesTheName', async () => {
    serveSettingsProfiles()
    const refusal = 'Enter a profile name of at most 100 characters.'
    server.use(
      graphql.mutation('RenameProfile', () =>
        HttpResponse.json({
          data: {
            renameProfile: {
              __typename: 'RenameProfilePayload',
              profile: null,
              userErrors: [{ __typename: 'ProfileNameRequiredError', message: refusal }],
            },
          },
        }),
      ),
    )
    const { user } = renderAppAt(detailsOf(ROBIN))

    await type(user, 'Robbie{Enter}')

    expect(await screen.findByRole('alert')).toHaveTextContent(refusal)
    expect(field()).toHaveAccessibleDescription(refusal)
  })

  it('shouldAskToSaveAgainWhenTheAnswerIsLost', async () => {
    const state = serveSettingsProfiles()
    server.use(graphql.mutation('RenameProfile', networkFailure, { once: true }))
    const { user } = renderAppAt(detailsOf(ROBIN))

    await type(user, 'Robbie{Enter}')

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't confirm that the name was saved. Save it again.",
    )
    expect(field()).toHaveFocus()
    await user.click(save())
    await status("You renamed Robin's Profile to Robbie.")
    expect(state.detailChanges).toEqual([['name', 'Robin', 'Robbie']])
  })

  it.each([
    [ROBIN, "Robin's Profile is called Robbie now."],
    [ALEX, 'Your Profile is called Robbie now.'],
  ])('shouldFindOutThatTheNameWasSavedWhenOnlyTheAnswerIsLost', async (profile, notice) => {
    const state = serveSettingsProfiles({ managed: [ALEX, ROBIN] })
    server.use(
      graphql.mutation('RenameProfile', () => {
        state.managed = state.managed.map((each) =>
          each.id === profile.id ? { ...each, name: 'Robbie' } : each,
        )
        return networkFailure()
      }),
    )
    const { user } = renderAppAt(detailsOf(profile))

    await type(user, 'Robbie{Enter}')

    await status(notice)
    expect(await heading('Robbie')).toBeVisible()
    expect(screen.queryByRole('textbox', { name: 'Name' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Change name' })).toHaveFocus()
  })

  it('shouldForgetTheLostAnswerOnceThePersonSavesAgain', async () => {
    const state = serveSettingsProfiles()
    server.use(graphql.mutation('RenameProfile', networkFailure, { once: true }))
    const { user } = renderAppAt(detailsOf(ROBIN))
    await type(user, 'Robbie{Enter}')
    await screen.findByRole('alert')
    const answer = deferred()
    server.use(
      graphql.mutation('RenameProfile', async () => {
        state.managed = [ALEX, { ...ROBIN, name: 'Robbie' }]
        await answer.promise
        return undefined
      }),
    )

    await user.click(save())
    comeBackOnline()
    expect(await heading('Robbie')).toBeVisible()
    expect(field()).toHaveAttribute('readonly')
    answer.resolve()

    await status("You renamed Robin's Profile to Robbie.")
  })

  it('shouldReadNothingMoreOnceTheSessionHasEnded', async () => {
    serveSettingsProfiles()
    const { router, user } = renderAppAt(detailsOf(ROBIN))
    await type(user, 'Robbie')
    const reads = answersInTurn(sessionEnded)
    server.use(
      graphql.mutation('RenameProfile', sessionEnded),
      graphql.query('ProfileDetails', reads.resolver),
    )

    await user.type(field(), '{Enter}')

    await screen.findByRole('button', { name: 'Sign in' })
    expect(router.state.location.search).toEqual({ redirect: detailsOf(ROBIN) })
    expect(reads.calls).toBe(0)
  })

  it('shouldSendOneChangeAndTakeNoOtherWhileTheAnswerIsOnItsWay', async () => {
    const state = serveSettingsProfiles()
    const release = holdRename()
    const { user } = renderAppAt(detailsOf(ROBIN))

    await type(user, 'Robbie{Enter}{Enter}')

    expect(field()).toHaveAttribute('readonly')
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    act(release)
    await status("You renamed Robin's Profile to Robbie.")
    expect(state.detailChanges).toHaveLength(1)
  })

  it('shouldFollowARenameMadeElsewhereUntilThePersonTypes', async () => {
    const state = serveSettingsProfiles()
    const { user } = renderAppAt(detailsOf(ROBIN))
    await user.click(await screen.findByRole('button', { name: 'Change name' }))
    state.managed = [ALEX, { ...ROBIN, name: 'Robbie' }, SAM]

    comeBackOnline()

    await waitFor(() => expect(field()).toHaveValue('Robbie'))
    expect(save()).toBeDisabled()
    await user.click(screen.getByRole('link', { name: 'Languages' }))
    expect(await heading("Robbie's languages")).toBeVisible()
  })

  it('shouldKeepTheNewNameWhenAnOlderListOfManagedProfilesArrivesAfterIt', async () => {
    const state = serveSettingsProfiles()
    const { user } = renderAppAt(detailsOf(ROBIN))
    await type(user, 'Robbie')
    const older = heldAnswer(managedProfilesFixture(state.managed))
    server.use(graphql.query('ManagedProfiles', older.answer, { once: true }))
    comeBackOnline()
    const readBefore = state.pagesAsked.length

    await user.type(field(), '{Enter}')
    await status("You renamed Robin's Profile to Robbie.")
    // The read after the change doesn't wait for the older one, nor take its answer.
    await waitFor(() => expect(state.pagesAsked).toHaveLength(readBefore + 1))
    const delivered = answerDelivered('ManagedProfiles')
    older.release()
    await act(() => delivered)

    expect(await heading('Robbie')).toBeVisible()
  })

  it('shouldSayNothingOfTheListWhenItCannotBeReadAfterTheRename', async () => {
    serveSettingsProfiles()
    const { user } = renderAppAt(detailsOf(ROBIN))
    await type(user, 'Robbie')
    const delivered = answerDelivered('ManagedProfiles')
    server.use(graphql.query('ManagedProfiles', serverFailure))

    await user.type(field(), '{Enter}')
    await status("You renamed Robin's Profile to Robbie.")
    await act(() => delivered)

    expect(screen.queryByText("Couldn't load the Profiles you manage.")).not.toBeInTheDocument()
  })

  it('shouldLeaveFocusWhereThePersonPutItWhileTheAnswerWasOnItsWay', async () => {
    serveSettingsProfiles()
    const release = holdRename()
    const { user } = renderAppAt(detailsOf(ROBIN))

    await type(user, 'Robbie{Enter}')
    act(() => screen.getByRole('link', { name: 'Languages' }).focus())
    act(release)

    await status("You renamed Robin's Profile to Robbie.")
    expect(screen.getByRole('link', { name: 'Languages' })).toHaveFocus()
  })

  it('shouldRenameTheProfileThatItWasForWhenThePersonHasChosenAnother', async () => {
    const state = serveSettingsProfiles()
    const release = holdRename()
    const { router, user } = renderAppAt(detailsOf(ROBIN))

    await type(user, 'Robbie{Enter}')
    act(
      () => void router.navigate({ to: '/settings/profile/details', search: { profile: SAM.id } }),
    )
    expect(await heading('Sam')).toBeVisible()
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    act(release)

    await waitFor(() => expect(state.detailChanges).toEqual([['name', 'Robin', 'Robbie']]))
    await user.click(screen.getByRole('button', { name: /^Sam.*, choose another Profile$/ }))
    expect(await screen.findByRole('button', { name: 'Robbie' })).toBeVisible()
    expect(screen.getByRole('region', { name: 'Name' })).toHaveTextContent('Sam')
    expect(screen.getByRole('status')).toBeEmptyDOMElement()
  })

  it('shouldAskBeforeAnUnsavedNameIsLost', async () => {
    serveSettingsProfiles()
    const { router, user } = renderAppAt(detailsOf(ROBIN))

    await type(user, 'Robbie')
    await user.click(screen.getByRole('link', { name: 'Languages' }))

    const question = await screen.findByRole('dialog', { name: 'Discard the new name?' })
    expect(question).toHaveTextContent("The new name for Robin's Profile hasn't been saved.")
    await user.click(within(question).getByRole('button', { name: 'Keep editing' }))
    await waitFor(() => expect(field()).toHaveFocus())
    expect(field()).toHaveValue('Robbie')
    await user.click(screen.getByRole('link', { name: 'Languages' }))
    await user.click(await screen.findByRole('button', { name: 'Discard' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/settings/profile/languages'))
  })

  it.each([
    ['is lost', networkFailure, 'may not have been'],
    ['is a refusal', () => refusedWith('Try again in a minute.'), "hasn't been"],
  ])(
    'shouldSayWhatIsKnownOfTheNewNameWhenThePersonLeavesAfterAnAnswerThat(%s)',
    async (_what, answer, saved) => {
      serveSettingsProfiles()
      server.use(graphql.mutation('RenameProfile', answer, { once: true }))
      const { user } = renderAppAt(detailsOf(ROBIN))
      await type(user, 'Robbie{Enter}')
      await screen.findByRole('alert')

      await user.click(screen.getByRole('link', { name: 'Languages' }))

      const question = await screen.findByRole('dialog', { name: 'Discard the new name?' })
      expect(question).toHaveTextContent(`The new name for Robin's Profile ${saved} saved.`)
    },
  )
})

describe('the right to rename a Profile', () => {
  it('shouldBelongToAnAdminWhoSupervisesARestrictedProfile', async () => {
    const supervised = { ...ROBIN, restricted: true, authority: 'SUPERVISES' as const }
    const state = serveSettingsProfiles({
      managed: [ALEX],
      watching: ROBIN,
      selectable: [ALEX, supervised],
    })
    const { user } = renderAppAt(detailsOf(ROBIN))

    await type(user, 'Robbie{Enter}')

    await status("You renamed Robin's Profile to Robbie.")
    expect(state.detailChanges).toEqual([['name', 'Robin', 'Robbie']])
    expect(screen.queryByText(/managers change these settings/)).not.toBeInTheDocument()
  })

  it('shouldGiveWayToWhoChangesTheSettingsWhenTheAccountStopsManagingTheWatchedProfile', async () => {
    const state = serveSettingsProfiles({ watching: ROBIN })
    const { user } = renderAppAt(detailsOf(ROBIN))
    await user.click(await screen.findByRole('button', { name: 'Change name' }))
    state.managed = [ALEX]

    await user.type(field(), 'y{Enter}')

    await status('You no longer manage Robin.')
    expect(await screen.findByText("Robin's managers change these settings.")).toBeVisible()
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    expect(await heading('Robin')).toHaveFocus()
  })

  it('shouldNameTheProfileAsItIsCalledNowWhenManagementEndsAfterARename', async () => {
    const state = serveSettingsProfiles()
    const { user } = renderAppAt(detailsOf(SAM))
    await type(user, 'Sammy{Enter}')
    await status("You renamed Sam's Profile to Sammy.")
    state.managed = [ALEX, ROBIN]

    comeBackOnline()

    await status('You no longer manage Sammy.')
  })

  it.each([
    ['manages', { managed: [ALEX, { ...ROBIN, pin: true }] }, 'You no longer manage Robin.'],
    [
      'supervises',
      {
        managed: [ALEX],
        selectable: [
          ALEX,
          { ...ROBIN, pin: true, restricted: true, authority: 'SUPERVISES' as const },
        ],
      },
      'You no longer supervise Robin.',
    ],
    [
      'supervised it while it was restricted',
      {
        managed: [ALEX],
        selectable: [
          ALEX,
          { ...ROBIN, pin: true, restricted: true, authority: 'SUPERVISES' as const },
        ],
        after: { ...ROBIN, authority: null },
      },
      'Robin is no longer restricted.',
    ],
  ])('shouldEndByTheRefusalAloneWhenNothingCanBeReadAfterIt(%s)', async (_, served, notice) => {
    const after: TestProfile = 'after' in served ? served.after : ROBIN
    const state = serveSettingsProfiles({ watching: ROBIN, ...served })
    const { user } = renderAppAt(detailsOf(ROBIN))
    await user.click(await screen.findByRole('button', { name: 'Change name' }))
    state.managed = [ALEX]
    state.selectable = [ALEX, after]
    server.use(
      graphql.query('ProfileDetails', networkFailure),
      graphql.query('ManagedProfiles', networkFailure),
    )

    await user.type(field(), 'y{Enter}')

    await status(notice)
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Change/ })).not.toBeInTheDocument()
    // An admin still reads whether a Profile that is no longer restricted has a PIN.
    expect(screen.queryAllByRole('region', { name: 'PIN' })).toHaveLength(
      after.authority === null ? 1 : 0,
    )
    expect(screen.queryByRole('link', { name: 'Sharing' })).not.toBeInTheDocument()
    expect(await heading('Robin')).toHaveFocus()
  })

  it.each([
    [ROBIN, 'You no longer manage Robin.'],
    [ALEX, 'You no longer manage your Profile.'],
  ])('shouldEndWhenTheListOfManagedProfilesNeverLoaded', async (watching, notice) => {
    const state = serveSettingsProfiles({ watching })
    server.use(graphql.query('ManagedProfiles', networkFailure))
    const { user } = renderAppAt(detailsOf(watching))
    await user.click(await screen.findByRole('button', { name: 'Change name' }))
    expect(screen.getByRole('link', { name: 'Sharing' })).toBeVisible()
    state.managed = []

    await user.type(field(), 'y{Enter}')

    await status(notice)
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Sharing' })).not.toBeInTheDocument()
  })

  it('shouldSayThatManagementEndedWhenTheListLoadsAtLastWithoutTheProfile', async () => {
    const state = serveSettingsProfiles({ watching: ROBIN })
    server.use(graphql.query('ManagedProfiles', networkFailure, { once: true }))
    const { user } = renderAppAt(detailsOf(ROBIN))
    await user.click(await screen.findByRole('button', { name: 'Change name' }))
    state.managed = [ALEX]
    const { promise, resolve } = deferred()
    server.use(graphql.query('ProfileDetails', () => promise))

    await user.click(screen.getByRole('button', { name: 'Retry' }))

    await status('You no longer manage Robin.')
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    resolve()
  })

  it('shouldNotSayAgainThatManagementEndedOnceAnotherPageHasSaidIt', async () => {
    const state = serveSettingsProfiles({ watching: ROBIN })
    const { user } = renderAppAt(detailsOf(ROBIN))
    await screen.findByRole('button', { name: 'Change name' })
    await user.click(screen.getByRole('link', { name: 'Languages' }))
    await heading("Robin's languages")
    state.managed = [ALEX]
    keepWhatTheProfileAnswered()
    comeBackOnline()
    await status('You no longer manage Robin.')
    const delivered = answerDelivered('ProfileDetails')

    await user.click(screen.getByRole('link', { name: 'Profile' }))
    await act(() => delivered)

    expect(await screen.findByText("Robin's managers change these settings.")).toBeVisible()
    expect(screen.queryByText('You no longer manage Robin.')).not.toBeInTheDocument()
  })

  it('shouldBelieveTheProfilesOwnAnswerWhenOnlyAnOldListSaysThatTheAccountManagesIt', async () => {
    const state = serveSettingsProfiles()
    const { router } = renderAppAt(detailsOf(ALEX))
    await screen.findByRole('button', { name: 'Change name' })
    state.managed = [ALEX, ROBIN]
    server.use(graphql.query('ManagedProfiles', networkFailure))

    await act(() => router.navigate({ to: '.', search: { profile: SAM.id } }))

    await status('You no longer manage Sam.')
    expect(await heading('Alex')).toBeVisible()
    expect(screen.queryByText('Belongs to Cabin')).not.toBeInTheDocument()
  })

  it('shouldBelieveTheProfilesOwnAnswerToARetryToo', async () => {
    const state = serveSettingsProfiles()
    const { router, user } = renderAppAt(detailsOf(ALEX))
    await screen.findByRole('button', { name: 'Change name' })
    state.managed = [ALEX, ROBIN]
    const nobodys = answerWith({ profileAdministration: null })
    const answers = answersInTurn(nobodys, networkFailure, nobodys, networkFailure)
    server.use(
      graphql.query('ManagedProfiles', networkFailure),
      graphql.query('ProfileDetails', ({ variables }) =>
        variables.profileId === SAM.id ? answers.resolver() : undefined,
      ),
    )
    await act(() => router.navigate({ to: '.', search: { profile: SAM.id } }))
    await screen.findByText("Couldn't load Sam's Profile.")

    await user.click(screen.getByRole('button', { name: 'Retry' }))

    await status('You no longer manage Sam.')
    expect(await heading('Alex')).toBeVisible()
  })

  it('shouldKeepWhatARetryBroughtWhileOnlyAnOldListSaysOtherwise', async () => {
    serveSettingsProfiles({ watching: ROBIN })
    const { router, user } = renderAppAt(detailsOf(ALEX))
    await screen.findByRole('button', { name: 'Change name' })
    const nobodys = answerWith({ profileAdministration: null })
    const answers = answersInTurn(nobodys, networkFailure, nobodys, networkFailure)
    const list = deferred()
    const lists = answersInTurn(networkFailure, async () => {
      await list.promise
      return networkFailure()
    })
    server.use(
      graphql.query('ManagedProfiles', lists.resolver),
      graphql.query('ProfileDetails', answers.resolver),
    )
    await act(() => router.navigate({ to: '.', search: { profile: ROBIN.id } }))
    await screen.findByText("Couldn't load Robin's Profile.")

    await user.click(screen.getByRole('button', { name: 'Retry' }))
    await status('You no longer manage Robin.')
    await waitFor(() => expect(lists.calls).toBe(2))
    list.resolve()
    await user.click(screen.getByRole('link', { name: 'Languages' }))
    await heading("Robin's languages")

    expect(answers.calls).toBe(3)
  })

  it('shouldAskForTheProfileNoMoreOnceTheListAgreesWithIt', async () => {
    const state = serveSettingsProfiles({ watching: ROBIN })
    const { router, user } = renderAppAt(detailsOf(ALEX))
    await screen.findByRole('button', { name: 'Change name' })
    state.managed = [ALEX]
    const answers = answersInTurn(answerWith({ profileAdministration: null }), networkFailure)
    server.use(graphql.query('ProfileDetails', answers.resolver))

    await act(() => router.navigate({ to: '.', search: { profile: ROBIN.id } }))
    await status('You no longer manage Robin.')
    await user.click(screen.getByRole('link', { name: 'Languages' }))
    await heading("Robin's languages")

    expect(answers.calls).toBe(1)
  })

  it('shouldNotTakeAnAnswerFromBeforeTheAccountManagedTheProfileForAnEnd', async () => {
    const state = serveSettingsProfiles({ managed: [ALEX], watching: ROBIN })
    const { router, user } = renderAppAt(detailsOf(ROBIN))
    await screen.findByText("Robin's managers change these settings.")
    await user.click(screen.getByRole('link', { name: 'Languages' }))
    await heading("Robin's languages")
    state.managed = [ALEX, ROBIN]
    keepWhatTheProfileAnswered()
    comeBackOnline()
    await screen.findByRole('link', { name: 'Sharing' })
    server.use(
      graphql.query('ProfileDetails', networkFailure),
      graphql.query('ManagedProfiles', networkFailure),
    )

    await act(() =>
      router.navigate({ to: '/settings/profile/details', search: { profile: ROBIN.id } }),
    )

    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load Robin's Profile.")
    expect(screen.getByRole('link', { name: 'Sharing' })).toBeVisible()
    expect(screen.queryByText('You no longer manage Robin.')).not.toBeInTheDocument()
  })

  it('shouldNotGoByTheNameInAnAnswerThatCouldNotBeReadAgain', async () => {
    const supervised = { ...ROBIN, restricted: true, authority: 'SUPERVISES' as const }
    const state = serveSettingsProfiles({
      managed: [ALEX],
      watching: ROBIN,
      selectable: [ALEX, supervised],
    })
    renderAppAt(detailsOf(ROBIN))
    await screen.findByRole('button', { name: 'Change name' })
    state.selectable = [ALEX, { ...supervised, name: 'Robbie' }]
    server.use(graphql.query('ProfileDetails', () => refusedWith('Access denied.')))

    comeBackOnline()

    expect(await screen.findByText('Access denied.')).toBeVisible()
    expect(await heading('Robbie')).toBeVisible()
  })

  it('shouldNotTakeAnAnswerThatWasOnItsWayWhenManagementBeganForAnEnd', async () => {
    const state = serveSettingsProfiles({ managed: [ALEX], watching: ROBIN })
    const { user } = renderAppAt(detailsOf(ROBIN))
    await screen.findByText("Robin's managers change these settings.")
    await user.click(screen.getByRole('link', { name: 'Languages' }))
    await heading("Robin's languages")
    const { answer, release } = heldAnswer({ profileAdministration: null })
    server.use(graphql.query('ProfileDetails', answer, { once: true }))
    await user.click(screen.getByRole('link', { name: 'Profile' }))
    await screen.findByText("Robin's managers change these settings.")
    state.managed = [ALEX, ROBIN]

    comeBackOnline()
    await screen.findByRole('link', { name: 'Sharing' })
    release()

    expect(await screen.findByRole('button', { name: 'Change name' })).toBeVisible()
    expect(screen.getByRole('link', { name: 'Sharing' })).toBeVisible()
    expect(screen.queryByText('You no longer manage Robin.')).not.toBeInTheDocument()
  })

  it('shouldAskAgainWhenTheFirstAnswerIsFromBeforeManagementBegan', async () => {
    serveSettingsProfiles({ watching: ROBIN })
    const { answer, release } = heldAnswer({ profileAdministration: null })
    server.use(graphql.query('ProfileDetails', answer, { once: true }))
    renderAppAt(detailsOf(ROBIN))
    // Only the list of managed Profiles brings another Profile to choose.
    await screen.findByRole('button', { name: /choose another Profile/ })

    release()

    expect(await screen.findByRole('button', { name: 'Change name' })).toBeVisible()
    expect(screen.queryByText('You no longer manage Robin.')).not.toBeInTheDocument()
  })

  it('shouldHaveSharingAgainWhenTheAccountBeginsToManageBeforeTheListLoads', async () => {
    const state = serveSettingsProfiles({ managed: [ALEX], watching: ROBIN })
    server.use(graphql.query('ManagedProfiles', networkFailure, { once: true }))
    const { user } = renderAppAt(detailsOf(ROBIN))
    await screen.findByText("Robin's managers change these settings.")
    expect(screen.queryByRole('link', { name: 'Sharing' })).not.toBeInTheDocument()
    state.managed = [ALEX, ROBIN]

    await user.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByRole('button', { name: 'Change name' })).toBeVisible()
    expect(screen.getByRole('link', { name: 'Sharing' })).toBeVisible()
  })

  it('shouldSayNothingOfAnEndWhenTheAccountBeginsToManageWhatItSupervised', async () => {
    const supervised = { ...ROBIN, restricted: true, authority: 'SUPERVISES' as const }
    const state = serveSettingsProfiles({
      managed: [ALEX],
      watching: ROBIN,
      selectable: [ALEX, supervised],
    })
    renderAppAt(detailsOf(ROBIN))
    await screen.findByRole('button', { name: 'Change name' })
    state.managed = [ALEX, supervised]
    const list = heldAnswer(managedProfilesFixture([ALEX, supervised]))
    server.use(graphql.query('ManagedProfiles', list.answer))

    comeBackOnline()
    // The list still says otherwise, so the forms wait for it.
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Change name' })).not.toBeInTheDocument(),
    )
    list.release()

    expect(await screen.findByRole('link', { name: 'Sharing' })).toBeVisible()
    expect(await screen.findByRole('button', { name: 'Change name' })).toBeVisible()
    expect(screen.queryByText('You no longer supervise Robin.')).not.toBeInTheDocument()
  })

  // Only its managers may know which Household a visiting Profile belongs to.
  it('shouldHideWhereTheProfileBelongsWhenItsAnswerSaysThatManagementEnded', async () => {
    const visiting = { ...SAM, restricted: true }
    const state = serveSettingsProfiles({
      managed: [ALEX, visiting],
      watching: SAM,
      selectable: [ALEX, visiting],
    })
    renderAppAt(detailsOf(SAM))
    await screen.findByRole('button', { name: 'Change name' })
    expect(screen.getAllByText('Belongs to Cabin')).not.toEqual([])
    state.managed = [ALEX]
    state.selectable = [ALEX, { ...visiting, authority: 'SUPERVISES' }]
    server.use(graphql.query('ManagedProfiles', networkFailure))

    comeBackOnline()

    await status('You no longer manage Sam.')
    expect(screen.queryByText('Belongs to Cabin')).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Sharing' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Change name' })).toBeVisible()
  })

  it('shouldNameTheProfileAsTheSessionDoesWhenItIsRenamedElsewhereAsManagementEnds', async () => {
    const state = serveSettingsProfiles({ watching: ROBIN })
    renderAppAt(detailsOf(ROBIN))
    await screen.findByRole('button', { name: 'Change name' })
    Object.assign(state, { managed: [ALEX], selectable: [ALEX, { ...ROBIN, name: 'Robbie' }] })
    const { promise, resolve } = deferred()
    server.use(graphql.query('ProfileDetails', () => promise))

    comeBackOnline()

    await status('You no longer manage Robbie.')
    expect(await heading('Robbie')).toBeVisible()
    expect(screen.getByText("Robbie's managers change these settings.")).toBeVisible()
    resolve()
  })

  it('shouldNameTheProfileAsItsOwnAnswerDoesWhileTheSessionStillHasTheOldName', async () => {
    const supervised = { ...ROBIN, restricted: true, authority: 'SUPERVISES' as const }
    const state = serveSettingsProfiles({
      managed: [ALEX],
      watching: ROBIN,
      selectable: [ALEX, supervised],
    })
    renderAppAt(detailsOf(ROBIN))
    await screen.findByRole('button', { name: 'Change name' })
    state.selectable = [ALEX, { ...ROBIN, name: 'Robbie', authority: null }]
    const { promise, resolve } = deferred()
    server.use(graphql.query('Me', () => promise))

    comeBackOnline()

    await status('Robbie is no longer restricted.')
    expect(await heading('Robbie')).toBeVisible()
    expect(screen.getByText("Robbie's managers change these settings.")).toBeVisible()
    resolve()
  })

  it('shouldNotLetALateSuccessReplaceTheNoticeThatManagementEnded', async () => {
    const state = serveSettingsProfiles({ watching: ROBIN })
    const release = holdRename()
    const { user } = renderAppAt(detailsOf(ROBIN))
    await type(user, 'Robbie{Enter}')
    const { managed } = state
    state.managed = [ALEX]
    comeBackOnline()
    await status('You no longer manage Robin.')
    // The server had made the change before that.
    state.managed = managed
    const delivered = answerDelivered('RenameProfile')

    release()
    await act(() => delivered)

    expect(screen.getByRole('status')).toHaveTextContent('You no longer manage')
  })

  it('shouldOpenTheWatchedProfileWhenTheAccountStopsManagingAnother', async () => {
    const state = serveSettingsProfiles()
    server.use(
      graphql.mutation('RenameProfile', () =>
        HttpResponse.json({
          data: { renameProfile: null },
          errors: [{ message: 'Access denied.', extensions: { code: 'FORBIDDEN' } }],
        }),
      ),
    )
    const { router, user } = renderAppAt(detailsOf(SAM))
    await user.click(await screen.findByRole('button', { name: 'Change name' }))
    state.managed = [ALEX, ROBIN]

    await user.type(field(), 'my{Enter}')

    expect(await heading('Alex')).toBeVisible()
    await status('You no longer manage Sam.')
    expect(router.state.location.search).toEqual({ profile: ALEX.id })
    expect(screen.queryByText('Sam')).not.toBeInTheDocument()
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it.each([
    [
      'the Profile is no longer restricted',
      { restricted: false, authority: null },
      'Robin is no longer restricted.',
    ],
    [
      'the Account may no longer read it',
      { authority: undefined },
      'You no longer supervise Robin.',
    ],
  ])('shouldEndWithTheSupervisionWhen(%s)', async (_, change, notice) => {
    const supervised = { ...ROBIN, restricted: true, authority: 'SUPERVISES' as const }
    const state = serveSettingsProfiles({
      managed: [ALEX],
      watching: ROBIN,
      selectable: [ALEX, supervised],
    })
    const { user } = renderAppAt(detailsOf(ROBIN))
    await user.click(await screen.findByRole('button', { name: 'Change name' }))
    state.selectable = [ALEX, { ...supervised, ...change }]

    await user.type(field(), 'y{Enter}')

    await status(notice)
    expect(screen.getByText("Robin's managers change these settings.")).toBeVisible()
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    expect(await heading('Robin')).toHaveFocus()
  })
})
