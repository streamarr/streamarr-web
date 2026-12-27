import { useApolloClient } from '@apollo/client/react'
import { act, screen, waitFor, within } from '@testing-library/react'
import type { UserEvent } from '@testing-library/user-event'
import { graphql, HttpResponse } from 'msw'
import { useEffect, useState } from 'react'
import { assert, describe, expect, it, vi } from 'vitest'
import type {
  Language,
  LanguagePreferenceFieldsFragment,
  SetLanguageOverrideInput,
} from '../graphql/generated/graphql'
import { answersThenHolds, heldAnswer, networkFailure } from '../test/graphqlResponses'
import {
  languagePreferenceFixture,
  pickMenuRow,
  profileLanguagesFixture,
  selectedProfileLanguages,
  serveLanguageTabs,
  titleBecomes,
} from '../test/languageFixtures'
import { renderWithProviders } from '../test/render'
import { server } from '../test/server'
import { LanguageTabs, type LanguageTabsItem } from './LanguageTabs'

const MOVIE: LanguageTabsItem = { kind: 'movie', id: 'm1' }
const SERIES: LanguageTabsItem = { kind: 'series', id: 's1' }
const SEASON: LanguageTabsItem = { kind: 'season', id: 'season-2' }

function movieBecomes(preference: LanguagePreferenceFieldsFragment) {
  return titleBecomes({ __typename: 'Movie', id: 'm1' }, preference)
}

async function tab(name: 'Default audio' | 'Subtitles') {
  return screen.findByRole('button', { name })
}

async function pick(user: UserEvent, tabName: 'Default audio' | 'Subtitles', option: string) {
  await user.click(await tab(tabName))
  await pickMenuRow(user, option)
}

function rowNames(): string[] {
  return within(screen.getByRole('menu'))
    .getAllByRole('menuitemradio')
    .map((row) => row.textContent ?? '')
}

function checkedRow(): string | undefined {
  return (
    within(screen.getByRole('menu'))
      .getAllByRole('menuitemradio')
      .find((row) => row.getAttribute('aria-checked') === 'true')?.textContent ?? undefined
  )
}

// jsdom lays nothing out. This lays the picker out as the stylesheets do: its top edge 16px under
// the 64px tabs, or its bottom edge 24px over them, and each row 41px down it and 38px high.
function layOutPicker({ tabsTop, screenHeight }: { tabsTop: number; screenHeight: number }) {
  const pinnedEdge = new Map([
    ['below', tabsTop + 64 + 16],
    ['above', tabsTop - 24],
  ])
  vi.stubGlobal('innerHeight', screenHeight)
  vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockReturnValue(41)
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(38)
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    if (this.matches('[role="menu"]')) {
      return menuBox(this)
    }
    if (this.matches('[role="menuitemradio"]')) {
      return rowBox(this)
    }
    return DOMRect.fromRect({ y: pinnedEdge.get(this.getAttribute('data-placement') ?? '') })
  })
}

// The menu and its rows are measured from the menu's top edge. The heading and the edges take 49px
// of the picker's height limit, and the menu gets the rest.
function menuBox(menu: Element): DOMRect {
  const limit = menu.parentElement?.style.maxHeight ?? ''
  return DOMRect.fromRect({ height: Math.max(Number.parseFloat(limit) - 49, 0) })
}

function rowBox(row: Element): DOMRect {
  const { menu, index } = placeInMenu(row)
  return DOMRect.fromRect({ y: 4 + index * 42 - menu.scrollTop, height: 38 })
}

function placeInMenu(row: Element): { menu: Element; index: number } {
  const menu = row.parentElement
  assert(menu, 'the row is in no menu')
  return { menu, index: Array.from(menu.children).indexOf(row) }
}

// jsdom scrolls nothing. This moves the menu down by the shortest way to the row's lower edge.
function scrollToRowsAsABrowserDoes() {
  vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) {
    const { menu } = placeInMenu(this)
    const hidden = this.getBoundingClientRect().bottom - menu.getBoundingClientRect().bottom
    menu.scrollTop += Math.max(hidden, 0)
  })
}

