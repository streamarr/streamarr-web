import { screen, waitFor, within } from '@testing-library/react'
import type { UserEvent } from '@testing-library/user-event'
import { HttpResponse, http } from 'msw'
import { describe, expect, it } from 'vitest'
import { CABIN, serveHouseholdSession, SMITH_FAMILY } from '../test/householdSession'
import { renderAppAt } from '../test/render'
import { server } from '../test/server'

const PENDING_SHARE_REQUESTS = '/settings/household/pending-share-requests'
const ELSEWHERE = "You're watching in Cabin. These settings are for Smith Family."

async function openTheMenu(user: UserEvent) {
  await user.click(await screen.findByRole('button', { name: /^Profile menu/ }))
  return within(await screen.findByTestId('profile-menu'))
}

const settingsMenu = () => screen.queryByRole('navigation', { name: 'Smith Family settings' })

describe('Household settings in the Profile menu', () => {
  it('shouldNameTheHouseholdInItsSettingsAndTheRoleWhenTheAdminWatchesThere', async () => {
    serveHouseholdSession()
    const { user, router } = renderAppAt('/')

    const menu = await openTheMenu(user)

    expect(menu.getByText('Admin of Smith Family')).toBeVisible()
    await user.click(
      await menu.findByRole('button', { name: 'Smith Family settings, 1 pending share request' }),
    )
    await waitFor(() => expect(router.state.location.pathname).toBe(PENDING_SHARE_REQUESTS))
    await waitFor(() => expect(settingsMenu()).toBeVisible())
  })

  it('shouldSayNothingOfThemAndReadNoCountWhenTheAdminVisitsAnotherHousehold', async () => {
    const session = serveHouseholdSession({ watchingIn: CABIN })
    const { user } = renderAppAt('/')

    const menu = await openTheMenu(user)

    expect(menu.queryByRole('button', { name: / settings/ })).toHaveAccessibleName(
      'Profile settings',
    )
    expect(menu.queryByText(/^Admin of/)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Profile menu (Alex)' })).toBeVisible()
    await waitFor(() => expect(session.socket.isLive('NotificationsChanged')).toBe(true))
    expect(session.socket.isLive('PendingShareRequestCountChanged')).toBe(false)
    expect(session.pendingShareRequestCountReads).toBe(0)
  })
})

describe('Household settings opened while the admin visits another Household', () => {
  it('shouldShowNoSettingsAndSayWhereThePersonIsWatching', async () => {
    const session = serveHouseholdSession({ watchingIn: CABIN })
    renderAppAt(PENDING_SHARE_REQUESTS)

    expect(await screen.findByText(ELSEWHERE)).toBeVisible()
    expect(screen.getByRole('button', { name: 'Switch to Smith Family' })).toBeEnabled()
    expect(settingsMenu()).not.toBeInTheDocument()
    expect(session.pendingShareRequestCountReads).toBe(0)
  })

  it.each([
    {
      asked: PENDING_SHARE_REQUESTS,
      opens: PENDING_SHARE_REQUESTS,
      region: 'Pending share requests',
    },
    {
      asked: '/settings/household/codes',
      opens: '/settings/household/codes',
      region: 'Share codes',
    },
    {
      asked: '/settings/household',
      opens: PENDING_SHARE_REQUESTS,
      region: 'Pending share requests',
    },
  ])('shouldOpenThePageTheyAskedForOnceTheySwitch($asked)', async ({ asked, opens, region }) => {
    const session = serveHouseholdSession({ watchingIn: CABIN })
    const { user, router } = renderAppAt(asked)
    const pages = router.history.length

    await user.click(await screen.findByRole('button', { name: 'Switch to Smith Family' }))

    expect(await screen.findByRole('heading', { level: 1, name: region })).toBeVisible()
    await waitFor(() => expect(screen.getByRole('region', { name: region })).toHaveFocus())
    expect(router.state.location.pathname).toBe(opens)
    expect(router.history).toHaveLength(pages)
    expect(session).toMatchObject({
      household: SMITH_FAMILY,
      profileId: 'p-alex',
      refusedReads: [],
    })
  })

  it('shouldOpenThePageTheyAskedForOnceTheyEnterTheirPin', async () => {
    serveHouseholdSession({ watchingIn: CABIN, alex: { pinConfigured: true } })
    const { user, router } = renderAppAt(PENDING_SHARE_REQUESTS)

    await user.click(await screen.findByRole('button', { name: 'Switch to Smith Family' }))
    expect(await screen.findByRole('heading', { name: /enter alex/i })).toBeVisible()
    await user.type(screen.getByLabelText('PIN'), '4242')
    await user.click(screen.getByRole('button', { name: 'Unlock' }))

    await waitFor(() => expect(router.state.location.pathname).toBe(PENDING_SHARE_REQUESTS))
    await waitFor(() => expect(settingsMenu()).toBeVisible())
    await waitFor(() =>
      expect(screen.getByRole('region', { name: 'Pending share requests' })).toHaveFocus(),
    )
  })

  it('shouldSayWhyAndKeepTheButtonFocusedWhenTheServerRefusesTheSwitch', async () => {
    const session = serveHouseholdSession({ watchingIn: CABIN })
    server.use(
      http.post('/api/auth/select-household', () =>
        HttpResponse.json(
          { code: 'HOUSEHOLD_ACCESS_DENIED', message: 'You may not use that Household.' },
          { status: 403 },
        ),
      ),
    )
    const { user } = renderAppAt(PENDING_SHARE_REQUESTS)
    const button = await screen.findByRole('button', { name: 'Switch to Smith Family' })

    await user.click(button)

    expect(await screen.findByRole('alert')).toHaveTextContent('You may not use that Household.')
    expect(button).toHaveFocus()
    expect(screen.getByText(ELSEWHERE)).toBeVisible()
    expect(session.household).toEqual(CABIN)
  })

  it('shouldBringThePersonBackToThePageOnceTheySignInWhenTheSessionHasEnded', async () => {
    serveHouseholdSession({ watchingIn: CABIN })
    server.use(
      http.post('/api/auth/select-household', () =>
        HttpResponse.json({ code: 'AUTHENTICATION_REQUIRED' }, { status: 401 }),
      ),
    )
    const { user, router } = renderAppAt(PENDING_SHARE_REQUESTS)

    await user.click(await screen.findByRole('button', { name: 'Switch to Smith Family' }))

    await waitFor(() => expect(router.state.location.pathname).toBe('/login'))
    expect(router.state.location.search).toEqual({ redirect: PENDING_SHARE_REQUESTS })
    expect(await screen.findByRole('button', { name: 'Sign in' })).toBeVisible()
  })

  it.each([{ role: 'MEMBER' as const }, { deviceBound: true }])(
    'shouldOfferNoSwitchToSomeoneWhoDoesNotAdministerTheirHousehold(%o)',
    async (account) => {
      serveHouseholdSession({ watchingIn: CABIN, ...account })
      renderAppAt(PENDING_SHARE_REQUESTS)

      expect(await screen.findByRole('alert')).toHaveTextContent(
        'Household settings are available to Household admins using an account session.',
      )
      expect(screen.queryByRole('button', { name: /^Switch to/ })).not.toBeInTheDocument()
    },
  )
})
