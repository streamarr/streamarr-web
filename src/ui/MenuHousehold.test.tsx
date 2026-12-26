import { screen, waitFor, within } from '@testing-library/react'
import type { UserEvent } from '@testing-library/user-event'
import { graphql, HttpResponse, http } from 'msw'
import { describe, expect, it, onTestFinished } from 'vitest'
import { deferred } from '../test/deferred'
import { answerWith } from '../test/graphqlResponses'
import { CABIN, serveHouseholdSession, SMITH_FAMILY } from '../test/householdSession'
import { languageSettingsFixture } from '../test/languageFixtures'
import { answerNotification, notificationsPage } from '../test/notificationFixtures'
import { renderAppAt } from '../test/render'
import { managedProfilesFixture, server } from '../test/server'

const LODGE = { id: '66666666-6666-6666-6666-666666666666', name: 'Lodge' }
const PENDING_SHARE_REQUESTS = '/settings/household/pending-share-requests'

const chip = () => screen.findByRole('button', { name: /^Profile menu/ })

async function openTheMenu(user: UserEvent) {
  await user.click(await chip())
  return within(await screen.findByTestId('profile-menu'))
}

/** Opens the menu's list of Households. */
async function openTheHouseholds(user: UserEvent) {
  const menu = await openTheMenu(user)
  await user.click(menu.getByRole('button', { name: 'Switch Household' }))
  return within(menu.getByRole('group', { name: 'Switch Household' }))
}

/** Renders Home, and keeps each page that the app goes to and each alert that it shows from there. */
function renderAndFollow() {
  const app = renderAppAt('/')
  const visited: string[] = []
  onTestFinished(app.router.history.subscribe(({ location }) => visited.push(location.pathname)))
  const alerts: (string | null)[] = []
  const shown = new MutationObserver(() =>
    screen.queryAllByRole('alert').forEach((alert) => alerts.push(alert.textContent)),
  )
  shown.observe(document.body, { childList: true, subtree: true })
  onTestFinished(() => shown.disconnect())
  return { ...app, visited, alerts }
}

