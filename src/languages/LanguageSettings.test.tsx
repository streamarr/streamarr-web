import { act, screen, waitFor, within } from '@testing-library/react'
import type { UserEvent } from '@testing-library/user-event'
import { graphql, HttpResponse } from 'msw'
import { describe, expect, it } from 'vitest'
import type {
  Language,
  LanguageSettingsQuery,
  LanguageSettingsQueryVariables,
  ProfileLanguagePreferencesFieldsFragment,
  SetLanguagePreferencesInput,
  SetLanguagePreferencesMutation,
  SetLanguagePreferencesMutationVariables,
  SetProfileLanguagePreferencesInput,
  SetProfileLanguagePreferencesMutation,
  SetProfileLanguagePreferencesMutationVariables,
} from '../graphql/generated/graphql'
import { watchingConnection } from '../test/continueWatchingFixtures'
import {
  answerDelivered,
  answersThenHolds,
  comeBackOnline,
  networkFailure,
} from '../test/graphqlResponses'
import { languageSettingsFixture } from '../test/languageFixtures'
import { meFixture, PROFILE_ID, profileFixture } from '../test/meFixture'
import { renderAppAt } from '../test/render'
import { managedProfilesFixture, server } from '../test/server'
import { ALEX, ROBIN } from '../test/settingsProfiles'

const LANGUAGES = '/settings/profile/languages'
const ME = meFixture({ scope: 'profile' })

function preferences(
  overrides: Partial<ProfileLanguagePreferencesFieldsFragment> = {},
): ProfileLanguagePreferencesFieldsFragment {
  return {
    __typename: 'ProfileLanguagePreferences',
    audioLanguages: ['JA', 'EN'],
    subtitleLanguage: 'EN',
    subtitleMode: 'FORCED',
    ...overrides,
  }
}

type Refusal = NonNullable<
  SetProfileLanguagePreferencesMutation['setProfileLanguagePreferences']
>['userErrors'][number]

function serve({
  saved = preferences(),
  refusal,
}: { saved?: ProfileLanguagePreferencesFieldsFragment; refusal?: Refusal } = {}) {
  const state = { saved, inputs: [] as SetProfileLanguagePreferencesInput[] }
  server.use(
    graphql.query('Me', () => HttpResponse.json({ data: { me: ME } })),
    graphql.query('Libraries', () => HttpResponse.json({ data: { libraries: [] } })),
    graphql.query<LanguageSettingsQuery>('LanguageSettings', () =>
      HttpResponse.json({ data: languageSettingsFixture({ saved: state.saved }) }),
    ),
    graphql.mutation<
      SetProfileLanguagePreferencesMutation,
      SetProfileLanguagePreferencesMutationVariables
    >('SetProfileLanguagePreferences', ({ variables: { input } }) => {
      state.inputs.push(input)
      if (refusal) {
        return HttpResponse.json({
          data: {
            setProfileLanguagePreferences: { languagePreferences: null, userErrors: [refusal] },
          },
        })
      }
      state.saved = savedFrom(input)
      return HttpResponse.json({
        data: {
          setProfileLanguagePreferences: { languagePreferences: state.saved, userErrors: [] },
        },
      })
    }),
  )
  return state
}

function savedFrom(input: SetLanguagePreferencesInput): ProfileLanguagePreferencesFieldsFragment {
  return {
    __typename: 'ProfileLanguagePreferences',
    audioLanguages: input.audioLanguages,
    subtitleLanguage: input.subtitleLanguage ?? null,
    subtitleMode: input.subtitleMode,
  }
}

/**
 * A session that watches as Robin, whose Profile the Account manages or not. `sent` names each
 * change with the Profile that it is for: the server applies one without an id to the session's.
 */
