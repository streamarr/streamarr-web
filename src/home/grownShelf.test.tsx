import { act, screen, waitFor } from '@testing-library/react'
import { graphql } from 'msw'
import { describe, expect, it, vi } from 'vitest'
import { watchingMovie } from '../test/continueWatchingFixtures'
import { deferred } from '../test/deferred'
import { networkFailure, refusedWith } from '../test/graphqlResponses'
import { SOCKET_RECONNECT_DEADLINE_MS } from '../test/graphqlSocket'
import {
  failAt,
  film,
  FILMS,
  goBack,
  goTo,
  isLive,
  openHome,
  playback,
  publish,
  publishDeletion,
  refuse,
  refuseAt,
  series,
  serveHome,
  shelf,
  SHOWS,
  type ServedHome,
} from '../test/homeServer'
import { movieTarget } from '../test/recentlyAddedFixtures'
import { selectedProfileState, stoppedAt } from '../test/selectedProfileStateFixture'
import { server } from '../test/server'

type State = ReturnType<typeof selectedProfileState>
type Shelves = NonNullable<Parameters<typeof serveHome>[0]>

/** Films named by their age, the newest first. Film 7 ends a shelf that grew. */
function films({ newest, oldest = 1, film7 }: { newest: number; oldest?: number; film7?: State }) {
  return Array.from({ length: newest - oldest + 1 }, (_, index) => {
    const id = `Film ${newest - index}`
    const watched = id === 'Film 7' && film7 && { selectedProfileState: film7 }
    return film({
      id,
      day: newest - index,
      target: movieTarget({ id, title: id, ...watched }),
    })
  })
}

const titles = (range: Parameters<typeof films>[0]) => films(range).map(({ node }) => node.id)

/** Sets the state of Film 7 in both lists of the server. */
function watchFilm7(home: ServedHome, newest: number, film7: State) {
  home.shelves.set(FILMS.id, films({ newest, film7 }))
  home.watching = [
    { ...watchingMovie({ id: 'Film 7', orderKey: null }), selectedProfileState: film7 },
  ]
}

/** Opens Home on the first page of 24 films. Newer ones then arrive while it is live. */
async function openGrownHome({
  arrivals = 6,
  film7,
  shows,
}: { arrivals?: number; film7?: State } & Pick<Shelves, 'shows'> = {}) {
  const home = serveHome({ films: films({ newest: 24 }), shows })
  if (film7) watchFilm7(home, 24, film7)
  const rendered = await openHome(home)
  expect(shelf('Films')).toEqual(titles({ newest: 24, oldest: 7 }))
  const newest = 24 + arrivals
  home.shelves.set(FILMS.id, films({ newest }))
  for (const edge of films({ newest, oldest: 25 })) publish(home, FILMS.id, edge.node.id, edge)
  await waitFor(() => expect(shelf('Films')).toEqual(titles({ newest, oldest: 7 })))
  return { home, ...rendered }
}

// A name ends here, or `Film 1` would also find `Film 10`.
const card = (name: string) => screen.getByRole('link', { name: new RegExp(`${name}\\b`) })

/** Holds back the answer to every page past the first one of a shelf. */
function holdTheNextPage() {
  const asked = deferred()
  const answer = deferred()
  // This handler returns no answer, so the one that `serveHome` gives follows it.
  server.use(
    graphql.query('RecentlyAddedPage', async () => {
      asked.resolve()
      await answer.promise
    }),
  )
  return { asked: asked.promise, release: answer.resolve }
}

function returnToTheTab() {
  const visibility = vi.spyOn(document, 'visibilityState', 'get')
  act(() => {
    for (const state of ['hidden', 'visible'] as const) {
      visibility.mockReturnValue(state)
      document.dispatchEvent(new Event('visibilitychange'))
    }
  })
  visibility.mockRestore()
}

function closeSocket(home: ServedHome) {
  act(() => home.socket.closeAll(1001))
}

/** Waits for the answer to a read that began after this title was watched. */
async function showWatched(title: string) {
  await screen.findByRole(
    'link',
    { name: new RegExp(title) },
    { timeout: SOCKET_RECONNECT_DEADLINE_MS },
  )
}