describe('The Household in the Profile menu', () => {
  it('shouldNameTheHouseholdAndOfferNoSwitchWhenThePersonHasOnlyOne', async () => {
    serveHouseholdSession({ households: [SMITH_FAMILY] })
    const { user } = renderAppAt('/')

    const menu = await openTheMenu(user)

    const household = within(menu.getByRole('group', { name: 'Household: Smith Family' }))
    expect(household.getByText('Smith Family')).toBeVisible()
    expect(household.getByRole('button', { name: 'Alex' })).toBeVisible()
    expect(menu.queryByRole('button', { name: 'Switch Household' })).not.toBeInTheDocument()
  })

  // The server keeps a linked device's session in its Household and refuses the switch.
  it('shouldOfferNoSwitchWhenTheSessionIsBoundToATV', async () => {
    serveHouseholdSession({ deviceBound: true })
    const { user } = renderAppAt('/')

    const menu = await openTheMenu(user)

    expect(await menu.findByRole('group', { name: 'Household: Smith Family' })).toBeVisible()
    expect(menu.queryByRole('button', { name: 'Switch Household' })).not.toBeInTheDocument()
  })

  it('shouldPutTheHouseholdsInThePlaceOfTheProfilesUntilThePersonCancels', async () => {
    serveHouseholdSession()
    const { user } = renderAppAt('/')
    const menu = await openTheMenu(user)

    await user.click(menu.getByRole('button', { name: 'Switch Household' }))

    const households = within(menu.getByRole('group', { name: 'Switch Household' }))
    const home = households.getByRole('button', { current: true })
    expect(home).toHaveAccessibleName('Smith Family')
    expect(home).toHaveAccessibleDescription('Your Household')
    expect(home).toBeDisabled()
    const cabin = households.getByRole('button', { name: 'Cabin' })
    expect(cabin).toHaveAccessibleDescription("You're a visitor")
    expect(cabin).toHaveFocus()
    expect(menu.queryByRole('button', { name: 'Alex' })).not.toBeInTheDocument()
    expect(menu.queryByRole('button', { name: /^Smith Family settings/ })).not.toBeInTheDocument()

    await user.click(households.getByRole('button', { name: 'Cancel' }))

    expect(menu.getByRole('button', { name: 'Alex' })).toBeVisible()
    expect(menu.getByRole('button', { name: /^Smith Family settings/ })).toBeVisible()
    expect(menu.queryByRole('button', { name: 'Cabin' })).not.toBeInTheDocument()
    expect(menu.getByRole('button', { name: 'Switch Household' })).toHaveFocus()
  })

  it('shouldCloseTheHouseholdsFirstAndThenTheMenuWhenThePersonPressesEscape', async () => {
    serveHouseholdSession()
    const { user } = renderAppAt('/')
    const households = await openTheHouseholds(user)
    expect(households.getByRole('button', { name: 'Cabin' })).toHaveFocus()

    await user.keyboard('{Escape}')

    expect(screen.queryByRole('button', { name: 'Cabin' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Switch Household' })).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(screen.queryByTestId('profile-menu')).not.toBeInTheDocument()
    expect(await chip()).toHaveFocus()
  })

  it('shouldOpenOnTheProfilesAgainAfterItClosedOnTheHouseholds', async () => {
    serveHouseholdSession()
    const { user } = renderAppAt('/')
    await openTheHouseholds(user)

    await user.click(await chip())
    const menu = await openTheMenu(user)

    expect(menu.getByRole('group', { name: 'Household: Smith Family' })).toBeVisible()
    expect(menu.getByRole('button', { name: 'Alex' })).toBeVisible()
  })

  it('shouldKeepTheProfileAndThePageWhenThePersonSwitchesHouseholds', async () => {
    const session = serveHouseholdSession()
    const { user, visited } = renderAndFollow()
    const households = await openTheHouseholds(user)

    await user.click(households.getByRole('button', { name: 'Cabin' }))

    await waitFor(() => expect(screen.queryByTestId('profile-menu')).not.toBeInTheDocument())
    expect(await chip()).toHaveFocus()
    expect(session).toMatchObject({ household: CABIN, profileId: 'p-alex', refusedReads: [] })
    expect(visited).toEqual([])
    const menu = await openTheMenu(user)
    expect(menu.getByRole('group', { name: 'Household: Cabin' })).toBeVisible()
    expect(menu.getByRole('button', { name: 'Alex' })).toBeDisabled()
  })

  it('shouldSwitchHouseholdsWithTheKeyboardAlone', async () => {
    const session = serveHouseholdSession()
    const { user } = renderAppAt('/')
    const button = await chip()
    button.focus()

    await user.keyboard('{Enter}')
    await user.tab()
    expect(screen.getByRole('button', { name: 'Switch Household' })).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(screen.getByRole('button', { name: 'Cabin' })).toHaveFocus()
    await user.keyboard('{Enter}')

    await waitFor(() => expect(session.household).toEqual(CABIN))
    await waitFor(() => expect(screen.queryByTestId('profile-menu')).not.toBeInTheDocument())
    expect(await chip()).toHaveFocus()
  })

  it('shouldAskForThePinInTheHouseholdWhenTheProfileHasOne', async () => {
    const session = serveHouseholdSession({ alex: { pinConfigured: true } })
    const { user, visited, alerts, router } = renderAndFollow()
    const households = await openTheHouseholds(user)

    await user.click(households.getByRole('button', { name: 'Cabin' }))

    expect(await screen.findByRole('heading', { name: /enter alex/i })).toBeVisible()
    expect(router.state.location.search).toEqual({ profile: 'p-alex' })
    expect(session.requests).toEqual(['select-household Cabin'])
    await user.type(screen.getByLabelText('PIN'), '4242')
    await user.click(screen.getByRole('button', { name: 'Unlock' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/'))
    expect(session).toMatchObject({ household: CABIN, profileId: 'p-alex' })
    expect(visited).toEqual(['/select-profile', '/'])
    await chip()
    expect(alerts).toEqual([])
  })

  it('shouldKeepThePageWhenThePickerAsksForThePin', async () => {
    serveHouseholdSession({ alex: { pinConfigured: true } })
    const { user, router } = renderAppAt('/notifications')
    const households = await openTheHouseholds(user)

    await user.click(households.getByRole('button', { name: 'Cabin' }))
    await user.type(await screen.findByLabelText('PIN'), '4242')
    await user.click(screen.getByRole('button', { name: 'Unlock' }))

    await waitFor(() => expect(router.state.location.pathname).toBe('/notifications'))
    await waitFor(async () => expect(await chip()).toHaveFocus())
  })

  it('shouldGiveTheFocusBackToTheMenuWhenAProfileFromItAsksForThePin', async () => {
    const session = serveHouseholdSession({ watchingIn: CABIN, mara: { pinConfigured: true } })
    const news = answerNotification()
    server.use(graphql.query('Notifications', answerWith(notificationsPage([news]))))
    const { user } = renderAppAt('/notifications')
    const menu = await openTheMenu(user)

    await user.click(menu.getByRole('button', { name: 'Mara (PIN protected)' }))
    await user.type(await screen.findByLabelText('PIN'), '4242')
    await user.click(screen.getByRole('button', { name: 'Unlock' }))

    expect(await screen.findByText(news.message)).toBeVisible()
    expect(session.profileId).toBe('p-mara')
    await waitFor(async () => expect(await chip()).toHaveFocus())
  })

  it('shouldOpenTheHouseholdsPickerWhenTheProfileIsNotSharedThere', async () => {
    const session = serveHouseholdSession({ watchingAs: 'p-leo' })
    const { user, visited, alerts } = renderAndFollow()
    const households = await openTheHouseholds(user)

    await user.click(households.getByRole('button', { name: 'Cabin' }))

    expect(await screen.findByRole('heading', { name: "Who's watching?" })).toBeVisible()
    expect(await screen.findByRole('button', { name: 'Mara' })).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Leo' })).not.toBeInTheDocument()
    expect(session.requests).toEqual(['select-household Cabin', 'select-profile p-leo'])
    expect(visited).toEqual(['/select-profile'])
    expect(alerts).toEqual([])
  })

  it('shouldGoOnWithTheProfileChosenThereWhenSettingsShowTheOneThatThePersonLeaves', async () => {
    const session = serveHouseholdSession({ watchingAs: 'p-leo' })
    const managed = [
      { id: 'p-alex', name: 'Alex', household: SMITH_FAMILY, personalProfile: true },
      { id: 'p-leo', name: 'Leo', household: SMITH_FAMILY },
      { id: 'p-mara', name: 'Mara', household: CABIN },
    ]
    server.use(
      graphql.query('ManagedProfiles', answerWith(managedProfilesFixture(managed))),
      graphql.query('LanguageSettings', ({ variables }) => {
        const profileId = String(variables.profileId)
        const selectedId = session.profileId
        return HttpResponse.json({ data: languageSettingsFixture({ profileId, selectedId }) })
      }),
    )
    const { user, router } = renderAppAt('/settings/profile/languages?profile=p-leo')
    const households = await openTheHouseholds(user)

    await user.click(households.getByRole('button', { name: 'Cabin' }))
    await user.click(await screen.findByRole('button', { name: 'Mara' }))

    expect(await screen.findByRole('heading', { name: "Mara's languages" })).toBeVisible()
    expect(router.state.location.href).toBe('/settings/profile/languages?profile=p-mara')
  })

  it('shouldSayWhyInTheMenuAndChangeNothingWhenTheServerRefusesTheHousehold', async () => {
    const session = serveHouseholdSession()
    server.use(
      http.post('/api/auth/select-household', () =>
        HttpResponse.json(
          {
            code: 'HOUSEHOLD_ACCESS_DENIED',
            message: 'The requested household is not accessible to this account.',
          },
          { status: 403 },
        ),
      ),
    )
    const { user, visited } = renderAndFollow()
    const households = await openTheHouseholds(user)

    await user.click(households.getByRole('button', { name: 'Cabin' }))

    const menu = within(screen.getByTestId('profile-menu'))
    expect(await menu.findByRole('alert')).toHaveTextContent(
      'The requested household is not accessible to this account.',
    )
    expect(menu.getByRole('group', { name: 'Switch Household' })).toBeVisible()
    expect(households.getByRole('button', { current: true })).toHaveAccessibleName('Smith Family')
    expect(households.getByRole('button', { name: 'Cabin' })).toHaveFocus()
    expect(session).toMatchObject({ household: SMITH_FAMILY, profileId: 'p-alex', requests: [] })
    expect(visited).toEqual([])
  })

  it('shouldSayTheSwitchFailedInItsOwnWordsWhenTheServerSentNone', async () => {
    serveHouseholdSession()
    server.use(
      http.post('/api/auth/select-household', () => new HttpResponse(null, { status: 503 })),
    )
    const { user } = renderAppAt('/')
    const households = await openTheHouseholds(user)

    await user.click(households.getByRole('button', { name: 'Cabin' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(/^Couldn't switch Households\.$/)
  })

  it('shouldAskThePersonToSignInWhenTheSessionHasEnded', async () => {
    serveHouseholdSession()
    server.use(
      http.post('/api/auth/select-household', () =>
        HttpResponse.json({ code: 'AUTHENTICATION_REQUIRED' }, { status: 401 }),
      ),
    )
    const { user, router } = renderAppAt('/')
    const households = await openTheHouseholds(user)

    await user.click(households.getByRole('button', { name: 'Cabin' }))

    await waitFor(() => expect(router.state.location.pathname).toBe('/login'))
    expect(await screen.findByRole('button', { name: 'Sign in' })).toBeVisible()
  })

  it('shouldTakeNoSecondChoiceWhileASwitchIsUnderway', async () => {
    const session = serveHouseholdSession({ households: [SMITH_FAMILY, CABIN, LODGE] })
    const answer = deferred()
    onTestFinished(answer.resolve)
    let asked = 0
    server.use(
      http.post('/api/auth/select-household', async () => {
        asked += 1
        await answer.promise
        return new HttpResponse(null, { status: 503 })
      }),
    )
    const { user } = renderAppAt('/')
    const households = await openTheHouseholds(user)
    await user.click(households.getByRole('button', { name: 'Cabin' }))
    await waitFor(() => expect(asked).toBe(1))

    await user.click(households.getByRole('button', { name: 'Lodge' }))
    answer.resolve()

    expect(await screen.findByRole('alert')).toBeVisible()
    expect(asked).toBe(1)
    expect(session.household).toEqual(SMITH_FAMILY)
  })

  it('shouldForgetTheRefusalWhenThePersonGoesBackToTheProfiles', async () => {
    serveHouseholdSession()
    server.use(
      http.post('/api/auth/select-household', () => new HttpResponse(null, { status: 503 })),
    )
    const { user } = renderAppAt('/')
    const households = await openTheHouseholds(user)
    await user.click(households.getByRole('button', { name: 'Cabin' }))
    await screen.findByRole('alert')

    await user.click(households.getByRole('button', { name: 'Cancel' }))

    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shouldOfferTheHouseholdsSettingsOnceTheAdminSwitchesToIt', async () => {
    serveHouseholdSession({ watchingIn: CABIN })
    const { user } = renderAppAt('/')
    const households = await openTheHouseholds(user)

    await user.click(households.getByRole('button', { name: 'Smith Family' }))

    await waitFor(() => expect(screen.queryByTestId('profile-menu')).not.toBeInTheDocument())
    const menu = await openTheMenu(user)
    expect(await menu.findByRole('button', { name: /^Smith Family settings/ })).toBeVisible()
    expect(menu.getByRole('button', { name: 'Alex' })).toHaveAccessibleDescription(
      'Admin of Smith Family',
    )
  })

  it('shouldKeepTheSwitchWhenTheSettingsStopReadingBecauseThePersonLeftTheirHousehold', async () => {
    const session = serveHouseholdSession()
    const { user, router } = renderAppAt(PENDING_SHARE_REQUESTS)
    await screen.findByRole('heading', { level: 1, name: 'Pending share requests' })
    const households = await openTheHouseholds(user)

    await user.click(households.getByRole('button', { name: 'Cabin' }))

    expect(
      await screen.findByText("You're watching in Cabin. These settings are for Smith Family."),
    ).toBeVisible()
    await waitFor(() => expect(screen.getByRole('button', { name: /^Profile menu/ })).toHaveFocus())
    expect(router.state.location.pathname).toBe(PENDING_SHARE_REQUESTS)
    expect(session).toMatchObject({ household: CABIN, profileId: 'p-alex' })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})