function serveWatchingAsRobin({ managed }: { managed: boolean }) {
  serve()
  const state = { saved: preferences(), sent: [] as [string, Language[]][] }
  const account = meFixture({
    scope: 'profile',
    profiles: [
      profileFixture(),
      profileFixture({ id: ROBIN.id, name: 'Robin', personal: false, selected: true }),
    ],
  })
  server.use(
    graphql.query('Me', () => HttpResponse.json({ data: { me: account } })),
    graphql.query('ManagedProfiles', () =>
      HttpResponse.json({ data: managedProfilesFixture(managed ? [ALEX, ROBIN] : [ALEX]) }),
    ),
    graphql.query<LanguageSettingsQuery, LanguageSettingsQueryVariables>(
      'LanguageSettings',
      ({ variables: { profileId } }) => {
        const own = profileId === PROFILE_ID
        return HttpResponse.json({
          data: languageSettingsFixture({
            profileId: String(profileId),
            selectedId: ROBIN.id,
            managed: own || managed,
            saved: own ? preferences({ audioLanguages: ['FR'] }) : state.saved,
          }),
        })
      },
    ),
    graphql.mutation<SetLanguagePreferencesMutation, SetLanguagePreferencesMutationVariables>(
      'SetLanguagePreferences',
      ({ variables: { input } }) => {
        state.sent.push(["the session's Profile", [input.audioLanguages].flat()])
        state.saved = savedFrom(input)
        return HttpResponse.json({
          data: { setLanguagePreferences: { languagePreferences: state.saved, userErrors: [] } },
        })
      },
    ),
    graphql.mutation<
      SetProfileLanguagePreferencesMutation,
      SetProfileLanguagePreferencesMutationVariables
    >('SetProfileLanguagePreferences', ({ variables: { input } }) => {
      state.sent.push([String(input.profileId), [input.audioLanguages].flat()])
      state.saved = savedFrom(input)
      return HttpResponse.json({
        data: {
          setProfileLanguagePreferences: { languagePreferences: state.saved, userErrors: [] },
        },
      })
    }),
  )
  return state
}

async function audioLanguages(): Promise<string[]> {
  const list = await screen.findByRole('list', { name: 'Audio languages' })
  return within(list)
    .queryAllByTestId('language-name')
    .map((name) => name.textContent ?? '')
}

/** Every row of the list, with the one that isn't a language. */
async function audioRows(): Promise<HTMLElement[]> {
  const list = await screen.findByRole('list', { name: 'Audio languages' })
  return within(list).getAllByRole('listitem')
}

async function openOptions(user: UserEvent, field: string) {
  await user.click(await screen.findByRole('combobox', { name: field }))
  return within(screen.getByRole('listbox', { name: field }))
}

async function choose(user: UserEvent, field: string, option: string) {
  const options = await openOptions(user, field)
  await user.click(options.getByRole('option', { name: option }))
}

