import { act, screen, waitFor, within } from '@testing-library/react'
import { delay, graphql, http, HttpResponse } from 'msw'
import { describe, expect, it } from 'vitest'
import type { Language } from '../graphql/generated/graphql'
import {
  answerDelivered,
  answersInTurn,
  answerWith,
  comeBackOnline,
  comeBackOnlineUntil,
  networkFailure,
  PROFILE_REQUIRED,
  refusedWith,
} from '../test/graphqlResponses'
import { serveGraphqlSocket } from '../test/graphqlSocket'
import { profileLanguagesFixture } from '../test/languageFixtures'
import {
  followingNotificationChanges,
  hoursAgo,
  notificationEdge,
  notificationsChanged,
} from '../test/notificationFixtures'
import { meFixture, profileFixture } from '../test/meFixture'
import { renderAppAt } from '../test/render'
import { deferred } from '../test/deferred'
import { managedProfilesFixture, server } from '../test/server'
import { signIn } from '../test/signIn'
import { ALEX, ROBIN, SAM, serveSettingsProfiles, type TestProfile } from '../test/settingsProfiles'

const LANGUAGES = '/settings/profile/languages'

function serveNothingShared() {
  server.use(
    graphql.query('ProfileShares', () =>
      HttpResponse.json({
        data: {
          profileShares: {
            __typename: 'ProfileShareConnection',
            edges: [],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      }),
    ),
  )
}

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

    expect(await heading('Robin')).toBeVisible()
    expect(router.state.location.href).toBe(`/settings/profile/details?profile=${ROBIN.id}`)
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
    // Nothing that had focus is gone, so the page starts as every other one does.
    expect(document.body).toHaveFocus()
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

  it('shouldCloseOnEscapeWhenFocusIsBackOnTheControl', async () => {
    serveSettingsProfiles({ watching: ROBIN })
    const { user } = renderAppAt(LANGUAGES)
    const choice = await control()
    await user.click(choice)
    await user.tab({ shift: true })
    expect(choice).toHaveFocus()

    await user.keyboard('{Escape}')

    expect(choice).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('list', { name: 'Profiles' })).not.toBeInTheDocument()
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

/** A Notification as it arrives, new and unread. */
function news(
  __typename:
    'ProfileManagementRemovedNotification' | 'ProfileManagerInvitationReceivedNotification',
) {
  const about = { id: 'news', message: 'What happened.', latestEventAt: hoursAgo(0), unread: true }
  const request = { expiresAt: null, resolution: null, invitationId: 'invitation' }
  return notificationEdge({ __typename, ...about, ...request }, 1)
}

describe('a Profile that the Account no longer manages', () => {
  it('shouldGiveWayToTheWatchedOneAndSaySoWhenThePersonComesBackToThePage', async () => {
    const state = serveSettingsProfiles()
    const { router, user } = renderAppAt(languagesOf(ROBIN))
    await user.click(await screen.findByRole('radio', { name: /^Always/ }))
    await heading("Robin's languages")
    state.managed = [ALEX, SAM]

    comeBackOnline()

    const title = await heading('Your languages')
    expect(await screen.findByText('You no longer manage Robin.')).toBeVisible()
    await waitFor(() => expect(router.state.location.search).toEqual({ profile: ALEX.id }))
    // The control that had focus went with Robin's page.
    expect(title).toHaveFocus()
    await user.click(await control())
    expect(offered()).toEqual(['Sam, Belongs to Cabin'])
  })

  it('shouldTakeNoChangeAndGiveWayWhenTheServerRefusesOne', async () => {
    const state = serveSettingsProfiles()
    const { user } = renderAppAt(languagesOf(ROBIN))
    const remove = await screen.findByRole('button', { name: 'Remove French' })
    state.managed = [ALEX, SAM]

    await user.click(remove)

    expect(await heading('Your languages')).toBeVisible()
    expect(await screen.findByText('You no longer manage Robin.')).toBeVisible()
    expect(state.sent).toEqual([])
  })

  it('shouldGiveWayWhenTheServerForbidsAServerAdminTheChangeOfAProfileTheyNoLongerManage', async () => {
    const state = serveSettingsProfiles({ authority: { serverAdmin: true } })
    server.use(graphql.mutation('SetProfileLanguagePreferences', () => refusedWith('Not allowed.')))
    const { user } = renderAppAt(languagesOf(ROBIN))
    const remove = await screen.findByRole('button', { name: 'Remove French' })
    state.managed = [ALEX, SAM]

    await user.click(remove)

    expect(await heading('Your languages')).toBeVisible()
    expect(await screen.findByText('You no longer manage Robin.')).toBeVisible()
  })

  it('shouldOfferRetryWhenTheListCannotBeReadAfterTheServerRefusedThePage', async () => {
    const state = serveSettingsProfiles()
    serveNothingShared()
    const { user } = renderAppAt(languagesOf(ALEX))
    await heading('Your languages')
    state.managed = [ALEX, SAM]
    server.use(graphql.query('ManagedProfiles', networkFailure, { once: true }))

    await user.click(await control())
    await user.click(screen.getByRole('button', { name: 'Robin' }))

    expect(await screen.findByText("Couldn't load the Profiles you manage.")).toBeVisible()
    expect(screen.queryByRole('status', { name: /^Loading/ })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await heading('Your languages')).toBeVisible()
    expect(await screen.findByText('You no longer manage Robin.')).toBeVisible()
  })

  it('shouldSayNothingOfALaterFailedReadOnceTheListWasReadAfterARefusal', async () => {
    const state = serveSettingsProfiles()
    server.use(graphql.mutation('SetProfileLanguagePreferences', () => refusedWith('Not allowed.')))
    const { user } = renderAppAt(languagesOf(ROBIN))
    const readsBefore = state.pagesAsked.length
    await user.click(await screen.findByRole('button', { name: 'Remove French' }))
    expect(await screen.findByText('Not allowed.')).toBeVisible()
    await waitFor(() => expect(state.pagesAsked.length).toBeGreaterThan(readsBefore + 1))
    const reads = answersInTurn(
      () => HttpResponse.json({ errors: [{ message: 'boom' }] }),
      answerWith(managedProfilesFixture([ALEX, ROBIN])),
    )
    server.use(graphql.query('ManagedProfiles', reads.resolver))

    comeBackOnline()

    await waitFor(() => expect(reads.calls).toBe(1))
    await expect(
      screen.findByText("Couldn't load the Profiles you manage.", {}, { timeout: 300 }),
    ).rejects.toThrow()
  })

  it('shouldKeepThePageAndChangeItThroughTheSessionWhenItIsTheWatchedOne', async () => {
    const state = serveSettingsProfiles({ watching: ROBIN })
    const { user } = renderAppAt(LANGUAGES)
    const remove = await screen.findByRole('button', { name: 'Remove French' })
    state.managed = [ALEX, SAM]

    await user.click(remove)

    expect(await screen.findByText('You no longer manage Robin.')).toBeVisible()
    expect(await heading("Robin's languages")).toBeVisible()
    expect(state.sent).toEqual([])
    await waitFor(() => expect(screen.getByRole('button', { name: 'Remove French' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Remove French' }))
    await waitFor(() => expect(state.sent).toEqual([['Robin', []]]))
  })

  it('shouldGiveWayWhenItsPageLearnsThatFirst', async () => {
    const state = serveSettingsProfiles()
    serveNothingShared()
    const { user } = renderAppAt(languagesOf(ROBIN))
    await heading("Robin's languages")
    await user.click(screen.getByRole('link', { name: 'Sharing' }))
    await screen.findByRole('region', { name: 'Sharing' })
    state.managed = [ALEX, SAM]

    await user.click(screen.getByRole('link', { name: 'Languages' }))

    expect(await heading('Your languages')).toBeVisible()
    expect(await screen.findByText('You no longer manage Robin.')).toBeVisible()
  })

  it('shouldSayWhyOnlyOnThePageThatOpensWhenThePersonGoesOnFromThere', async () => {
    const state = serveSettingsProfiles()
    serveNothingShared()
    const { user } = renderAppAt(languagesOf(ROBIN))
    await heading("Robin's languages")
    state.managed = [ALEX, SAM]
    comeBackOnline()
    await screen.findByText('You no longer manage Robin.')

    await user.click(screen.getByRole('link', { name: 'Sharing' }))
    await screen.findByRole('region', { name: 'Sharing' })

    await waitFor(() =>
      expect(screen.queryByText('You no longer manage Robin.')).not.toBeInTheDocument(),
    )
  })

  it('shouldLeaveTheListWithoutTakingFocusFromThePersonWhoIsChoosing', async () => {
    const state = serveSettingsProfiles()
    const { user } = renderAppAt(LANGUAGES)
    await user.click(await control())
    expect(screen.getByRole('button', { name: 'Robin' })).toHaveFocus()
    state.managed = [ALEX, SAM]

    comeBackOnline()

    await waitFor(() => expect(offered()).toEqual(['Sam, Belongs to Cabin']))
    const choice = await control()
    await waitFor(() => expect(choice).toHaveFocus())
  })
})

describe('the last other Profile leaving the open list', () => {
  it('shouldCloseTheListAndKeepFocusOnTheProfileThatIsLeft', async () => {
    const state = serveSettingsProfiles({ managed: [ALEX, ROBIN] })
    const { user } = renderAppAt(LANGUAGES)
    await heading('Your languages')
    await user.click(await control())
    expect(screen.getByRole('button', { name: 'Robin' })).toHaveFocus()
    state.managed = [ALEX]

    comeBackOnline()

    await waitFor(() =>
      expect(screen.queryByRole('list', { name: 'Profiles' })).not.toBeInTheDocument(),
    )
    expect(screen.getByTestId('only-profile')).toHaveFocus()
    state.managed = [ALEX, SAM]
    comeBackOnline()
    expect(await control()).toHaveAttribute('aria-expanded', 'false')
  })
})

describe('a Notification about whom the Account manages', () => {
  it('shouldTakeAwayTheProfileThatSomeoneRemovedTheAccountFrom', async () => {
    const socket = serveGraphqlSocket()
    const state = serveSettingsProfiles()
    renderAppAt(languagesOf(ROBIN))
    await heading("Robin's languages")
    await followingNotificationChanges(socket)
    state.managed = [ALEX, SAM]

    socket.publish(
      'NotificationsChanged',
      notificationsChanged([news('ProfileManagementRemovedNotification')]),
    )

    expect(await screen.findByText('You no longer manage Robin.')).toBeVisible()
  })

  it('shouldTakeAwayTheProfileWhenAReadFromBeforeTheRemovalAnswersAfterIt', async () => {
    const socket = serveGraphqlSocket()
    const state = serveSettingsProfiles()
    renderAppAt(languagesOf(ROBIN))
    await heading("Robin's languages")
    await followingNotificationChanges(socket)
    const readBefore = { asked: false, answer: deferred() }
    server.use(
      graphql.query(
        'ManagedProfiles',
        async () => {
          readBefore.asked = true
          await readBefore.answer.promise
          return HttpResponse.json({ data: managedProfilesFixture([ALEX, ROBIN, SAM]) })
        },
        { once: true },
      ),
    )
    comeBackOnline()
    await waitFor(() => expect(readBefore.asked).toBe(true))
    state.managed = [ALEX, SAM]

    socket.publish(
      'NotificationsChanged',
      notificationsChanged([news('ProfileManagementRemovedNotification')]),
    )
    readBefore.answer.resolve()

    expect(await screen.findByText('You no longer manage Robin.')).toBeVisible()
  })

  it('shouldOfferTheProfileThatTheAccountHasBegunToManage', async () => {
    const socket = serveGraphqlSocket()
    const state = serveSettingsProfiles({ managed: [ALEX, ROBIN] })
    const { user } = renderAppAt(LANGUAGES)
    await followingNotificationChanges(socket)
    await user.click(await control())
    state.managed = [ALEX, ROBIN, SAM]

    socket.publish(
      'NotificationsChanged',
      notificationsChanged([news('ProfileManagerInvitationReceivedNotification')]),
    )

    await waitFor(() => expect(offered()).toEqual(['Robin', 'Sam, Belongs to Cabin']))
  })
})

describe('a switch of the watched Profile while Profile settings are open', () => {
  /** Switches from the Profile menu, as the server answers it. */
  async function switchTo(
    user: ReturnType<typeof renderAppAt>['user'],
    state: ReturnType<typeof serveSettingsProfiles>,
    profile: TestProfile,
  ) {
    server.use(
      http.post('/api/auth/select-profile', () => {
        state.watching = profile
        return HttpResponse.json({ accessTokenExpiresAt: hoursAgo(-1), scope: 'profile' })
      }),
    )
    await user.click(screen.getByRole('button', { name: /^Profile menu/ }))
    await user.click(await screen.findByRole('button', { name: profile.name }))
  }

  it('shouldGoOnWithTheNextOneWhenTheyShowTheOneThatThePersonLeaves', async () => {
    const state = serveSettingsProfiles({ managed: [ALEX, SAM] })
    const { router, user } = renderAppAt(LANGUAGES)
    await heading('Your languages')

    await switchTo(user, state, ROBIN)

    expect(await heading("Robin's languages")).toBeVisible()
    expect(router.state.location.search).toEqual({ profile: ROBIN.id })
    expect(router.history).toHaveLength(1)
    await user.click(await screen.findByRole('button', { name: 'Remove French' }))
    await waitFor(() => expect(state.sent).toEqual([['Robin', []]]))
    expect(screen.queryByText(/^You (no longer|don't) manage/)).not.toBeInTheDocument()
  })

  /** Alex watches, and Robin asks for a PIN; the server selects whichever of them is chosen. */
  function serveRobinBehindAPin() {
    const state = serveSettingsProfiles()
    server.use(
      graphql.query('Me', () =>
        HttpResponse.json({
          data: {
            me: meFixture({
              scope: 'profile',
              profiles: [ALEX, ROBIN].map(({ id, name }) =>
                profileFixture({
                  id,
                  name,
                  personal: id === ALEX.id,
                  pinConfigured: id === ROBIN.id,
                  selected: id === state.watching?.id,
                }),
              ),
            }),
          },
        }),
      ),
      http.post('/api/auth/select-profile', async ({ request }) => {
        const { profileId } = (await request.json()) as { profileId: string }
        state.watching = profileId === ROBIN.id ? ROBIN : ALEX
        return HttpResponse.json({ accessTokenExpiresAt: hoursAgo(-1), scope: 'profile' })
      }),
    )
  }

  it.each([
    ['goes on with the next one', ALEX, "Robin's languages", ROBIN],
    ['stays with another one', SAM, "Sam's languages", SAM],
  ])('shouldComeBackFromThePinToAPageThat(%s)', async (_, shown, title, after) => {
    serveRobinBehindAPin()
    const { router, user } = renderAppAt(languagesOf(shown))
    await heading(shown === ALEX ? 'Your languages' : "Sam's languages")

    await user.click(screen.getByRole('button', { name: /^Profile menu/ }))
    await user.click(await screen.findByRole('button', { name: 'Robin (PIN protected)' }))
    await user.type(await screen.findByLabelText('PIN'), '4242')
    await user.click(screen.getByRole('button', { name: 'Unlock' }))

    expect(await heading(title)).toBeVisible()
    await waitFor(() => expect(router.state.location.href).toBe(languagesOf(after)))
  })

  // What the page still holds was for the person who watched before.
  it.each([
    ['a new name', 'Change name', 'Name'],
    ['a new PIN', 'Set a PIN', 'New PIN, 4 to 8 digits'],
  ])('shouldAskForThePinWithoutAQuestionAbout(%s)', async (_, open, label) => {
    serveRobinBehindAPin()
    const { user } = renderAppAt('/settings/profile/details')
    await user.click(await screen.findByRole('button', { name: open }))
    await user.type(screen.getByLabelText(label, { selector: 'input' }), '1')

    await user.click(screen.getByRole('button', { name: /^Profile menu/ }))
    await user.click(await screen.findByRole('button', { name: 'Robin (PIN protected)' }))

    expect(await screen.findByLabelText('PIN')).toBeVisible()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('shouldGoOnWithTheNextOneWhenThePersonReloadsThePageThatAsksForThePin', async () => {
    serveRobinBehindAPin()
    const search = new URLSearchParams({ profile: ROBIN.id, redirect: languagesOf(ALEX) })
    const { router, user } = renderAppAt(`/select-profile?${search.toString()}`)

    await user.type(await screen.findByLabelText('PIN'), '4242')
    await user.click(screen.getByRole('button', { name: 'Unlock' }))

    expect(await heading("Robin's languages")).toBeVisible()
    expect(router.state.location.href).toBe(languagesOf(ROBIN))
  })

  it('shouldComeBackToTheSamePageWhenThePersonLeavesThePinAndGoesOnAsBefore', async () => {
    serveRobinBehindAPin()
    const { router, user } = renderAppAt(languagesOf(ALEX))
    await heading('Your languages')
    await user.click(screen.getByRole('button', { name: /^Profile menu/ }))
    await user.click(await screen.findByRole('button', { name: 'Robin (PIN protected)' }))

    await user.click(await screen.findByRole('button', { name: 'Switch Profile' }))
    await user.click(await screen.findByRole('button', { name: 'Alex' }))

    expect(await heading('Your languages')).toBeVisible()
    expect(router.state.location.href).toBe(languagesOf(ALEX))
  })

  it('shouldStayWithTheAddressedProfileWhenThePersonPicksAnotherOneAfterANewSignIn', async () => {
    const state = serveSettingsProfiles({ watching: ROBIN })
    server.use(
      graphql.query('Libraries', () =>
        HttpResponse.json(state.watching ? { data: { libraries: [] } } : PROFILE_REQUIRED),
      ),
      http.post('/api/auth/refresh/revoke', () => new HttpResponse(null, { status: 204 })),
      http.post('/api/auth/login', () => {
        state.watching = null
        return HttpResponse.json({ accessTokenExpiresAt: hoursAgo(-1), scope: 'account' })
      }),
      http.post('/api/auth/select-profile', () => {
        state.watching = ALEX
        return HttpResponse.json({ accessTokenExpiresAt: hoursAgo(-1), scope: 'profile' })
      }),
    )
    const { router, user } = renderAppAt(languagesOf(ROBIN))
    await heading("Robin's languages")
    await user.click(screen.getByRole('button', { name: /^Profile menu/ }))
    await user.click(await screen.findByRole('button', { name: 'Sign out' }))
    await screen.findByRole('heading', { name: 'Sign in' })
    await act(() => router.navigate({ to: '/login', search: { redirect: languagesOf(ROBIN) } }))
    await signIn(user)

    await user.click(await screen.findByRole('button', { name: 'Alex' }))

    await screen.findByRole('button', { name: 'Profile menu (Alex)' })
    expect(await heading("Robin's languages")).toBeVisible()
    expect(router.state.location.href).toBe(languagesOf(ROBIN))
  })

  it('shouldStayWithTheChosenProfileWhenItIsAnotherThanTheOneThatThePersonLeaves', async () => {
    const state = serveSettingsProfiles()
    const { user } = renderAppAt(languagesOf(SAM))
    await heading("Sam's languages")

    await switchTo(user, state, ROBIN)

    await waitFor(() => expect(state.watching).toEqual(ROBIN))
    expect(await heading("Sam's languages")).toBeVisible()
    await user.click(await control())
    expect(offered()).toEqual(['Alex, Your Profile', 'Robin, Watching now'])
  })
})
