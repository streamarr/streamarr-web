import { act, screen, waitFor, within } from '@testing-library/react'
import { delay, graphql, HttpResponse } from 'msw'
import { describe, expect, it } from 'vitest'
import type { Language } from '../graphql/generated/graphql'
import {
  answerDelivered,
  answersInTurn,
  answerWith,
  comeBackOnlineUntil,
  networkFailure,
} from '../test/graphqlResponses'
import { profileLanguagesFixture } from '../test/languageFixtures'
import { renderAppAt } from '../test/render'
import { deferred } from '../test/deferred'
import { managedProfilesFixture, server } from '../test/server'
import { ALEX, ROBIN, SAM, serveSettingsProfiles, type TestProfile } from '../test/settingsProfiles'

const LANGUAGES = '/settings/profile/languages'
const languagesOf = ({ id }: TestProfile) => `${LANGUAGES}?profile=${id}`
const heading = (name: string) => screen.findByRole('heading', { level: 1, name })

async function audioLanguages(): Promise<(string | null)[]> {
  const list = await screen.findByRole('list', { name: 'Audio languages' })
  return within(list)
    .getAllByTestId('language-name')
    .map((name) => name.textContent)
}

describe('the Profile that the address of Profile settings names', () => {
  it('shouldNameTheWatchedProfileWhenProfileSettingsOpenWithoutOne', async () => {
    serveSettingsProfiles({ watching: ROBIN })
    const { router } = renderAppAt(LANGUAGES)

    expect(await heading("Robin's languages")).toBeVisible()
    await waitFor(() => expect(router.state.location.search).toEqual({ profile: ROBIN.id }))
    expect(router.history).toHaveLength(1)
  })

  it('shouldNameThePersonsOwnProfileWhenTheSessionWatchesAsNone', async () => {
    serveSettingsProfiles({ watching: null })
    const { router } = renderAppAt(LANGUAGES)

    expect(await heading('Your languages')).toBeVisible()
    await waitFor(() => expect(router.state.location.search).toEqual({ profile: ALEX.id }))
  })

  it.each([
    [ROBIN, "Robin's languages", 'French'],
    // Sam belongs to another Household than the one that the person watches in.
    [SAM, "Sam's languages", 'German'],
  ])('shouldOpenTheProfileThatItNamesWhenTheAccountManagesIt(%s)', async (named, title, saved) => {
    const state = serveSettingsProfiles()
    const { user } = renderAppAt(languagesOf(named))

    expect(await heading(title)).toBeVisible()
    expect(await audioLanguages()).toEqual([saved])
    await user.click(screen.getByRole('button', { name: `Remove ${saved}` }))

    await waitFor(() => expect(state.sent).toEqual([[named.name, []]]))
  })

  it('shouldKeepTheProfileWhenThePersonOpensAnotherSection', async () => {
    serveSettingsProfiles()
    const { router, user } = renderAppAt(languagesOf(ROBIN))
    await heading("Robin's languages")

    await user.click(screen.getByRole('link', { name: 'Sharing' }))

    await waitFor(() => expect(router.state.location.pathname).toBe('/settings/profile/sharing'))
    expect(router.state.location.search).toEqual({ profile: ROBIN.id })
  })

  it('shouldKeepTheProfileWhenProfileSettingsOpenWithoutASection', async () => {
    serveSettingsProfiles()
    const { router } = renderAppAt(`/settings/profile?profile=${ROBIN.id}`)

    expect(await heading("Robin's languages")).toBeVisible()
    expect(router.state.location.href).toBe(languagesOf(ROBIN))
  })

  it('shouldOpenTheWatchedProfileAndSayWhyWhenTheAccountDoesNotManageTheNamedOne', async () => {
    serveSettingsProfiles({ managed: [ALEX, ROBIN] })
    const { router } = renderAppAt(languagesOf(SAM))

    expect(await heading('Your languages')).toBeVisible()
    expect(screen.getByRole('status')).toHaveTextContent(
      "You don't manage the Profile that this address names.",
    )
    await waitFor(() => expect(router.state.location.search).toEqual({ profile: ALEX.id }))
    expect(router.history).toHaveLength(1)
  })

  it('shouldOpenTheWatchedProfileWhenTheAddressNamesItAndTheAccountDoesNotManageIt', async () => {
    const state = serveSettingsProfiles({ managed: [ALEX], watching: ROBIN })
    const { user } = renderAppAt(languagesOf(ROBIN))

    expect(await heading("Robin's languages")).toBeVisible()
    await user.click(await screen.findByRole('button', { name: 'Remove French' }))

    await waitFor(() => expect(state.sent).toEqual([['Robin', []]]))
    expect(screen.getByRole('status')).toBeEmptyDOMElement()
  })
})