describe('a Recently added shelf that grew past its first page', () => {
  it.each([
    ['TheTabReturns', returnToTheTab],
    ['TheSocketConnectsAgain', closeSocket],
  ])('shouldKeepEveryCardWhen%s', async (_cause, recover) => {
    const { home } = await openGrownHome()
    home.watching = [watchingMovie({ id: 'Watched', orderKey: null })]

    recover(home)

    await showWatched('Watched')
    expect(shelf('Films')).toEqual(titles({ newest: 30, oldest: 7 }))
  })

  it('shouldReadPastTheFirstPageOnlyForTheShelfThatGrew', async () => {
    const { home } = await openGrownHome()
    const shows = Array.from({ length: 24 }, (_, index) =>
      series({ id: `Series ${index + 1}`, day: 24 - index }),
    )
    home.shelves.set(SHOWS.id, shows)
    home.watching = [watchingMovie({ id: 'Watched', orderKey: null })]

    returnToTheTab()

    await showWatched('Watched')
    expect(shelf('TV')).toEqual(shows.slice(0, 18).map(({ node }) => node.id))
    expect(home.pages).toEqual([{ libraryId: FILMS.id, first: 6 }])
  })

  it('shouldKeepItsLastCardWhenFilmsArrivedUnseen', async () => {
    const { home } = await openGrownHome()
    home.shelves.set(FILMS.id, films({ newest: 33 }))

    returnToTheTab()

    await screen.findByRole('link', { name: /Film 33/ })
    expect(shelf('Films')).toEqual(titles({ newest: 33, oldest: 7 }))
  })

  it('shouldReadALongShelfInPagesOfAtMostAHundred', async () => {
    const { home } = await openGrownHome({ arrivals: 130 })
    home.watching = [watchingMovie({ id: 'Watched', orderKey: null })]

    returnToTheTab()

    await showWatched('Watched')
    expect(shelf('Films')).toEqual(titles({ newest: 154, oldest: 7 }))
    expect(home.pages.map(({ first }) => first)).toEqual([100, 30])
  })

  it('shouldReachItsLastCardInFewReadsWhenManyFilmsArrivedUnseen', async () => {
    const home = serveHome({ films: films({ newest: 2 }) })
    await openHome(home)
    home.shelves.set(FILMS.id, films({ newest: 152 }))

    returnToTheTab()

    await screen.findByRole('link', { name: /Film 152/ })
    expect(shelf('Films')).toEqual(titles({ newest: 152 }))
    expect(home.pages.length).toBeLessThanOrEqual(5)
  })

  it('shouldShortenToWhatTheServerStillHasAndMoveFocusToTheLastCard', async () => {
    const { home } = await openGrownHome()
    act(() => card('Film 7').focus())
    home.shelves.set(FILMS.id, films({ newest: 30, oldest: 12 }))

    returnToTheTab()

    await waitFor(() => expect(shelf('Films')).toEqual(titles({ newest: 30, oldest: 12 })))
    expect(card('Film 12')).toHaveFocus()
    expect(home.pages).toHaveLength(1)
  })

  it('shouldMoveFocusOnlyFromACardThatIsGone', async () => {
    const { home } = await openGrownHome()
    act(() => card('Film 9').focus())
    const focused = document.activeElement
    const left = films({ newest: 30 }).filter(({ node }) => node.id !== 'Film 8')
    home.shelves.set(FILMS.id, left)

    returnToTheTab()

    await waitFor(() => expect(shelf('Films')).not.toContain('Film 8'))
    expect(document.activeElement).toBe(focused)

    home.shelves.set(
      FILMS.id,
      left.filter(({ node }) => node.id !== 'Film 9'),
    )
    returnToTheTab()
    await waitFor(() => expect(shelf('Films')).not.toContain('Film 9'))
    expect(card('Film 7')).toHaveFocus()
  })

  it('shouldShowTheFirstPageOnlyTogetherWithTheRest', async () => {
    const { home } = await openGrownHome()
    const page = holdTheNextPage()
    home.shelves.set(FILMS.id, films({ newest: 31 }))

    returnToTheTab()

    await act(() => page.asked)
    expect(shelf('Films')).toEqual(titles({ newest: 30, oldest: 7 }))
    page.release()
    await waitFor(() => expect(shelf('Films')).toEqual(titles({ newest: 31, oldest: 7 })))
  })

  it('shouldShowTheRestOfHomeBeforeALaterPageArrives', async () => {
    const { home } = await openGrownHome({ shows: [series({ id: 'Pilot' })] })
    const page = holdTheNextPage()
    home.shelves.set(FILMS.id, films({ newest: 31 }))
    home.shelves.set(SHOWS.id, [series({ id: 'Finale' })])
    home.watching = [watchingMovie({ id: 'Watched', orderKey: null })]

    returnToTheTab()

    await waitFor(() => expect(shelf('TV')).toEqual(['Finale']))
    expect(screen.getByRole('heading', { level: 1, name: 'Watched' })).toBeVisible()
    expect(shelf('Films')).toEqual(titles({ newest: 30, oldest: 7 }))
    page.release()
    await waitFor(() => expect(shelf('Films')).toEqual(titles({ newest: 31, oldest: 7 })))
  })

  it('shouldRemoveAShelfThatEmptiedBeforeALaterPageArrives', async () => {
    const { home } = await openGrownHome({ shows: [series({ id: 'Pilot' })] })
    const page = holdTheNextPage()
    home.shelves.set(SHOWS.id, [])

    returnToTheTab()
    await act(() => page.asked)

    await waitFor(() => expect(shelf('TV')).toEqual([]))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(shelf('Films')).toEqual(titles({ newest: 30, oldest: 7 }))
  })

  describe('while its later page is out and the server refuses another shelf', () => {
    const refusal = 'TV is no longer shared with you.'

    async function openRefusedHome() {
      const opened = await openGrownHome({ shows: [series({ id: 'Pilot', day: 31 })] })
      expect(screen.getByRole('heading', { level: 1, name: 'Pilot' })).toBeVisible()
      const page = holdTheNextPage()
      opened.home.failing = refuseAt(['libraries', 1, 'recentlyAdded'], refusal)
      returnToTheTab()
      await act(() => page.asked)
      return { ...opened, page }
    }

    it('shouldHideTheRefusedShelfAndItsBillboard', async () => {
      const { page } = await openRefusedHome()

      expect(await screen.findByText(refusal)).toBeVisible()
      expect(shelf('TV')).toEqual([])
      expect(screen.getByRole('heading', { level: 1, name: 'Film 30' })).toBeVisible()
      page.release()
    })

    it('shouldTakeTheRefusedShelfBackOnRetry', async () => {
      const { home, user, page } = await openRefusedHome()
      home.failing = null

      await user.click(await screen.findByRole('button', { name: 'Retry' }))

      await waitFor(() => expect(shelf('TV')).toEqual(['Pilot']))
      expect(screen.queryByText(refusal)).not.toBeInTheDocument()
      home.shelves.set(FILMS.id, films({ newest: 30, oldest: 8 }))
      page.release()
      await waitFor(() => expect(shelf('Films')).toEqual(titles({ newest: 30, oldest: 8 })))
      expect(shelf('TV')).toEqual(['Pilot'])
    })

    it('shouldKeepItHiddenAfterTheViewerLeavesAndTheNextReadFails', async () => {
      const { home, router, page } = await openRefusedHome()
      await goTo(router, '/movie/March')
      await screen.findByRole('heading', { level: 1, name: 'March' })
      page.release()
      home.failing = null
      let failed = false
      server.use(
        graphql.query('Home', () => {
          failed = true
          return networkFailure()
        }),
      )

      await goBack(router)

      await waitFor(() => expect(failed).toBe(true))
      expect(shelf('TV')).toEqual([])
      expect(shelf('Films')).toEqual(titles({ newest: 30, oldest: 7 }))
    })
  })

  it('shouldTakeArrivalsFromItsFrontToItsLastCardAfterAReadInPages', async () => {
    const { home } = await openGrownHome()
    home.watching = [watchingMovie({ id: 'Watched', orderKey: null })]
    returnToTheTab()
    await showWatched('Watched')

    publish(home, FILMS.id, 'Past the end', film({ id: 'Past the end', day: 6 }))
    publish(
      home,
      FILMS.id,
      'Near the end',
      film({ id: 'Near the end', addedAt: '2026-08-07T18:00:00Z' }),
    )
    publish(home, FILMS.id, 'Film 31', film({ id: 'Film 31', day: 31 }))

    await waitFor(() => expect(shelf('Films')[0]).toBe('Film 31'))
    expect(shelf('Films').slice(-3)).toEqual(['Film 8', 'Near the end', 'Film 7'])
    expect(shelf('Films')).toHaveLength(26)
  })

  it('shouldNotGrowWhenAReadFollowsATitleThatFailedAndThenArrived', async () => {
    const home = serveHome({ films: films({ newest: 24 }) })
    const last = ['libraries', 0, 'recentlyAdded', 'edges', 17, 'node']
    home.failing = failAt(last, 'addedAt')
    await openHome(home)
    home.failing = null
    expect(shelf('Films')).toEqual(titles({ newest: 24, oldest: 8 }))
    home.shelves.set(FILMS.id, films({ newest: 25 }))
    for (const day of [7, 25])
      publish(home, FILMS.id, `Film ${day}`, film({ id: `Film ${day}`, day }))
    await waitFor(() => expect(shelf('Films')).toEqual(titles({ newest: 25, oldest: 7 })))
    home.watching = [watchingMovie({ id: 'Watched', orderKey: null })]

    returnToTheTab()

    await showWatched('Watched')
    expect(shelf('Films')).toEqual(titles({ newest: 25, oldest: 7 }))
  })

  it('shouldShowAFilmOnceWhenItMovesBetweenTwoPages', async () => {
    const { home } = await openGrownHome()
    const page = holdTheNextPage()
    home.watching = [watchingMovie({ id: 'Watched', orderKey: null })]
    returnToTheTab()
    await act(() => page.asked)

    // The first page already brought this film from its place at the front.
    home.shelves.set(FILMS.id, [
      ...films({ newest: 29, oldest: 10 }),
      film({ id: 'Film 30', addedAt: '2026-08-09T18:00:00Z' }),
      ...films({ newest: 9 }),
    ])
    page.release()

    await showWatched('Watched')
    expect(shelf('Films')).toEqual(titles({ newest: 30, oldest: 7 }))
  })

  it('shouldStayAsItWasWhenALaterPageFailsWhileOtherShelvesRefresh', async () => {
    const { home, router } = await openGrownHome()
    home.shelves.set(FILMS.id, films({ newest: 31 }))
    home.shelves.set(SHOWS.id, [series({ id: 'Pilot' })])
    server.use(graphql.query('RecentlyAddedPage', networkFailure, { once: true }))

    returnToTheTab()

    await waitFor(() => expect(shelf('TV')).toEqual(['Pilot']))
    expect(shelf('Films')).toEqual(titles({ newest: 30, oldest: 7 }))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    // The shelf is still behind, so the next visit reads again.
    await goTo(router, '/movie/March')
    await screen.findByRole('heading', { level: 1, name: 'March' })
    await goBack(router)
    await waitFor(() => expect(shelf('Films')).toEqual(titles({ newest: 31, oldest: 7 })))
  })

  it('shouldHideOnlyThisShelfWhenTheServerRefusesALaterPage', async () => {
    const { home } = await openGrownHome()
    home.shelves.set(SHOWS.id, [series({ id: 'Pilot' })])
    const refusal = 'Films is no longer shared with you.'
    server.use(graphql.query('RecentlyAddedPage', () => refusedWith(refusal), { once: true }))

    returnToTheTab()

    expect(await screen.findByText(refusal)).toBeVisible()
    expect(shelf('Films')).toEqual([])
    expect(shelf('TV')).toEqual(['Pilot'])
  })

  it('shouldStayHiddenWhenItsSubscriptionIsRefusedBeforeALaterPageArrives', async () => {
    const { home } = await openGrownHome()
    home.shelves.set(SHOWS.id, [series({ id: 'Pilot' })])
    const page = holdTheNextPage()
    returnToTheTab()
    await act(() => page.asked)

    refuse(home, FILMS.id, 'Films is no longer shared with you.')
    page.release()

    await waitFor(() => expect(shelf('TV')).toEqual(['Pilot']))
    expect(shelf('Films')).toEqual([])
    expect(screen.getByText('Films is no longer shared with you.')).toBeVisible()
  })

  it('shouldKeepATitleThatFailsInALaterPage', async () => {
    const { home } = await openGrownHome()
    home.shelves.set(FILMS.id, films({ newest: 31 }))
    home.failing = failAt(['library', 'recentlyAdded', 'edges', 0, 'node', 'target'], 'files')

    returnToTheTab()

    await waitFor(() => expect(shelf('Films')).toEqual(titles({ newest: 31, oldest: 7 })))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shouldKeepThePositionFromContinueWatchingWhenALaterPageFailsToReadIt', async () => {
    const { home } = await openGrownHome()
    home.watching = [watchingMovie({ id: 'Film 7', orderKey: null })]
    const film7 = ['library', 'recentlyAdded', 'edges', 5, 'node', 'target']
    home.failing = failAt([...film7, 'selectedProfileState'], 'watchState', 'watchStatus')

    returnToTheTab()

    await screen.findByRole('heading', { name: 'Continue watching' })
    const links = screen.getAllByRole('link').map((link) => link.getAttribute('href'))
    const resumed = '/play/file-3?movie=Film+7&position=600'
    expect(links.filter((href) => href?.startsWith('/play'))).toEqual([resumed, resumed])
  })

  const watchingState = ['continueWatching', 'edges', 0, 'node', 'selectedProfileState']
  const pageState = [
    ...['library', 'recentlyAdded', 'edges', 4, 'node', 'target'],
    'selectedProfileState',
  ]
  it.each([
    ['InALaterPageOnly', () => [], refuseAt(pageState, 'Refused.')],
    [
      'InALaterPageAfterTheFirstAnswerLostIt',
      failAt(watchingState, 'watchState', 'watchStatus'),
      refuseAt(pageState, 'Refused.'),
    ],
    [
      'InTheFirstAnswerAndALaterPageLosesIt',
      refuseAt(watchingState, 'Refused.'),
      failAt(pageState, 'watchState', 'watchStatus'),
    ],
  ])('shouldForgetAPositionThatTheServerRefuses%s', async (_order, first, later) => {
    const { home } = await openGrownHome({ film7: stoppedAt(600) })
    watchFilm7(home, 30, stoppedAt(900))
    // Film 8 has left the server, which shows once the later page has come.
    home.shelves.set(FILMS.id, home.shelves.get(FILMS.id)!.toSpliced(-8, 1))
    home.failing = (answer) => [...first(answer), ...later(answer)]

    returnToTheTab()

    await waitFor(() => expect(shelf('Films')).not.toContain('Film 8'))
    expect(playback()).toEqual({ starts: ['the start', 'the start'], badge: null })
  })

  it('shouldNotBringBackAFilmThatWasDeletedBeforeALaterPageArrived', async () => {
    const { home } = await openGrownHome()
    const page = holdTheNextPage()
    returnToTheTab()
    await act(() => page.asked)

    act(() => publishDeletion(home, FILMS.id, { itemId: 'Film 20', kind: 'MOVIE' }))
    await waitFor(() => expect(shelf('Films')).not.toContain('Film 20'))
    home.shelves.set(FILMS.id, films({ newest: 30, oldest: 8 }))
    page.release()

    await waitFor(() => expect(shelf('Films')).not.toContain('Film 7'))
    expect(shelf('Films')).not.toContain('Film 20')
  })

  it('shouldReadALibraryThatIsAddedBeforeALaterPageArrives', async () => {
    const { home } = await openGrownHome()
    const page = holdTheNextPage()
    returnToTheTab()
    await act(() => page.asked)
    const extras = { id: 'extras', name: 'Extras', type: 'MOVIE' as const }
    home.libraries = [FILMS, SHOWS, extras]
    home.shelves.set(extras.id, [film({ id: 'April' })])

    act(() =>
      home.socket.publish('LibraryAdded', {
        data: { libraryAdded: { __typename: 'Library', ...extras, backend: 'LOCAL' } },
      }),
    )

    await waitFor(() => expect(shelf('Extras')).toEqual(['April']))
    page.release()
  })

  it('shouldShowNothingFromTheLastProfileWhenALaterPageArrivesAfterASwitch', async () => {
    const { home, router, apolloClient } = await openGrownHome({ film7: stoppedAt(600) })
    const page = holdTheNextPage()
    returnToTheTab()
    await act(() => page.asked)
    home.profile = 'sam'
    home.watching = []
    home.shelves.set(FILMS.id, films({ newest: 7 }))

    act(() => {
      router.options.context.subscriptions.replaceSocket()
      void apolloClient.resetStore()
    })
    await waitFor(() => expect(shelf('Films')).toEqual(titles({ newest: 7 })))
    await waitFor(() => expect(isLive(home, FILMS.id)).toBe(true))
    page.release()
    publish(home, FILMS.id, 'Film 8', film({ id: 'Film 8', day: 8 }))

    await waitFor(() => expect(shelf('Films')).toEqual(titles({ newest: 8 })))
    expect(playback()).toEqual({ starts: ['the start'], badge: null })
  })

  it('shouldNotTakeALaterPageThatArrivesAfterTheViewerLeft', async () => {
    const { home, router } = await openGrownHome()
    home.shelves.set(FILMS.id, films({ newest: 31 }))
    home.shelves.set(SHOWS.id, [series({ id: 'Pilot' })])
    const page = holdTheNextPage()
    returnToTheTab()
    await act(() => page.asked)

    await goTo(router, '/movie/March')
    await screen.findByRole('heading', { level: 1, name: 'March' })
    page.release()
    await waitFor(() => expect(home.pages).toHaveLength(1))
    home.held = new Promise(() => {})
    await goBack(router)

    // Home reads again. Until that answer, a shelf that waited for its page is as it was.
    await waitFor(() => expect(home.reads).toBe(4))
    expect(shelf('Films')).toEqual(titles({ newest: 30, oldest: 7 }))
    expect(shelf('TV')).toEqual(['Pilot'])
  })
})

