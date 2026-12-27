import { screen, waitFor, within } from '@testing-library/react'
import { delay, graphql, HttpResponse } from 'msw'
import { describe, expect, it } from 'vitest'
import {
  answersInTurn,
  answerWith,
  comeBackOnlineUntil,
  networkFailure,
} from '../test/graphqlResponses'
import { renderAppAt } from '../test/render'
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