describe('the Profiles that the Account manages', () => {
  it('shouldFindAProfileThatOnlyTheSecondPageOfTheListHolds', async () => {
    const state = serveSettingsProfiles({ managed: [ALEX, ROBIN, SAM], pageSize: 2 })
    renderAppAt(languagesOf(SAM))

    expect(await heading("Sam's languages")).toBeVisible()
    expect(state.pagesAsked).toEqual([null, ROBIN.id])
  })

  it('shouldLetThePersonChangeTheWatchedProfileWhileTheListLoads', async () => {
    const state = serveSettingsProfiles({ watching: ROBIN })
    server.use(graphql.query('ManagedProfiles', () => delay('infinite')))
    const { user } = renderAppAt(LANGUAGES)

    expect(await heading("Robin's languages")).toBeVisible()
    await user.click(await screen.findByRole('button', { name: 'Remove French' }))

    await waitFor(() => expect(state.sent).toEqual([['Robin', []]]))
  })

  it('shouldShowThatItLoadsWhileTheAddressNamesAProfileThatOnlyTheListKnows', async () => {
    serveSettingsProfiles()
    server.use(graphql.query('ManagedProfiles', () => delay('infinite')))
    renderAppAt(languagesOf(ROBIN))

    expect(await screen.findByRole('status', { name: 'Loading Profile settings' })).toBeVisible()
    expect(screen.queryByRole('heading', { level: 1 })).not.toBeInTheDocument()
  })

  it('shouldLetThePersonChangeTheWatchedProfileWhenTheListCannotBeRead', async () => {
    const state = serveSettingsProfiles({ watching: ROBIN })
    server.use(graphql.query('ManagedProfiles', networkFailure))
    const { user } = renderAppAt(LANGUAGES)

    await user.click(await screen.findByRole('button', { name: 'Remove French' }))

    await waitFor(() => expect(state.sent).toEqual([['Robin', []]]))
    expect(await screen.findByText("Couldn't load the Profiles you manage.")).toBeVisible()
  })

  it('shouldReadTheWholeListAgainWhenItsSecondPageFailedAndThePersonRetries', async () => {
    const whole = managedProfilesFixture([ALEX, ROBIN, SAM])
    serveSettingsProfiles()
    const reads = answersInTurn(
      answerWith(managedProfilesFixture([ALEX, ROBIN], { hasNextPage: true })),
      networkFailure,
      answerWith(whole),
    )
    server.use(graphql.query('ManagedProfiles', reads.resolver))
    const { user } = renderAppAt(languagesOf(SAM))

    expect(await screen.findByText("Couldn't load the Profiles you manage.")).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await heading("Sam's languages")).toBeVisible()
    expect(screen.queryByText("Couldn't load the Profiles you manage.")).not.toBeInTheDocument()
  })

  it('shouldKeepTheProfileOpenWhenALaterReadOfTheListFails', async () => {
    serveSettingsProfiles()
    const reads = answersInTurn(
      answerWith(managedProfilesFixture([ALEX, ROBIN])),
      () => HttpResponse.json({ errors: [{ message: 'boom' }] }),
      answerWith(managedProfilesFixture([ALEX, ROBIN])),
    )
    server.use(graphql.query('ManagedProfiles', reads.resolver))
    renderAppAt(languagesOf(ROBIN))
    await heading("Robin's languages")

    await comeBackOnlineUntil(reads, 3)

    expect(await heading("Robin's languages")).toBeVisible()
    expect(screen.queryByText("Couldn't load the Profiles you manage.")).not.toBeInTheDocument()
  })
})