const NEW = { starts: ['900', '900'], badge: '15' }
const NONE = { starts: ['the start', 'the start'], badge: null }

describe.each([
  { brings: 'a new position', before: stoppedAt(600), after: stoppedAt(900), shown: NEW },
  { brings: 'a first position', before: undefined, after: stoppedAt(900), shown: NEW },
  {
    brings: 'a cleared position',
    before: stoppedAt(600),
    after: selectedProfileState(),
    shown: NONE,
  },
])('Continue watching with $brings', ({ before, after, shown }) => {
  it.each([
    ['ALaterPageFails', 30, failAt(['library', 'recentlyAdded'])],
    [
      'ALaterPageLosesTheTitle',
      30,
      failAt(['library', 'recentlyAdded', 'edges', 5, 'node', 'target'], 'files'),
    ],
    ['TheFirstPageFails', 30, failAt(['libraries', 0, 'recentlyAdded'])],
    // The newer films left the server, so the title is on the first page again.
    [
      'TheFirstPageLosesTheTitle',
      24,
      failAt(['libraries', 0, 'recentlyAdded', 'edges', 17, 'node', 'target'], 'files'),
    ],
  ])('shouldKeepItWhen%s', async (_failure, newest, failing) => {
    const { home } = await openGrownHome({ film7: before })
    watchFilm7(home, newest, after)
    home.shelves.set(SHOWS.id, [series({ id: 'Pilot' })])
    home.failing = failing

    returnToTheTab()

    await waitFor(() => expect(shelf('TV')).toEqual(['Pilot']))
    expect(shelf('Films')).toEqual(titles({ newest, oldest: 7 }))
    expect(playback()).toEqual(shown)
  })
})