describe('language settings', () => {
  it('shouldShowTheProfileSettingsMenuWithLanguagesCurrentWhenTheScreenOpens', async () => {
    serve()
    renderAppAt(LANGUAGES)

    const menu = await screen.findByRole('navigation', { name: 'Profile settings' })
    expect(within(menu).getByRole('link', { name: 'Languages' })).toHaveAttribute(
      'aria-current',
      'page',
    )
    expect(
      within(screen.getByRole('region', { name: 'Languages' })).getByRole('heading', {
        level: 1,
        name: 'Your languages',
      }),
    ).toBeVisible()
  })

  it('shouldOpenLanguagesWhenProfileSettingsOpensWithoutASection', async () => {
    serve()
    const { router } = renderAppAt('/settings/profile')

    expect(await screen.findByRole('heading', { level: 1, name: 'Your languages' })).toBeVisible()
    expect(router.state.location.pathname).toBe(LANGUAGES)
  })

  it('shouldShowTheProfilesLanguagesWhenTheScreenOpens', async () => {
    serve()
    renderAppAt(LANGUAGES)

    expect(await screen.findByRole('heading', { level: 1, name: 'Your languages' })).toBeVisible()
    expect(await audioLanguages()).toEqual(['Japanese', 'English'])
    expect(screen.getByRole('combobox', { name: 'Subtitle language' })).toHaveValue('English')
    expect(screen.getByRole('radio', { name: /^Forced only/ })).toBeChecked()
  })

  it('shouldSaveTheLanguageLastInTheListWhenTheViewerAddsOne', async () => {
    const state = serve()
    const { user } = renderAppAt(LANGUAGES)

    await choose(user, 'Add an audio language', 'French')

    await waitFor(() =>
      expect(state.inputs).toEqual([
        {
          profileId: PROFILE_ID,
          audioLanguages: ['JA', 'EN', 'FR'],
          subtitleLanguage: 'EN',
          subtitleMode: 'FORCED',
        },
      ]),
    )
    await waitFor(async () =>
      expect(await audioLanguages()).toEqual(['Japanese', 'English', 'French']),
    )
  })

  it('shouldLeadEachLanguageListWithEnglishSpanishAndFrenchWhenTheListLacksThem', async () => {
    serve({ saved: preferences({ audioLanguages: ['JA'], subtitleLanguage: null }) })
    const { user } = renderAppAt(LANGUAGES)

    const audio = (await openOptions(user, 'Add an audio language')).getAllByRole('option')
    expect(audio.slice(0, 3).map((option) => option.textContent)).toEqual([
      'English',
      'Spanish',
      'French',
    ])
    const subtitles = (await openOptions(user, 'Subtitle language')).getAllByRole('option')
    expect(subtitles.slice(0, 4).map((option) => option.textContent)).toEqual([
      'None',
      'English',
      'Spanish',
      'French',
    ])
  })

  it('shouldSetTheCommonLanguagesApartFromTheRestWhenALanguageListOpens', async () => {
    serve({ saved: preferences({ audioLanguages: ['JA'], subtitleLanguage: null }) })
    const { user } = renderAppAt(LANGUAGES)

    const options = await openOptions(user, 'Add an audio language')
    const common = options.getByRole('group', { name: 'Common languages' })
    const others = options.getByRole('group', { name: 'All other languages' })
    expect(
      within(common)
        .getAllByRole('option')
        .map((option) => option.textContent),
    ).toEqual(['English', 'Spanish', 'French'])
    expect(within(others).getByRole('option', { name: 'German' })).toBeInTheDocument()
  })

  it('shouldOfferOnlyLanguagesTheListLacksWhenTheViewerAddsOne', async () => {
    serve()
    const { user } = renderAppAt(LANGUAGES)

    const options = await openOptions(user, 'Add an audio language')

    expect(options.getByRole('option', { name: 'French' })).toBeInTheDocument()
    expect(options.queryByRole('option', { name: 'Japanese' })).toBeNull()
    expect(options.queryByRole('option', { name: 'English' })).toBeNull()
  })

  it('shouldSaveTheNewOrderWhenTheViewerMovesALanguageUp', async () => {
    const state = serve()
    const { user } = renderAppAt(LANGUAGES)

    await user.click(await screen.findByRole('button', { name: 'Move English up' }))

    await waitFor(() =>
      expect(state.inputs.map((input) => input.audioLanguages)).toEqual([['EN', 'JA']]),
    )
    await waitFor(async () => expect(await audioLanguages()).toEqual(['English', 'Japanese']))
  })

  it('shouldSaveTheNewOrderWhenTheViewerMovesALanguageDown', async () => {
    const state = serve()
    const { user } = renderAppAt(LANGUAGES)

    await user.click(await screen.findByRole('button', { name: 'Move Japanese down' }))

    await waitFor(() =>
      expect(state.inputs.map((input) => input.audioLanguages)).toEqual([['EN', 'JA']]),
    )
  })

  it('shouldOfferNoMoveBeyondTheEndsOfTheList', async () => {
    serve()
    renderAppAt(LANGUAGES)

    expect(await screen.findByRole('button', { name: 'Move Japanese up' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Move English down' })).toBeDisabled()
  })

  it('shouldSaveTheListWithoutALanguageWhenTheViewerRemovesIt', async () => {
    const state = serve()
    const { user } = renderAppAt(LANGUAGES)

    await user.click(await screen.findByRole('button', { name: 'Remove Japanese' }))

    await waitFor(() => expect(state.inputs.map((input) => input.audioLanguages)).toEqual([['EN']]))
    await waitFor(async () => expect(await audioLanguages()).toEqual(['English']))
  })

  it('shouldHoldOnlyTheFilesOwnDefaultTrackWhenNoLanguageIsAdded', async () => {
    serve({ saved: preferences({ audioLanguages: [] }) })
    renderAppAt(LANGUAGES)

    const rows = await audioRows()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toHaveTextContent(/^Each file’s own default track$/)
    expect(within(rows[0]).queryAllByRole('button')).toEqual([])
  })

  it('shouldEndTheListWithTheFilesOwnDefaultTrackWhenItHoldsLanguages', async () => {
    serve()
    renderAppAt(LANGUAGES)

    const [japanese, english, last, ...more] = await audioRows()
    expect(japanese).toHaveTextContent('1Japanese')
    expect(english).toHaveTextContent('2English')
    expect(last).toHaveTextContent(/^Each file’s own default track$/)
    expect(within(last).queryAllByRole('button')).toEqual([])
    expect(more).toEqual([])
  })

  it.each([
    {
      change: 'AddsALanguage',
      make: (user: UserEvent) => choose(user, 'Add an audio language', 'French'),
      languages: ['Japanese', 'English', 'French'],
    },
    {
      change: 'MovesALanguage',
      make: (user: UserEvent) =>
        user.click(screen.getByRole('button', { name: 'Move Japanese down' })),
      languages: ['English', 'Japanese'],
    },
    {
      change: 'RemovesALanguage',
      make: (user: UserEvent) => user.click(screen.getByRole('button', { name: 'Remove English' })),
      languages: ['Japanese'],
    },
  ])('shouldKeepTheFilesOwnDefaultTrackLastWhenTheViewer$change', async ({ make, languages }) => {
    serve()
    const { user } = renderAppAt(LANGUAGES)
    await audioRows()

    await make(user)

    await waitFor(async () => expect(await audioLanguages()).toEqual(languages))
    const rows = await audioRows()
    expect(rows).toHaveLength(languages.length + 1)
    expect(rows.at(-1)).toHaveTextContent(/^Each file’s own default track$/)
  })

  it('shouldOfferNoFurtherLanguageWhenTheListHoldsFive', async () => {
    serve({ saved: preferences({ audioLanguages: ['JA', 'EN', 'FR', 'DE', 'ES'] }) })
    renderAppAt(LANGUAGES)

    expect(await audioLanguages()).toHaveLength(5)
    expect(screen.queryByRole('combobox', { name: 'Add an audio language' })).toBeNull()
    expect(screen.getByText('A Profile keeps up to five audio languages.')).toBeVisible()
  })

  it('shouldListAnAudioLanguageNewerThanThisClientByItsTagWhenTheBrowserCannotReadIt', async () => {
    serve({ saved: preferences({ audioLanguages: ['JA', 'QAA_QTZ' as Language] }) })
    renderAppAt(LANGUAGES)

    expect(await audioLanguages()).toEqual(['Japanese', 'qaa-QTZ'])
  })

  it('shouldKeepShowingASubtitleLanguageNewerThanThisClientWhenItIsSaved', async () => {
    serve({ saved: preferences({ subtitleLanguage: 'FR_CA' as Language }) })
    const { user } = renderAppAt(LANGUAGES)

    expect(await screen.findByRole('combobox', { name: 'Subtitle language' })).toHaveValue(
      'Canadian French',
    )
    const options = await openOptions(user, 'Subtitle language')
    expect(options.getByRole('option', { name: 'Canadian French' })).toHaveAttribute(
      'aria-disabled',
      'true',
    )
  })

  it('shouldSaveTheSubtitleModeWhenTheViewerChoosesOne', async () => {
    const state = serve()
    const { user } = renderAppAt(LANGUAGES)

    await user.click(await screen.findByRole('radio', { name: /^Always/ }))

    await waitFor(() =>
      expect(state.inputs).toEqual([
        {
          profileId: PROFILE_ID,
          audioLanguages: ['JA', 'EN'],
          subtitleLanguage: 'EN',
          subtitleMode: 'ALWAYS',
        },
      ]),
    )
    await waitFor(() => expect(screen.getByRole('radio', { name: /^Always/ })).toBeChecked())
  })

  it('shouldSaveTheSubtitleLanguageWhenTheViewerChoosesOne', async () => {
    const state = serve()
    const { user } = renderAppAt(LANGUAGES)

    await choose(user, 'Subtitle language', 'Brazilian Portuguese')

    await waitFor(() =>
      expect(state.inputs.map((input) => input.subtitleLanguage)).toEqual(['PT_BR']),
    )
  })

  it('shouldSaveNoSubtitleLanguageWhenTheViewerChoosesNone', async () => {
    const state = serve()
    const { user } = renderAppAt(LANGUAGES)

    await choose(user, 'Subtitle language', 'None')

    await waitFor(() => expect(state.inputs.map((input) => input.subtitleLanguage)).toEqual([null]))
  })

  it('shouldShowTheServersWordsAndKeepTheSavedListWhenTheServerRefusesTheChange', async () => {
    const state = serve({
      refusal: {
        __typename: 'RepeatedAudioLanguageError',
        message: 'The list names English twice.',
        inputPath: ['input', 'audioLanguages', '1'],
      },
    })
    const { user } = renderAppAt(LANGUAGES)

    await user.click(await screen.findByRole('button', { name: 'Remove Japanese' }))

    expect(await screen.findByText('The list names English twice.')).toBeVisible()
    expect(state.inputs).toHaveLength(1)
    expect(await audioLanguages()).toEqual(['Japanese', 'English'])
  })

  it('shouldHoldEditsWhileAReturnToTheScreenReadsThePreferencesAgain', async () => {
    const state = serve()
    const answer = languageSettingsFixture({ saved: preferences() })
    const reads = answersThenHolds(answer, answer)
    server.use(
      graphql.query('LanguageSettings', reads.resolver),
      graphql.query('Home', () =>
        HttpResponse.json({ data: { continueWatching: watchingConnection([]), libraries: [] } }),
      ),
    )
    const { user, router } = renderAppAt(LANGUAGES)
    await screen.findByRole('button', { name: 'Remove Japanese' })

    await act(() => router.navigate({ to: '/' }))
    await act(() => router.navigate({ to: LANGUAGES }))
    const remove = await screen.findByRole('button', { name: 'Remove Japanese' })
    await waitFor(() => expect(reads.calls).toBe(2))
    expect(remove).toBeDisabled()
    reads.release()

    await waitFor(() => expect(remove).toBeEnabled())
    await user.click(remove)
    await waitFor(() => expect(state.inputs.map((input) => input.audioLanguages)).toEqual([['EN']]))
  })

  it('shouldSaveNothingWhileAReadBesideTheScreenMayStillAnswerWithOlderPreferences', async () => {
    const state = serve()
    const answer = languageSettingsFixture({ saved: preferences() })
    const reads = answersThenHolds(answer, answer)
    server.use(graphql.query('LanguageSettings', reads.resolver))
    const { user } = renderAppAt(LANGUAGES)
    await screen.findByRole('button', { name: 'Remove Japanese' })
    comeBackOnline()
    await waitFor(() => expect(reads.calls).toBe(2))

    await user.click(screen.getByRole('button', { name: 'Remove Japanese' }))
    const readAnswered = answerDelivered('LanguageSettings')
    reads.release()
    await readAnswered

    expect(state.inputs).toEqual([])
    await user.click(screen.getByRole('button', { name: 'Remove Japanese' }))
    await waitFor(() => expect(state.inputs.map((input) => input.audioLanguages)).toEqual([['EN']]))
  })

  it('shouldSayTheChangeWasNotSavedWhenAReadBesideTheScreenHoldsIt', async () => {
    serve()
    const answer = languageSettingsFixture({ saved: preferences() })
    const reads = answersThenHolds(answer, answer)
    server.use(graphql.query('LanguageSettings', reads.resolver))
    const { user } = renderAppAt(LANGUAGES)
    await screen.findByRole('button', { name: 'Remove Japanese' })
    comeBackOnline()
    await waitFor(() => expect(reads.calls).toBe(2))

    await user.click(screen.getByRole('button', { name: 'Remove Japanese' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Your languages were still loading, so that change wasn't saved.",
    )
    const readAnswered = answerDelivered('LanguageSettings')
    reads.release()
    await readAnswered
    await user.click(screen.getByRole('button', { name: 'Remove Japanese' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  })

  it('shouldOfferNoChangeWhenTheNextProfilesPreferencesCannotBeRead', async () => {
    const state = serve()
    const { apolloClient } = renderAppAt(LANGUAGES)
    await screen.findByRole('button', { name: 'Remove Japanese' })
    server.use(graphql.query('LanguageSettings', () => networkFailure()))

    await act(async () => {
      await apolloClient.resetStore().catch(() => undefined)
    })

    expect(await screen.findByText("Couldn't load your languages.")).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Remove Japanese' })).not.toBeInTheDocument()
    expect(state.inputs).toEqual([])
  })

  it('shouldSayTheChangeWasNotSavedWhenTheRequestFails', async () => {
    serve()
    server.use(graphql.mutation('SetProfileLanguagePreferences', () => networkFailure()))
    const { user } = renderAppAt(LANGUAGES)

    await user.click(await screen.findByRole('button', { name: 'Remove Japanese' }))

    expect(await screen.findByText("Couldn't save your languages. Try again.")).toBeVisible()
    expect(await audioLanguages()).toEqual(['Japanese', 'English'])
  })

  it('shouldShowTheServersWordsWhenTheChangeFailsWithThem', async () => {
    serve()
    server.use(
      graphql.mutation('SetProfileLanguagePreferences', () =>
        HttpResponse.json({
          errors: [{ message: 'Profile storage is offline.', extensions: { code: 'UNAVAILABLE' } }],
        }),
      ),
    )
    const { user } = renderAppAt(LANGUAGES)

    await user.click(await screen.findByRole('button', { name: 'Remove Japanese' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Profile storage is offline.')
    expect(await audioLanguages()).toEqual(['Japanese', 'English'])
  })

  it('shouldOfferRetryWhenThePreferencesCannotLoad', async () => {
    const state = serve()
    server.use(graphql.query('LanguageSettings', () => networkFailure(), { once: true }))
    const { user } = renderAppAt(LANGUAGES)

    await user.click(await screen.findByRole('button', { name: 'Retry' }))

    expect(await audioLanguages()).toEqual(['Japanese', 'English'])
    expect(state.inputs).toEqual([])
  })

  it('shouldAskForAProfileWhenNoneIsSelectedAndThePersonHasNoneOfTheirOwnThere', async () => {
    serve()
    server.use(
      graphql.query('Me', () => HttpResponse.json({ data: { me: meFixture({ profiles: [] }) } })),
      graphql.query('ManagedProfiles', () =>
        HttpResponse.json({ data: managedProfilesFixture([]) }),
      ),
    )
    renderAppAt(LANGUAGES)

    expect(await screen.findByText('Choose a Profile to change its settings.')).toBeVisible()
    expect(screen.queryByRole('list', { name: 'Audio languages' })).toBeNull()
  })

  it('shouldOfferRetryWhenTheAccountCannotBeReadAfterASwitch', async () => {
    serve()
    const { apolloClient, user } = renderAppAt(LANGUAGES)
    await screen.findByRole('button', { name: 'Remove Japanese' })
    server.use(graphql.query('Me', () => networkFailure(), { once: true }))

    await act(async () => {
      await apolloClient.resetStore().catch(() => undefined)
    })

    expect(await screen.findByText("Couldn't load your Profile settings.")).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await audioLanguages()).toEqual(['Japanese', 'English'])
  })
})

describe('language settings while watching as another Profile', () => {
  it.each([true, false])(
    'shouldSayWhoseLanguagesTheyAreWhenThePersonWatchesAsAnotherProfile(managed: %s)',
    async (managed) => {
      serveWatchingAsRobin({ managed })
      renderAppAt(LANGUAGES)

      expect(
        await screen.findByRole('heading', { level: 1, name: "Robin's languages" }),
      ).toBeVisible()
      expect(await audioLanguages()).toEqual(['Japanese', 'English'])
    },
  )

  it('shouldNameTheProfileInTheChangeWhenTheAccountManagesIt', async () => {
    const state = serveWatchingAsRobin({ managed: true })
    const { user } = renderAppAt(LANGUAGES)

    await user.click(await screen.findByRole('button', { name: 'Remove Japanese' }))

    await waitFor(async () => expect(await audioLanguages()).toEqual(['English']))
    expect(state.sent).toEqual([[ROBIN.id, ['EN']]])
  })

  it('shouldChangeTheProfileThroughTheSessionWhenTheAccountDoesNotManageIt', async () => {
    const state = serveWatchingAsRobin({ managed: false })
    const { user } = renderAppAt(LANGUAGES)

    await user.click(await screen.findByRole('button', { name: 'Remove Japanese' }))

    await waitFor(async () => expect(await audioLanguages()).toEqual(['English']))
    expect(state.sent).toEqual([["the session's Profile", ['EN']]])
  })

  it('shouldSayWhoseLanguagesWereNotSavedWhenTheRequestFails', async () => {
    serveWatchingAsRobin({ managed: true })
    server.use(graphql.mutation('SetProfileLanguagePreferences', () => networkFailure()))
    const { user } = renderAppAt(LANGUAGES)

    await user.click(await screen.findByRole('button', { name: 'Remove Japanese' }))

    expect(await screen.findByText("Couldn't save Robin's languages. Try again.")).toBeVisible()
  })

  // Another tab can switch the session, and what the session has selected is then no longer Robin.
  it('shouldShowTheNextProfilesLanguagesAsItsOwnWhenTheSessionHasMovedOn', async () => {
    serveWatchingAsRobin({ managed: false })
    server.use(
      graphql.query('LanguageSettings', () =>
        HttpResponse.json({
          data: languageSettingsFixture({
            selectedId: PROFILE_ID,
            saved: preferences({ audioLanguages: ['FR'] }),
          }),
        }),
      ),
    )
    renderAppAt(LANGUAGES)

    expect(await screen.findByRole('heading', { level: 1, name: 'Your languages' })).toBeVisible()
    expect(await audioLanguages()).toEqual(['French'])
    expect(screen.queryByText("Robin's languages")).not.toBeInTheDocument()
  })
})

describe('language settings beside the profile menu', () => {
  it('shouldReadMeAndThePreferencesOnceWhenTheScreenOpens', async () => {
    serve()
    const reads = { me: 0, preferences: 0 }
    server.use(
      graphql.query('Me', () => {
        reads.me++
        return HttpResponse.json({ data: { me: ME } })
      }),
      graphql.query('LanguageSettings', () => {
        reads.preferences++
        return HttpResponse.json({
          data: languageSettingsFixture({ saved: preferences() }),
        })
      }),
    )
    renderAppAt(LANGUAGES)

    expect(await audioLanguages()).toEqual(['Japanese', 'English'])
    expect(await screen.findByRole('button', { name: /^Profile menu/ })).toBeVisible()
    await waitFor(() => expect(reads).toEqual({ me: 1, preferences: 1 }))
  })
})