const control = () => screen.findByRole('button', { name: /, choose another Profile$/ })
/** The Profiles that the open control offers, each as a screen reader hears it. */
const offered = () =>
  within(screen.getByRole('list', { name: 'Profiles' }))
    .getAllByRole('button')
    .map((row) => row.getAttribute('aria-label'))

describe('the choice of the Profile', () => {
  it('shouldOfferTheOtherProfilesWithThePersonsOwnFirstWhenItOpens', async () => {
    serveSettingsProfiles({ watching: ROBIN })
    const { user } = renderAppAt(LANGUAGES)

    const choice = await control()
    expect(choice).toHaveAccessibleName('Robin, Watching now, choose another Profile')
    expect(choice).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('list', { name: 'Profiles' })).not.toBeInTheDocument()
    await user.click(choice)

    expect(choice).toHaveAttribute('aria-expanded', 'true')
    expect(offered()).toEqual(['Alex, Your Profile', 'Sam, Belongs to Cabin'])
  })

  it('shouldSayThatTheProfileIsThePersonsOwnWhileItIsClosed', async () => {
    serveSettingsProfiles()
    renderAppAt(LANGUAGES)

    expect(await control()).toHaveAccessibleName('Alex, Your Profile, choose another Profile')
  })

  it('shouldOpenTheChosenProfileAndKeepFocusOnTheControl', async () => {
    serveSettingsProfiles()
    const { router, user } = renderAppAt(LANGUAGES)

    await user.click(await control())
    await user.click(screen.getByRole('button', { name: 'Sam, Belongs to Cabin' }))

    expect(await heading("Sam's languages")).toBeVisible()
    expect(await audioLanguages()).toEqual(['German'])
    expect(router.state.location.search).toEqual({ profile: SAM.id })
    const choice = await control()
    expect(choice).toHaveAccessibleName('Sam, Belongs to Cabin, choose another Profile')
    expect(choice).toHaveAttribute('aria-expanded', 'false')
    expect(choice).toHaveFocus()
  })

  it('shouldReturnToTheEarlierProfileWhenThePersonGoesBack', async () => {
    serveSettingsProfiles()
    const { router, user } = renderAppAt(LANGUAGES)
    await user.click(await control())
    await user.click(screen.getByRole('button', { name: 'Robin' }))
    await heading("Robin's languages")

    act(() => router.history.back())

    expect(await heading('Your languages')).toBeVisible()
    expect(await audioLanguages()).toEqual(['English'])
  })

  it('shouldShowOnlyTheNameWhenThereIsNobodyElseToChoose', async () => {
    serveSettingsProfiles({ managed: [ALEX] })
    renderAppAt(LANGUAGES)

    await heading('Your languages')
    const menu = screen.getByRole('navigation', { name: 'Profile settings' })
    expect(await within(menu).findByText('Alex')).toBeVisible()
    expect(within(menu).queryByText('Your Profile')).not.toBeInTheDocument()
    expect(within(menu).queryByRole('button')).not.toBeInTheDocument()
  })

  it('shouldOfferTheWatchedProfileWhenTheAccountDoesNotManageIt', async () => {
    serveSettingsProfiles({ managed: [ALEX, SAM], watching: ROBIN })
    const { user } = renderAppAt(languagesOf(ALEX))

    await user.click(await control())

    expect(offered()).toEqual(['Robin, Watching now', 'Sam, Belongs to Cabin'])
  })

  it('shouldTellTwoProfilesWithOneNameApartByTheirHousehold', async () => {
    const other: TestProfile = { ...SAM, name: 'Robin' }
    serveSettingsProfiles({ managed: [other, ALEX, ROBIN] })
    const { user } = renderAppAt(LANGUAGES)

    await user.click(await control())
    expect(offered()).toEqual(['Robin', 'Robin, Belongs to Cabin'])
    await user.click(screen.getByRole('button', { name: 'Robin, Belongs to Cabin' }))

    expect(await heading("Robin's languages")).toBeVisible()
    expect(await audioLanguages()).toEqual(['German'])
    const page = screen.getByRole('region', { name: 'Languages' })
    expect(within(page).getByText('Belongs to Cabin')).toBeVisible()
  })

  it('shouldCallNoProfileThePersonsOwnWhenTheServerDoesNotSayWhichOneIs', async () => {
    serveSettingsProfiles({ watching: ROBIN, selectable: [ROBIN] })
    const { user } = renderAppAt(LANGUAGES)

    await user.click(await control())

    expect(offered()).toEqual(['Alex', 'Sam, Belongs to Cabin'])
  })

  it('shouldMoveThroughTheProfilesWithTheKeyboard', async () => {
    serveSettingsProfiles({ watching: ROBIN })
    const { user } = renderAppAt(LANGUAGES)
    const choice = await control()
    act(() => choice.focus())

    await user.keyboard('{ArrowDown}')
    const row = (name: string) => screen.getByRole('button', { name })
    expect(row('Alex, Your Profile')).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(row('Sam, Belongs to Cabin')).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(row('Alex, Your Profile')).toHaveFocus()
    await user.keyboard('{ArrowUp}')
    expect(row('Sam, Belongs to Cabin')).toHaveFocus()
    await user.keyboard('{Home}')
    expect(row('Alex, Your Profile')).toHaveFocus()
    await user.keyboard('{End}{Escape}')

    expect(choice).toHaveFocus()
    expect(choice).toHaveAttribute('aria-expanded', 'false')
    await user.keyboard('{ArrowDown}{End}{Enter}')
    expect(await heading("Sam's languages")).toBeVisible()
  })

  it('shouldCloseWithoutAChoiceWhenThePersonPressesTheControlAgain', async () => {
    serveSettingsProfiles()
    const { user } = renderAppAt(LANGUAGES)

    await user.click(await control())
    await user.click(await control())

    expect(screen.queryByRole('list', { name: 'Profiles' })).not.toBeInTheDocument()
    expect(await heading('Your languages')).toBeVisible()
  })
})