function menuRow(name: string): HTMLElement {
  const row = within(screen.getByRole('menu')).getByText(name, { exact: true }).closest('button')
  assert(row, `the menu has no row ${name}`)
  return row
}

function expectWholeRowInTheMenu(row: HTMLElement) {
  const { top, bottom } = row.getBoundingClientRect()
  expect(top).toBeGreaterThanOrEqual(0)
  expect(bottom).toBeLessThanOrEqual(screen.getByRole('menu').getBoundingClientRect().bottom)
}

function picker(): HTMLElement {
  const surface = screen.getByRole('menu').parentElement
  assert(surface, 'the menu has no picker around it')
  return surface
}

describe('LanguageTabs', () => {
  it('shouldShowEachValueAndWhereItComesFromWhenTheProfileDecidesThem', async () => {
    serveLanguageTabs()
    renderWithProviders(<LanguageTabs item={MOVIE} />)

    expect(await tab('Default audio')).toHaveAccessibleDescription('English · from Profile')
    expect(await tab('Subtitles')).toHaveAccessibleDescription('Forced only · from Profile')
  })

  it('shouldShowNoTabsWhenTheNextProfilesLanguagesCannotBeRead', async () => {
    serveLanguageTabs()
    let resetStore: (() => Promise<unknown>) | undefined
    function ObservedTabs() {
      const client = useApolloClient()
      useEffect(() => {
        resetStore = () => client.resetStore()
      }, [client])
      return <LanguageTabs item={MOVIE} />
    }
    renderWithProviders(<ObservedTabs />)
    await tab('Default audio')
    server.use(graphql.query('LanguageTabs', () => networkFailure()))

    await act(async () => {
      await resetStore?.().catch(() => undefined)
    })

    expect(await screen.findByText("Couldn't load the languages.")).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Default audio' })).not.toBeInTheDocument()
  })

  it('shouldHoldBothTabsWhileTheTitleIsReadAgainSoAnOlderAnswerCannotUndoAPick', async () => {
    const fromProfile = {
      movie: {
        __typename: 'Movie',
        id: 'm1',
        selectedProfileState: selectedProfileLanguages(languagePreferenceFixture()),
      },
      me: { __typename: 'Me', languagePreferences: profileLanguagesFixture() },
    }
    const reads = answersThenHolds(fromProfile, fromProfile)
    serveLanguageTabs({
      answer: movieBecomes(
        languagePreferenceFixture({ audioLanguages: ['JA', 'EN'], audioSource: 'TITLE' }),
      ),
    })
    server.use(graphql.query('LanguageTabs', reads.resolver))
    let show: ((shown: boolean) => void) | undefined
    function ShownTabs() {
      const [shown, setShown] = useState(true)
      useEffect(() => {
        show = setShown
      }, [])
      return shown ? <LanguageTabs item={MOVIE} /> : null
    }
    const { user } = renderWithProviders(<ShownTabs />)
    await tab('Default audio')
    act(() => show?.(false))
    act(() => show?.(true))
    await waitFor(() => expect(reads.calls).toBe(2))

    expect(await tab('Default audio')).toHaveAttribute('aria-disabled', 'true')
    await user.click(await tab('Default audio'))
    expect(screen.queryByRole('menu')).toBeNull()
    reads.release()
    await waitFor(async () =>
      expect(await tab('Default audio')).not.toHaveAttribute('aria-disabled'),
    )
    await pick(user, 'Default audio', 'Japanese')

    await waitFor(async () =>
      expect(await tab('Default audio')).toHaveAccessibleDescription('Japanese · set here'),
    )
  })

  it('shouldSayAValueIsSetHereWhenTheTitlesOwnOverrideDecidesIt', async () => {
    serveLanguageTabs({
      preference: languagePreferenceFixture({
        audioLanguages: ['JA', 'EN'],
        audioSource: 'TITLE',
        subtitleLanguage: 'EN',
        subtitleMode: 'ALWAYS',
        subtitleSource: 'TITLE',
      }),
    })
    renderWithProviders(<LanguageTabs item={MOVIE} />)

    expect(await tab('Default audio')).toHaveAccessibleDescription('Japanese · set here')
    expect(await tab('Subtitles')).toHaveAccessibleDescription('English · set here')
  })

  it('shouldSayEachFilePlaysItsDefaultWhenNoLevelNamesAnAudioLanguage', async () => {
    serveLanguageTabs({
      preference: languagePreferenceFixture({ audioLanguages: [] }),
      profile: profileLanguagesFixture({ audioLanguages: [] }),
    })
    const { user } = renderWithProviders(<LanguageTabs item={MOVIE} />)

    expect(await tab('Default audio')).toHaveAccessibleDescription('File default · from Profile')
    await user.click(await tab('Default audio'))
    expect(rowNames()[0]).toBe('From Profile · File default')
  })

  it('shouldNameASubtitleModeAndSourceNewerThanThisClientInGeneralWords', async () => {
    serveLanguageTabs({
      preference: languagePreferenceFixture({
        subtitleMode: '%future added value',
        subtitleSource: '%future added value',
      }),
    })
    renderWithProviders(<LanguageTabs item={MOVIE} />)

    expect(await tab('Subtitles')).toHaveAccessibleDescription('Other · from elsewhere')
  })

  it('shouldOfferTheCommonLanguagesAfterTheProfilesWhenAudioOpens', async () => {
    serveLanguageTabs({ profile: profileLanguagesFixture({ audioLanguages: ['JA', 'FR'] }) })
    const { user } = renderWithProviders(<LanguageTabs item={MOVIE} />)

    await user.click(await tab('Default audio'))

    expect(rowNames().slice(1, 5)).toEqual(['Japanese', 'French', 'English', 'Spanish'])
  })

  it('shouldDivideTheLeadingLanguagesFromTheRestWhenAudioOpens', async () => {
    serveLanguageTabs({ profile: profileLanguagesFixture({ audioLanguages: ['JA'] }) })
    const { user } = renderWithProviders(<LanguageTabs item={MOVIE} />)

    await user.click(await tab('Default audio'))

    const menu = screen.getByRole('menu')
    const divider = within(menu).getByRole('separator')
    const french = within(menu).getByRole('menuitemradio', { name: 'French' })
    const afterDivider = within(menu).getByRole('menuitemradio', { name: 'Abkhazian' })
    expect(french.compareDocumentPosition(divider)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    expect(divider.compareDocumentPosition(afterDivider)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    expect(rowNames().slice(1, 5)).toEqual(['Japanese', 'English', 'Spanish', 'French'])
  })

  it('shouldOfferTheWiderChoiceThenTheProfilesLanguagesThenEveryOtherWhenAudioOpens', async () => {
    serveLanguageTabs({ profile: profileLanguagesFixture({ audioLanguages: ['EN', 'FR'] }) })
    const { user } = renderWithProviders(<LanguageTabs item={MOVIE} />)

    await user.click(await tab('Default audio'))

    const rows = rowNames()
    expect(rows.slice(0, 3)).toEqual(['From Profile · English', 'English', 'French'])
    expect(rows.filter((row) => row === 'French')).toHaveLength(1)
    expect(rows).toContain('Japanese')
    expect(checkedRow()).toBe('From Profile · English')
  })

  it('shouldSetTheMoviesAudioLanguageAloneWhenTheViewerPicksOne', async () => {
    const state = serveLanguageTabs({
      answer: movieBecomes(
        languagePreferenceFixture({ audioLanguages: ['JA', 'EN'], audioSource: 'TITLE' }),
      ),
    })
    const { user } = renderWithProviders(<LanguageTabs item={MOVIE} />)

    await pick(user, 'Default audio', 'Japanese')

    await waitFor(() =>
      expect(state.inputs).toEqual<SetLanguageOverrideInput[]>([
        { itemId: 'm1', audioLanguage: 'JA' },
      ]),
    )
    await waitFor(async () =>
      expect(await tab('Default audio')).toHaveAccessibleDescription('Japanese · set here'),
    )
  })

  it.each([
    { tabName: 'Default audio', input: { audioLanguage: 'FR_CA' } },
    { tabName: 'Subtitles', input: { subtitleLanguage: 'FR_CA', subtitleMode: 'ALWAYS' } },
  ] as const)(
    'shouldSetAProfileLanguageNewerThanThisClientWhenTheViewerPicksItIn$tabName',
    async ({ tabName, input }) => {
      const state = serveLanguageTabs({
        profile: profileLanguagesFixture({ audioLanguages: ['FR_CA' as Language] }),
      })
      const { user } = renderWithProviders(<LanguageTabs item={MOVIE} />)

      await pick(user, tabName, 'Canadian French')

      await waitFor(() => expect(state.inputs).toEqual([{ itemId: 'm1', ...input }]))
    },
  )

  it('shouldClearOnlyTheAudioWhenTheViewerPicksTheWiderChoice', async () => {
    const state = serveLanguageTabs({
      preference: languagePreferenceFixture({ audioLanguages: ['JA', 'EN'], audioSource: 'TITLE' }),
      answer: movieBecomes(languagePreferenceFixture()),
    })
    const { user } = renderWithProviders(<LanguageTabs item={MOVIE} />)

    await user.click(await tab('Default audio'))
    expect(checkedRow()).toBe('Japanese')
    await pickMenuRow(user, 'From Profile · English')

    await waitFor(() => expect(state.inputs).toEqual([{ itemId: 'm1', audioLanguage: null }]))
    await waitFor(async () =>
      expect(await tab('Default audio')).toHaveAccessibleDescription('English · from Profile'),
    )
  })

  it('shouldTurnSubtitlesOnInALanguageWhenTheViewerPicksOne', async () => {
    const state = serveLanguageTabs({
      answer: movieBecomes(
        languagePreferenceFixture({
          subtitleLanguage: 'DE',
          subtitleMode: 'ALWAYS',
          subtitleSource: 'TITLE',
        }),
      ),
    })
    const { user } = renderWithProviders(<LanguageTabs item={MOVIE} />)

    await pick(user, 'Subtitles', 'German')

    await waitFor(() =>
      expect(state.inputs).toEqual([
        { itemId: 'm1', subtitleLanguage: 'DE', subtitleMode: 'ALWAYS' },
      ]),
    )
    await waitFor(async () =>
      expect(await tab('Subtitles')).toHaveAccessibleDescription('German · set here'),
    )
  })

  it.each([
    { option: 'Off', subtitleMode: 'OFF' },
    { option: 'Forced only', subtitleMode: 'FORCED' },
  ] as const)(
    'shouldSetTheSubtitleModeAloneWhenTheViewerPicks$option',
    async ({ option, subtitleMode }) => {
      const state = serveLanguageTabs({
        answer: movieBecomes(languagePreferenceFixture({ subtitleMode, subtitleSource: 'TITLE' })),
      })
      const { user } = renderWithProviders(<LanguageTabs item={MOVIE} />)

      await pick(user, 'Subtitles', option)

      await waitFor(() => expect(state.inputs).toEqual([{ itemId: 'm1', subtitleMode }]))
      await waitFor(async () =>
        expect(await tab('Subtitles')).toHaveAccessibleDescription(`${option} · set here`),
      )
    },
  )

  it('shouldClearTheSubtitleLanguageAndModeWhenTheViewerPicksTheWiderChoice', async () => {
    const state = serveLanguageTabs({
      preference: languagePreferenceFixture({ subtitleMode: 'OFF', subtitleSource: 'TITLE' }),
      answer: movieBecomes(languagePreferenceFixture()),
    })
    const { user } = renderWithProviders(<LanguageTabs item={MOVIE} />)

    await user.click(await tab('Subtitles'))
    expect(rowNames().slice(0, 3)).toEqual(['From Profile · Forced only', 'Off', 'Forced only'])
    expect(checkedRow()).toBe('Off')
    await pickMenuRow(user, 'From Profile · Forced only')

    await waitFor(() =>
      expect(state.inputs).toEqual([{ itemId: 'm1', subtitleLanguage: null, subtitleMode: null }]),
    )
    await waitFor(async () =>
      expect(await tab('Subtitles')).toHaveAccessibleDescription('Forced only · from Profile'),
    )
  })

  it('shouldSetTheSeriesOverrideAndOfferTheProfilesChoiceOnASeries', async () => {
    const state = serveLanguageTabs({
      profile: profileLanguagesFixture({ audioLanguages: ['DE'] }),
      answer: titleBecomes(
        { __typename: 'Series', id: 's1' },
        languagePreferenceFixture({ audioLanguages: ['JA', 'DE'], audioSource: 'SERIES' }),
      ),
    })
    const { user } = renderWithProviders(<LanguageTabs item={SERIES} />)

    await user.click(await tab('Default audio'))
    expect(rowNames()[0]).toBe('From Profile · German')
    await pickMenuRow(user, 'Japanese')

    await waitFor(() => expect(state.inputs).toEqual([{ itemId: 's1', audioLanguage: 'JA' }]))
    await waitFor(async () =>
      expect(await tab('Default audio')).toHaveAccessibleDescription('Japanese · set here'),
    )
  })

  it('shouldOfferTheSeriesChoiceAndSayWhereItComesFromOnASeason', async () => {
    const fromSeries = languagePreferenceFixture({ audioLanguages: ['JA'], audioSource: 'SERIES' })
    const state = serveLanguageTabs({
      preference: fromSeries,
      seriesPreference: fromSeries,
      answer: titleBecomes(
        { __typename: 'Season', id: 'season-2' },
        languagePreferenceFixture({ audioLanguages: ['EN', 'JA'], audioSource: 'SEASON' }),
      ),
    })
    const { user } = renderWithProviders(<LanguageTabs item={SEASON} />)

    expect(await tab('Default audio')).toHaveAccessibleDescription('Japanese · from series')
    await user.click(await tab('Default audio'))
    expect(rowNames()[0]).toBe('From series · Japanese')
    expect(checkedRow()).toBe('From series · Japanese')
    await pickMenuRow(user, 'English')

    await waitFor(() => expect(state.inputs).toEqual([{ itemId: 'season-2', audioLanguage: 'EN' }]))
    await waitFor(async () =>
      expect(await tab('Default audio')).toHaveAccessibleDescription('English · set here'),
    )
  })

  it('shouldOpenThePickerAboveItsTabWhenTheScreenEndsTooCloseUnderTheTabToShowARow', async () => {
    serveLanguageTabs()
    layOutPicker({ tabsTop: 580, screenHeight: 720 })
    const { user } = renderWithProviders(<LanguageTabs item={SERIES} />)

    await user.click(await tab('Default audio'))

    expect(picker()).toHaveAttribute('data-placement', 'above')
    expect(picker()).toHaveStyle({ maxHeight: '540px' })
  })

  it.each([
    { when: 'TheScreenShowsRowsUnderIt', tabsTop: 400, screenHeight: 900, limit: '404px' },
    { when: 'TheScreenLeavesNoMoreRoomOverIt', tabsTop: 20, screenHeight: 220, limit: '104px' },
  ])('shouldOpenThePickerBelowItsTabWhen$when', async ({ tabsTop, screenHeight, limit }) => {
    serveLanguageTabs()
    layOutPicker({ tabsTop, screenHeight })
    const { user } = renderWithProviders(<LanguageTabs item={SERIES} />)

    await user.click(await tab('Default audio'))

    expect(picker()).toHaveAttribute('data-placement', 'below')
    expect(picker()).toHaveStyle({ maxHeight: limit })
  })

  it('shouldShowTheWholeChosenRowWhenThePickerLacksLessHeightForItThanTheGapAtTheScreensEdge', async () => {
    serveLanguageTabs()
    layOutPicker({ tabsTop: 20, screenHeight: 200 })
    scrollToRowsAsABrowserDoes()
    const { user } = renderWithProviders(<LanguageTabs item={SERIES} />)

    await user.click(await tab('Default audio'))

    expect(picker()).toHaveStyle({ maxHeight: '87px' })
    expectWholeRowInTheMenu(menuRow('From Profile · English'))
  })

  it('shouldEndThePickerAtTheScreensEdgeWhenItLacksMoreHeightForItsChosenRowThanTheGapThere', async () => {
    serveLanguageTabs()
    layOutPicker({ tabsTop: 20, screenHeight: 180 })
    const { user } = renderWithProviders(<LanguageTabs item={SERIES} />)

    await user.click(await tab('Default audio'))

    expect(picker()).toHaveStyle({ maxHeight: '80px' })
  })

  it('shouldScrollToTheWholeChosenRowWhenThePickerOpensWithPartOfItInSight', async () => {
    serveLanguageTabs({
      preference: languagePreferenceFixture({ audioLanguages: ['EN'], audioSource: 'TITLE' }),
    })
    layOutPicker({ tabsTop: 20, screenHeight: 230 })
    scrollToRowsAsABrowserDoes()
    const { user } = renderWithProviders(<LanguageTabs item={MOVIE} />)

    await user.click(await tab('Default audio'))

    const chosen = menuRow('English')
    expect(chosen).toHaveFocus()
    expectWholeRowInTheMenu(chosen)
  })

  // Safari centers such a row when it takes the focus.
  it('shouldLeaveTheScrollToTheBrowserWhenThePickerOpensWithItsChosenRowOutOfSight', async () => {
    serveLanguageTabs({
      preference: languagePreferenceFixture({ audioLanguages: ['JA'], audioSource: 'TITLE' }),
    })
    layOutPicker({ tabsTop: 20, screenHeight: 230 })
    scrollToRowsAsABrowserDoes()
    const { user } = renderWithProviders(<LanguageTabs item={MOVIE} />)

    await user.click(await tab('Default audio'))

    expect(menuRow('Japanese')).toHaveFocus()
    expect(screen.getByRole('menu').scrollTop).toBe(0)
  })

  it('shouldHoldBothTabsUntilTheServerAnswersAnOverride', async () => {
    serveLanguageTabs()
    const answer = heldAnswer({
      setLanguageOverride: movieBecomes(
        languagePreferenceFixture({ audioLanguages: ['JA', 'EN'], audioSource: 'TITLE' }),
      )(),
    })
    server.use(graphql.mutation('SetLanguageOverride', answer.answer))
    const { user } = renderWithProviders(<LanguageTabs item={MOVIE} />)

    await pick(user, 'Default audio', 'Japanese')

    expect(await tab('Default audio')).toHaveFocus()
    expect(await tab('Default audio')).toHaveAttribute('aria-disabled', 'true')
    await user.click(await tab('Subtitles'))
    expect(screen.queryByRole('menu')).toBeNull()
    answer.release()
    await waitFor(async () => expect(await tab('Subtitles')).not.toHaveAttribute('aria-disabled'))
    expect(await tab('Default audio')).toHaveAccessibleDescription('Japanese · set here')
  })

  it('shouldShowTheServersWordsWhenItRefusesTheOverride', async () => {
    serveLanguageTabs({
      answer: () => ({
        item: null,
        userErrors: [{ __typename: 'ItemNotFoundError', message: 'No movie has that ID.' }],
      }),
    })
    const { user } = renderWithProviders(<LanguageTabs item={MOVIE} />)

    await pick(user, 'Default audio', 'Japanese')

    expect(await screen.findByRole('alert')).toHaveTextContent('No movie has that ID.')
    expect(await tab('Default audio')).toHaveAccessibleDescription('English · from Profile')
  })

  it('shouldSayTheChangeWasNotSavedWhenTheRequestFails', async () => {
    serveLanguageTabs()
    server.use(graphql.mutation('SetLanguageOverride', () => networkFailure()))
    const { user } = renderWithProviders(<LanguageTabs item={MOVIE} />)

    await pick(user, 'Default audio', 'Japanese')

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't save the language. Try again.",
    )
  })

  it('shouldShowTheServersWordsWhenTheOverrideFailsWithThem', async () => {
    serveLanguageTabs()
    server.use(
      graphql.mutation('SetLanguageOverride', () =>
        HttpResponse.json({
          errors: [{ message: 'Profile storage is offline.', extensions: { code: 'UNAVAILABLE' } }],
        }),
      ),
    )
    const { user } = renderWithProviders(<LanguageTabs item={MOVIE} />)

    await pick(user, 'Default audio', 'Japanese')

    expect(await screen.findByRole('alert')).toHaveTextContent('Profile storage is offline.')
    expect(await tab('Default audio')).toHaveAccessibleDescription('English · from Profile')
  })

  it('shouldShowASavesFailureOnlyOnItsOwnTitleWhenTheViewerMovesToAnother', async () => {
    serveLanguageTabs()
    server.use(graphql.mutation('SetLanguageOverride', () => networkFailure()))
    let showSeason: ((id: string) => void) | undefined
    function SeasonTabs() {
      const [id, setId] = useState('season-1')
      useEffect(() => {
        showSeason = setId
      }, [])
      return <LanguageTabs item={{ kind: 'season', id }} />
    }
    const { user } = renderWithProviders(<SeasonTabs />)
    await tab('Default audio')
    act(() => showSeason?.('season-2'))
    await waitFor(async () =>
      expect(await tab('Default audio')).not.toHaveAttribute('aria-disabled'),
    )
    await pick(user, 'Default audio', 'Japanese')
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't save the language.")

    act(() => showSeason?.('season-1'))

    expect(await tab('Default audio')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('shouldOfferRetryWhenTheTabsCannotLoad', async () => {
    const state = serveLanguageTabs()
    server.use(graphql.query('LanguageTabs', () => networkFailure(), { once: true }))
    const { user } = renderWithProviders(<LanguageTabs item={MOVIE} />)

    await user.click(await screen.findByRole('button', { name: 'Retry' }))

    expect(await tab('Default audio')).toHaveAccessibleDescription('English · from Profile')
    expect(state.reads).toBe(1)
  })

  it('shouldShowNoTabsWhenNoProfileIsSelected', async () => {
    serveLanguageTabs()
    server.use(
      graphql.query('LanguageTabs', () =>
        HttpResponse.json({
          data: {
            movie: {
              __typename: 'Movie',
              id: 'm1',
              selectedProfileState: selectedProfileLanguages(languagePreferenceFixture()),
            },
            me: { __typename: 'Me', languagePreferences: null },
          },
        }),
      ),
    )
    renderWithProviders(<LanguageTabs item={MOVIE} />)

    await waitFor(() =>
      expect(screen.queryByRole('status', { name: 'Loading the languages' })).toBeNull(),
    )
    expect(screen.queryByRole('button', { name: 'Default audio' })).toBeNull()
  })

  it('shouldShowNoTabsWhenTheTitleHasNoSelectedProfileState', async () => {
    serveLanguageTabs()
    server.use(
      graphql.query('LanguageTabs', () =>
        HttpResponse.json({
          data: {
            movie: { __typename: 'Movie', id: 'm1', selectedProfileState: null },
            me: { __typename: 'Me', languagePreferences: profileLanguagesFixture() },
          },
        }),
      ),
    )
    renderWithProviders(
      <>
        <LanguageTabs item={MOVIE} />
        <p>Beside the tabs</p>
      </>,
    )

    await waitFor(() =>
      expect(screen.queryByRole('status', { name: 'Loading the languages' })).toBeNull(),
    )
    expect(screen.queryByRole('button', { name: 'Default audio' })).toBeNull()
    expect(screen.getByText('Beside the tabs')).toBeInTheDocument()
  })

  it('shouldShowNoTabsWhenTheSeasonsSeriesHasNoSelectedProfileState', async () => {
    serveLanguageTabs()
    server.use(
      graphql.query('LanguageTabs', () =>
        HttpResponse.json({
          data: {
            season: {
              __typename: 'Season',
              id: 'season-2',
              selectedProfileState: selectedProfileLanguages(languagePreferenceFixture()),
              series: { __typename: 'Series', id: 'series-1', selectedProfileState: null },
            },
            me: { __typename: 'Me', languagePreferences: profileLanguagesFixture() },
          },
        }),
      ),
    )
    renderWithProviders(
      <>
        <LanguageTabs item={SEASON} />
        <p>Beside the tabs</p>
      </>,
    )

    await waitFor(() =>
      expect(screen.queryByRole('status', { name: 'Loading the languages' })).toBeNull(),
    )
    expect(screen.queryByRole('button', { name: 'Default audio' })).toBeNull()
    expect(screen.getByText('Beside the tabs')).toBeInTheDocument()
  })
})
