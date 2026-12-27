import { screen, waitFor, within } from '@testing-library/react'
import { graphql, HttpResponse } from 'msw'
import { describe, expect, it } from 'vitest'
import { deferred } from '../test/deferred'
import { comeBackOnline } from '../test/graphqlResponses'
import { renderAppAt } from '../test/render'
import { server } from '../test/server'
import { ALEX, ROBIN, SAM, serveSettingsProfiles, type TestProfile } from '../test/settingsProfiles'

const DETAILS = '/settings/profile/details'
const detailsOf = ({ id }: TestProfile) => `${DETAILS}?profile=${id}`
const heading = (name: string) => screen.findByRole('heading', { level: 1, name })
const setting = (name: string) => screen.findByRole('region', { name })
const page = () => screen.getByRole('region', { name: 'Profile' })

describe('the Profile section', () => {
  it('shouldComeFirstInTheMenuAndOpenWithProfileSettings', async () => {
    serveSettingsProfiles()
    const { router } = renderAppAt('/settings/profile')

    expect(await heading('Alex')).toBeVisible()
    await setting('Name')
    const menu = screen.getByRole('navigation', { name: 'Profile settings' })
    expect(
      within(menu)
        .getAllByRole('link')
        .map(({ textContent }) => textContent),
    ).toEqual(['Profile', 'Languages', 'Sharing'])
    expect(within(menu).getByRole('link', { name: 'Profile' })).toHaveAttribute(
      'aria-current',
      'page',
    )
    await waitFor(() => expect(router.state.location.href).toBe(detailsOf(ALEX)))
    expect(router.history).toHaveLength(1)
  })

  it.each([
    [ALEX, 'Alex', 'Your Profile'],
    [SAM, 'Sam', 'Belongs to Cabin'],
  ])('shouldBeHeadedByTheNameAndWhatTellsTheProfileApart', async (profile, name, fact) => {
    serveSettingsProfiles()
    renderAppAt(detailsOf(profile))

    expect(await heading(name)).toBeVisible()
    expect(within(page()).getByText(fact)).toBeVisible()
    expect(await setting('Name')).toHaveTextContent(name)
  })

  it('shouldSayWhetherTheProfileHasAPin', async () => {
    serveSettingsProfiles({ managed: [ALEX, { ...ROBIN, pin: true }] })
    renderAppAt(detailsOf(ROBIN))

    expect(within(await setting('PIN')).getByText('Set')).toBeVisible()
  })

  it('shouldShowOnlyFactsAndWhoChangesThemWhenThePersonOnlyWatchesAsTheProfile', async () => {
    serveSettingsProfiles({ managed: [ALEX], watching: ROBIN })
    renderAppAt(detailsOf(ROBIN))

    expect(await setting('Name')).toHaveTextContent('Robin')
    expect(within(page()).getByText("Robin's managers change these settings.")).toBeVisible()
    expect(within(page()).queryByRole('button')).not.toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'PIN' })).not.toBeInTheDocument()
  })

  it('shouldShowAnAdminWhoDoesNotManageTheProfileWhetherItHasAPin', async () => {
    const readable = { ...ROBIN, pin: true, authority: null }
    serveSettingsProfiles({ managed: [ALEX], watching: ROBIN, selectable: [ALEX, readable] })
    renderAppAt(detailsOf(ROBIN))

    expect(await setting('PIN')).toHaveTextContent(/^PINSet$/)
    expect(within(page()).getByText("Robin's managers change these settings.")).toBeVisible()
    expect(within(page()).queryByRole('button')).not.toBeInTheDocument()
  })

  it('shouldKeepWhatTheServerRefusedOutOfThePageWhileARetryIsOnItsWay', async () => {
    serveSettingsProfiles({ managed: [ALEX, { ...ROBIN, pin: true }] })
    const { user } = renderAppAt(detailsOf(ROBIN))
    await setting('PIN')
    server.use(
      graphql.query('ProfileDetails', () =>
        HttpResponse.json({
          errors: [{ message: 'Access denied.', extensions: { code: 'FORBIDDEN' } }],
        }),
      ),
    )
    comeBackOnline()
    expect(await screen.findByText('Access denied.')).toBeVisible()
    const { promise, resolve } = deferred()
    server.use(graphql.query('ProfileDetails', () => promise, { once: true }))

    await user.click(screen.getByRole('button', { name: 'Retry' }))

    expect(screen.getByText('Access denied.')).toBeVisible()
    expect(screen.queryByRole('region', { name: 'PIN' })).not.toBeInTheDocument()
    resolve()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled())
  })

  it('shouldHideWhatOnlyManagersSeeOnceTheListSaysThatManagementEnded', async () => {
    const state = serveSettingsProfiles({
      managed: [ALEX, { ...ROBIN, pin: true }],
      watching: ROBIN,
    })
    renderAppAt(detailsOf(ROBIN))
    await setting('PIN')
    state.managed = [ALEX]
    const { promise, resolve } = deferred()
    server.use(graphql.query('ProfileDetails', () => promise))

    comeBackOnline()

    expect(await screen.findByText('You no longer manage Robin.')).toBeVisible()
    expect(screen.queryByRole('region', { name: 'PIN' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Change name' })).not.toBeInTheDocument()
    expect(await setting('Name')).toHaveTextContent('Robin')
    resolve()
  })

  it('shouldSayWhoChangesThePersonsOwnProfileWhenTheyDoNotManageIt', async () => {
    serveSettingsProfiles({ managed: [] })
    renderAppAt(detailsOf(ALEX))

    expect(await setting('Name')).toHaveTextContent('Alex')
    expect(within(page()).getByText("Your Profile's managers change these settings.")).toBeVisible()
  })

  it('shouldOfferRetryWhenTheProfileCannotBeRead', async () => {
    serveSettingsProfiles()
    server.use(
      graphql.query('ProfileDetails', () => HttpResponse.json({ errors: [{ message: 'boom' }] }), {
        once: true,
      }),
    )
    const { user } = renderAppAt(detailsOf(ROBIN))

    expect(await screen.findByText("Couldn't load Robin's Profile.")).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await setting('Name')).toHaveTextContent('Robin')
    expect(screen.queryByText("Couldn't load Robin's Profile.")).not.toBeInTheDocument()
    expect(await heading('Robin')).toHaveFocus()
  })
})