describe('a change that is on its way while the person chooses another Profile', () => {
  it('shouldGoToTheProfileThatThePageNamedAndLeaveTheNextOneAlone', async () => {
    const state = serveSettingsProfiles()
    const answered = deferred()
    server.use(
      graphql.mutation('SetProfileLanguagePreferences', async ({ variables }) => {
        const { profileId, audioLanguages } = variables.input as {
          profileId: string
          audioLanguages: Language[]
        }
        await answered.promise
        state.sent.push([profileId, audioLanguages])
        return HttpResponse.json({
          data: {
            setProfileLanguagePreferences: {
              languagePreferences: profileLanguagesFixture({ audioLanguages }),
              userErrors: [],
            },
          },
        })
      }),
    )
    const { user } = renderAppAt(languagesOf(ROBIN))
    await user.click(await screen.findByRole('button', { name: 'Remove French' }))

    await user.click(await control())
    await user.click(screen.getByRole('button', { name: 'Sam, Belongs to Cabin' }))
    await heading("Sam's languages")
    // The next Profile's page waits for nothing that the earlier one sent.
    expect(await screen.findByRole('button', { name: 'Remove German' })).toBeEnabled()
    answered.resolve()

    await waitFor(() => expect(state.sent).toEqual([[ROBIN.id, []]]))
    expect(await audioLanguages()).toEqual(['German'])
  })

  it('shouldShowNoRefusalOfTheEarlierProfileOnTheNextOnesPage', async () => {
    serveSettingsProfiles()
    const refused = deferred()
    server.use(
      graphql.mutation('SetProfileLanguagePreferences', async () => {
        await refused.promise
        return HttpResponse.json({
          data: {
            setProfileLanguagePreferences: {
              languagePreferences: null,
              userErrors: [
                {
                  __typename: 'RepeatedAudioLanguageError',
                  message: 'Robin twice.',
                  inputPath: [],
                },
              ],
            },
          },
        })
      }),
    )
    const { user } = renderAppAt(languagesOf(ROBIN))
    await user.click(await screen.findByRole('button', { name: 'Remove French' }))
    await user.click(await control())
    await user.click(screen.getByRole('button', { name: 'Sam, Belongs to Cabin' }))
    await heading("Sam's languages")

    const delivered = answerDelivered('SetProfileLanguagePreferences')
    refused.resolve()
    await delivered

    expect(await audioLanguages()).toEqual(['German'])
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})
