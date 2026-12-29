import { act, screen, waitFor, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { graphql, HttpResponse } from 'msw'
import { describe, expect, it } from 'vitest'
import { removedFromList } from '../test/removedFromList'
import { watchingEpisode, watchingMovie } from '../test/continueWatchingFixtures'
import { deferred } from '../test/deferred'
import { comeBackOnline, networkFailure } from '../test/graphqlResponses'
import { SOCKET_RECONNECT_DEADLINE_MS } from '../test/graphqlSocket'
import {
  addLibraries,
  failAt,
  film,
  FILMS,
  goBack,
  goTo,
  isLive,
  openHome,
  publish,
  publishDeletion,
  refuse,
  series,
  serveHome,
  shelf,
  SHOWS,
  type ServedHome,
} from '../test/homeServer'
import {
  addedOn,
  episodeItem,
  movieItem,
  recentlyAddedChange,
  recentlyAddedEdge,
  seasonItem,
  seriesItem,
  type ArrivedItem,
} from '../test/recentlyAddedFixtures'
import { renderAppAt } from '../test/render'
import { server } from '../test/server'
import { ROBIN, serveSettingsProfiles } from '../test/settingsProfiles'
import { shareRequestsData } from '../test/shareRequestFixtures'

describe('live Recently added shelves', () => {
  it('shouldPutAnArrivalInItsPlaceWithoutReadingHomeAgain', async () => {
    const home = serveHome({
      films: [film({ id: 'March', day: 20 }), film({ id: 'April', day: 10 })],
    })
    await openHome(home)

    publish(home, FILMS.id, film({ id: 'May', day: 15 }))

    await waitFor(() => expect(shelf('Films')).toEqual(['March', 'May', 'April']))
    expect(home.reads).toBe(2)
  })

  it('shouldOrderMediaOfTheSameTimeByTheKeyOfTheServer', async () => {
    const home = serveHome({ films: [film({ id: 'March', orderKey: 'k2' })] })
    await openHome(home)

    publish(home, FILMS.id, film({ id: 'April', orderKey: 'k3' }))
    publish(home, FILMS.id, film({ id: 'May', orderKey: 'k1' }))

    await waitFor(() => expect(shelf('Films')).toEqual(['May', 'March', 'April']))
  })

  it('shouldFollowOneSeriesThroughItsItemsAndBackToAnOlderGroup', async () => {
    const series = { id: 'line', title: 'Northern Line' }
    const steps = [
      { item: seasonItem({ series }), episodeCount: 2, addedAt: '2026-08-10T00:00:00Z' },
      { item: seriesItem(series), episodeCount: 3, addedAt: '2026-08-11T00:00:00Z' },
      {
        item: episodeItem({ season: { series } }),
        episodeCount: 1,
        addedAt: '2026-08-21T00:00:00Z',
      },
      { item: seriesItem(series), episodeCount: 3, addedAt: '2026-08-11T00:00:00Z' },
    ]
    const shown = [
      { order: ['Other', 'Northern Line'], says: '2 new episodes', href: '/season/season-2' },
      { order: ['Other', 'Northern Line'], says: '3 new episodes', href: '/series/line' },
      {
        order: ['Northern Line', 'Other'],
        says: 'Breakage',
        href: '/play/file-5?episode=episode-5',
      },
      { order: ['Other', 'Northern Line'], says: '3 new episodes', href: '/series/line' },
    ]
    const other = recentlyAddedEdge({
      item: seriesItem({ id: 'other', title: 'Other' }),
      addedAt: '2026-08-20T00:00:00Z',
    })
    const first = recentlyAddedEdge({
      item: episodeItem({ season: { series } }),
      episodeCount: 1,
      addedAt: '2026-08-09T00:00:00Z',
    })
    const home = serveHome({ shows: [other, first] })
    await openHome(home)

    for (const [index, step] of steps.entries()) {
      publish(home, SHOWS.id, recentlyAddedEdge(step))

      const { order, says, href } = shown[index]
      const card = await screen.findByRole('link', { name: new RegExp(`Northern Line.*${says}`) })
      expect(card).toHaveAttribute('href', href)
      expect(shelf('TV')).toEqual(order)
    }
    expect(home.reads).toBe(2)
  })

  it('shouldIgnoreTheChangesOfAnotherLibraryOnTheOperationsOfAShelf', async () => {
    const home = serveHome({
      films: [film({ id: 'March', day: 20 }), film({ id: 'April', day: 10 })],
      shows: [recentlyAddedEdge({ item: seriesItem() })],
    })
    await openHome(home)
    const change = (libraryId: string, placement: Parameters<typeof recentlyAddedChange>[1]) =>
      home.socket.publish('RecentlyAddedMediaChanged', recentlyAddedChange(libraryId, placement), {
        libraryId: FILMS.id,
      })

    act(() => {
      change(SHOWS.id, series({ id: 'Stray', day: 21 }))
      change(SHOWS.id, removedFromList('March'))
      publishDeletion(home, FILMS.id, { libraryId: SHOWS.id, itemId: 'March', kind: 'MOVIE' })
      // One list write takes every waiting change, so these show that it also took those before.
      change(FILMS.id, film({ id: 'May', day: 15 }))
      publishDeletion(home, FILMS.id, { itemId: 'April', kind: 'MOVIE' })
    })

    await waitFor(() => expect(shelf('Films')).toEqual(['March', 'May']))
    expect(shelf('TV')).toEqual(['Grid Series'])
  })

  it('shouldGrowPastTheFirstPageInRangeAndLeaveOlderMediaToPagination', async () => {
    const films = Array.from({ length: 18 }, (_, index) =>
      film({ id: `Film ${index}`, day: 28 - index }),
    )
    const home = serveHome({ films: [...films, film({ id: 'Next page', day: 2 })] })
    await openHome(home)

    publish(home, FILMS.id, film({ id: 'Too old', day: 5 }))
    publish(home, FILMS.id, film({ id: 'In range', day: 30 }))
    await waitFor(() => expect(shelf('Films')).toHaveLength(19))
    expect(shelf('Films')).not.toContain('Too old')

    // The last film moves past the end of the loaded range, whose end stays where it was.
    publish(home, FILMS.id, film({ id: 'Film 17', day: 4 }))
    await waitFor(() => expect(shelf('Films')).not.toContain('Film 17'))
    // Both arrived with Film 17. Only the title that sorts before it is within the loaded range.
    publish(home, FILMS.id, film({ id: 'Later', day: 11 }))
    publish(home, FILMS.id, film({ id: 'Encore', day: 11 }))
    await waitFor(() => expect(shelf('Films').at(-1)).toBe('Encore'))
    expect(shelf('Films')).not.toContain('Later')
    expect(home.reads).toBe(2)
  })

  it('shouldKeepTheRangeOfThePageWhenItsLastItemFailed', async () => {
    const films = Array.from({ length: 19 }, (_, i) => film({ id: `Film ${i + 1}`, day: 28 - i }))
    const home = serveHome({ films })
    home.failing = failAt(['libraries', 0, 'recentlyAdded', 'edges', 17, 'node', 'item'], 'files')
    await openHome(home)
    expect(shelf('Films').at(-1)).toBe('Film 17')

    publish(home, FILMS.id, film({ id: 'Later', day: 10 }))
    publish(home, FILMS.id, film({ id: 'Between', addedAt: '2026-08-11T18:00:00Z' }))
    publish(home, FILMS.id, films[17])

    await waitFor(() => expect(shelf('Films').slice(-3)).toEqual(['Film 17', 'Between', 'Film 18']))
  })

  it('shouldRemoveOnlyTheMembershipWhenMediaLeavesTheShelfAndTakeItBack', async () => {
    const home = serveHome({
      films: [film({ id: 'March', day: 20 }), film({ id: 'April', day: 10 })],
    })
    home.watching = [watchingMovie({ id: 'April', orderKey: null })]
    await openHome(home)

    publish(home, FILMS.id, removedFromList('April'))
    await waitFor(() => expect(shelf('Films')).toEqual(['March']))
    expect(screen.getByRole('heading', { name: 'Continue watching' })).toBeInTheDocument()

    publish(home, FILMS.id, film({ id: 'April', day: 21 }))
    await waitFor(() => expect(shelf('Films')).toEqual(['April', 'March']))
    expect(home.reads).toBe(2)
  })

  it('shouldReplaceTheOnlyCardOfATitleThatIsRenamedCountedAgainOrSentTwice', async () => {
    const arrival = (title: string, episodeCount: number) =>
      recentlyAddedEdge({ item: seriesItem({ id: 'line', title }), episodeCount })
    const other = recentlyAddedEdge({ item: seriesItem({ id: 'other', title: 'Mill Street' }) })
    const home = serveHome({ shows: [other, arrival('Northern Line', 2)] })
    await openHome(home)

    publish(home, SHOWS.id, arrival('Harbor Line', 2))
    await waitFor(() => expect(shelf('TV')).toEqual(['Harbor Line', 'Mill Street']))

    publish(home, SHOWS.id, arrival('Harbor Line', 3))
    publish(home, SHOWS.id, arrival('Harbor Line', 3))
    await screen.findByRole('link', { name: /Harbor Line.*3 new episodes/ })
    expect(shelf('TV')).toEqual(['Harbor Line', 'Mill Street'])
    expect(home.reads).toBe(2)
  })

  const pilot = watchingEpisode({ id: 'pilot', orderKey: null })
  it.each([
    [
      'AMovie',
      {
        library: FILMS,
        kind: 'MOVIE',
        watching: watchingMovie({ id: 'April', orderKey: null }),
        edge: film({ id: 'April', day: 10 }),
      },
    ],
    [
      'ASeriesWhoseEpisodeIsShown',
      {
        library: SHOWS,
        kind: 'SERIES',
        watching: pilot,
        edge: recentlyAddedEdge({ item: episodeItem(pilot) }),
      },
    ],
    [
      'ASeriesWhoseSeasonIsShown',
      {
        library: SHOWS,
        kind: 'SERIES',
        watching: pilot,
        edge: recentlyAddedEdge({ item: seasonItem(pilot.season) }),
      },
    ],
  ])('shouldDropFromEveryShelf%sThatIsDeleted', async (_kind, deleted) => {
    const { library, kind, watching, edge } = deleted
    const home = serveHome({ films: [film({ id: 'March', day: 20 })] })
    home.shelves.get(library.id)!.push(edge)
    home.watching = [watching]
    await openHome(home)
    expect(screen.getByRole('heading', { name: 'Continue watching' })).toBeInTheDocument()

    // The last change of the title can still wait when its deletion arrives.
    publish(home, library.id, { ...edge, orderKey: '0' })
    act(() => publishDeletion(home, library.id, { itemId: edge.node.id, kind }))

    await waitFor(() =>
      expect(screen.queryByRole('heading', { name: 'Continue watching' })).not.toBeInTheDocument(),
    )
    expect([...shelf('Films'), ...shelf('TV')]).toEqual(['March'])
  })

  it('shouldShowAShelfInLibraryOrderWithItsFirstMediaAndOmitItAfterItsLast', async () => {
    const home = serveHome({ shows: [recentlyAddedEdge({ item: seriesItem() })] })
    await openHome(home)
    const headings = () =>
      screen
        .getAllByRole('heading', { name: /^Recently added in/ })
        .map((heading) => heading.textContent)
    expect(headings()).toEqual(['Recently added in TV'])

    publish(home, FILMS.id, film({ id: 'First', day: 1 }))
    await waitFor(() =>
      expect(headings()).toEqual(['Recently added in Films', 'Recently added in TV']),
    )

    publish(home, FILMS.id, removedFromList('First'))
    await waitFor(() => expect(headings()).toEqual(['Recently added in TV']))
  })

  const withoutWatchState = ({ node, ...edge }: ReturnType<typeof film>) => ({
    ...edge,
    node: { ...node, item: { ...node.item, selectedProfileState: null } },
  })
  const failedAt = (...path: (string | number)[]) => ({
    errors: [{ message: 'Timed out', path: ['change', ...path] }],
  })
  it.each([
    { lost: 'the whole change', change: null, failure: failedAt('libraryId') },
    {
      lost: 'the placement',
      change: { placement: null },
      failure: failedAt('placement', 'cursor'),
    },
    {
      lost: 'the node',
      change: { placement: { ...film({ id: 'April', day: 30 }), node: null } },
      failure: failedAt('placement', 'node', 'addedAt'),
    },
    {
      lost: 'the item',
      change: { placement: recentlyAddedEdge({ id: 'April', item: null }) },
      failure: failedAt('placement', 'node', 'item', 'genres'),
    },
    {
      lost: 'a field of the card',
      change: {
        placement: withoutWatchState(film({ id: 'April', title: 'April changed', day: 30 })),
      },
      failure: failedAt('placement', 'node', 'item', 'selectedProfileState'),
    },
  ])('shouldKeepMediaAndReadHomeAgainWhenAChangeLoses $lost', async ({ change, failure }) => {
    const home = serveHome({
      films: [film({ id: 'March', day: 20 }), film({ id: 'April', day: 10 })],
    })
    await openHome(home)
    const recovery = deferred()
    server.use(
      graphql.query('Home', async () => {
        home.reads++
        await recovery.promise
        return networkFailure()
      }),
    )

    act(() =>
      home.socket.publish(
        'RecentlyAddedMediaChanged',
        {
          data: { change: change && { libraryId: FILMS.id, ...change } },
          ...failure,
        },
        { libraryId: FILMS.id },
      ),
    )
    await waitFor(() => expect(home.reads).toBe(3))
    recovery.resolve()

    publish(home, FILMS.id, film({ id: 'May', day: 25 }))
    await waitFor(() => expect(shelf('Films')).toEqual(['May', 'March', 'April']))
  })

  it('shouldIgnoreARemovalWhenTheShelfNeverHeldTheTitle', async () => {
    const home = serveHome({ films: [film({ id: 'March', day: 20 })] })
    await openHome(home)

    publish(home, FILMS.id, removedFromList('Never listed'))
    publish(home, FILMS.id, film({ id: 'May', day: 25 }))

    await waitFor(() => expect(shelf('Films')).toEqual(['May', 'March']))
    expect(home.reads).toBe(2)
  })

  it.each([
    ['it has no placement', null],
    ['its edge has no node', { ...film({ id: 'April', day: 30 }), node: null }],
    ['its media has no item', recentlyAddedEdge({ id: 'April', item: null })],
    ['this client does not know its type', { __typename: 'LaterAddition' }],
  ])('shouldNotTakeAChangeForADepartureWhen %s', async (_case, placement) => {
    const home = serveHome({
      films: [film({ id: 'March', day: 20 }), film({ id: 'April', day: 10 })],
    })
    await openHome(home)

    act(() =>
      home.socket.publish(
        'RecentlyAddedMediaChanged',
        { data: { change: { libraryId: FILMS.id, placement } } },
        { libraryId: FILMS.id },
      ),
    )
    publish(home, FILMS.id, film({ id: 'May', day: 25 }))

    await waitFor(() => expect(shelf('Films')).toEqual(['May', 'March', 'April']))
  })
})

describe('the billboard of a title that also arrives', () => {
  const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString()
  const movie = { ...watchingMovie({ id: 'march', orderKey: null }), addedAt: daysAgo(22) }
  const episode = watchingEpisode({ id: 'pilot', orderKey: null })
  const series = { ...episode.season.series, addedAt: daysAgo(22) }
  const later = { id: 'later', series }
  const ofTheSeries = (item: ArrivedItem) => ({
    watching: { ...episode, season: { ...episode.season, series } },
    arrival: { item, episodeCount: 1 },
  })

  it.each([
    ['AMovie', { watching: movie, arrival: { item: movieItem(movie) } }],
    [
      'ASeries',
      {
        watching: { ...episode, season: { ...episode.season, series } },
        arrival: { item: seriesItem(series), episodeCount: 5 },
      },
    ],
  ])('shouldDate%sByItsNewestMedia', async (_kind, { watching, arrival }) => {
    const home = serveHome()
    home.watching = [watching]
    await openHome(home)
    const billboard = screen.getByTestId('billboard-hero')
    expect(billboard).toHaveTextContent('Added: 3 weeks ago')

    const newest = recentlyAddedEdge({ ...arrival, addedAt: daysAgo(2.5) })
    publish(home, FILMS.id, newest)
    await waitFor(() => expect(billboard).toHaveTextContent('Added: 2 days ago'))

    // The newest media can leave again, and the media before it is older.
    const older = recentlyAddedEdge({ ...arrival, addedAt: daysAgo(15) })
    publish(home, FILMS.id, older)
    await waitFor(() => expect(billboard).toHaveTextContent('Added: 2 weeks ago'))
    expect(home.reads).toBe(2)
  })

  it.each([
    ['AMovie', { watching: movie, arrival: { item: movieItem(movie) } }],
    ['ASeriesWithAnotherEpisode', ofTheSeries(episodeItem({ id: 'finale', season: later }))],
    ['ASeriesWithAnotherSeason', ofTheSeries(seasonItem(later))],
    ['ASeriesWithMoreSeasons', ofTheSeries(seriesItem(series))],
  ])('shouldDate%sThatIsOlderThanTheShelf', async (_kind, { watching, arrival }) => {
    const home = serveHome({
      films: Array.from({ length: 24 }, (_, index) =>
        film({ id: `Film ${index}`, addedAt: daysAgo(1 + index / 24) }),
      ),
    })
    home.watching = [watching]
    await openHome(home)
    const billboard = screen.getByTestId('billboard-hero')
    expect(billboard).toHaveTextContent('Added: 3 weeks ago')

    const shown = shelf('Films')
    const older = recentlyAddedEdge({ ...arrival, addedAt: daysAgo(15) })
    publish(home, FILMS.id, older)

    await waitFor(() => expect(billboard).toHaveTextContent('Added: 2 weeks ago'))
    expect(shelf('Films')).toEqual(shown)
  })
})

describe('the subscriptions of the Recently added shelves', () => {
  it('shouldStayOpenWhileATitleIsOpenSoThatHomeReturnsCurrentWithoutReading', async () => {
    const home = serveHome({ films: [film({ id: 'March', day: 20 })] })
    const { router } = await openHome(home)
    await goTo(router, '/movie/March')
    await screen.findByRole('heading', { level: 1, name: 'March' })

    publish(home, FILMS.id, film({ id: 'May', day: 21 }))
    await goBack(router)

    await waitFor(() => expect(shelf('Films')).toEqual(['May', 'March']))
    expect(home.reads).toBe(2)
  })

  it('shouldEndOnAnotherPageAndStartAgainBeforeHomeReads', async () => {
    const home = serveHome({ films: [film({ id: 'March', day: 20 })] })
    const { router } = await openHome(home)
    await goTo(router, '/library/films')
    await waitFor(() => expect(isLive(home, SHOWS.id)).toBe(false))
    expect(isLive(home, FILMS.id)).toBe(false)

    const answer = deferred()
    home.held = answer.promise
    home.shelves.set(FILMS.id, [film({ id: 'May', day: 21 }), film({ id: 'March', day: 20 })])
    let liveWhenRead = false
    home.failing = () => {
      liveWhenRead = isLive(home, FILMS.id) && isLive(home, SHOWS.id)
      return []
    }
    await goBack(router)
    await waitFor(() => expect(home.reads).toBe(3))
    expect(liveWhenRead).toBe(true)
    expect(shelf('Films')).toEqual(['March'])
    answer.resolve()

    await waitFor(() => expect(shelf('Films')).toEqual(['May', 'March']))
  })

  it('shouldStayOpenWhenTheViewerTurnsBackBeforeAnotherPageOpens', async () => {
    const home = serveHome({ films: [film({ id: 'March', day: 20 })] })
    const { router } = await openHome(home)
    const subscribed = home.socket.state.subscribes.length
    act(() => {
      void router.navigate({
        to: '/library/$libraryId',
        params: { libraryId: 'films' },
        search: { by: 'TITLE', direction: 'ASC' },
      })
    })
    expect(router.state).toMatchObject({
      status: 'pending',
      location: { pathname: '/library/films' },
    })
    expect(screen.getByRole('heading', { name: 'Recently added in Films' })).toBeInTheDocument()
    await goTo(router, '/')

    publish(home, FILMS.id, film({ id: 'May', day: 21 }))

    await waitFor(() => expect(shelf('Films')).toEqual(['May', 'March']))
    expect(home.socket.state.subscribes).toHaveLength(subscribed)
    expect(home.reads).toBe(2)
  })

  it('shouldNotCountAVisitThatEndedBeforeItsReadAsCurrent', async () => {
    const home = serveHome({ films: [film({ id: 'March', day: 20 })] })
    const { router } = await openHome(home)
    await goTo(router, '/library/films')
    await waitFor(() => expect(isLive(home, SHOWS.id)).toBe(false))
    const answer = deferred()
    home.held = answer.promise
    await goBack(router)
    await waitFor(() => expect(home.reads).toBe(3))
    await goTo(router, '/movie/March')
    await screen.findByRole('heading', { level: 1, name: 'March' })
    home.held = null
    answer.resolve()

    home.shelves.set(FILMS.id, [film({ id: 'May', day: 21 }), film({ id: 'March', day: 20 })])
    await goBack(router)

    await waitFor(() => expect(shelf('Films')).toEqual(['May', 'March']))
  })

  it('shouldReadAgainOnReturnWhenATitleInterruptedTheReadOfMissedChanges', async () => {
    const home = serveHome({ films: [film({ id: 'March', day: 20 })] })
    const { router } = await openHome(home)
    const answer = deferred()
    home.held = answer.promise
    closeSocket(home)
    await waitFor(() => expect(home.reads).toBe(3), { timeout: SOCKET_RECONNECT_DEADLINE_MS })
    await goTo(router, '/movie/March')
    await screen.findByRole('heading', { level: 1, name: 'March' })
    home.held = null
    answer.resolve()

    home.shelves.set(FILMS.id, [film({ id: 'May', day: 21 }), film({ id: 'March', day: 20 })])
    await goBack(router)

    await waitFor(() => expect(shelf('Films')).toEqual(['May', 'March']))
  })

  it.each([
    ['TheServerDropsASubscription', dropSubscription],
    ['TheSocketCloses', closeSocket],
  ])('shouldReadHomeAgainAfter%s', async (_cause, interrupt) => {
    const home = serveHome({ films: [film({ id: 'March', day: 20 })] })
    await openHome(home)
    home.shelves.set(FILMS.id, [film({ id: 'May', day: 21 }), film({ id: 'March', day: 20 })])

    interrupt(home)

    await waitFor(() => expect(shelf('Films')).toEqual(['May', 'March']), {
      timeout: SOCKET_RECONNECT_DEADLINE_MS,
    })
    expect(isLive(home, FILMS.id)).toBe(true)
  })

  it.each([
    ['TheServerDropsASubscription', dropSubscription],
    ['TheSocketCloses', closeSocket],
  ])('shouldStayLiveAndReadOnReturnWhenDuringATitle%s', async (_cause, interrupt) => {
    const home = serveHome({ films: [film({ id: 'March', day: 20 })] })
    const { router } = await openHome(home)
    const operations = home.socket.liveOperations().toSorted()
    await goTo(router, '/movie/March')
    await screen.findByRole('heading', { level: 1, name: 'March' })
    interrupt(home)
    await waitFor(() => expect(home.socket.liveOperations().toSorted()).toEqual(operations), {
      timeout: SOCKET_RECONNECT_DEADLINE_MS,
    })
    publish(home, FILMS.id, film({ id: 'June', day: 22 }))
    const answer = deferred()
    home.held = answer.promise
    home.shelves.set(FILMS.id, [
      film({ id: 'June', day: 22 }),
      film({ id: 'May', day: 21 }),
      film({ id: 'March', day: 20 }),
    ])

    await goBack(router)

    await waitFor(() => expect(shelf('Films')).toEqual(['June', 'March']))
    answer.resolve()
    await waitFor(() => expect(shelf('Films')).toEqual(['June', 'May', 'March']))
    await goTo(router, '/library/films')
    await waitFor(() => expect(isLive(home, FILMS.id)).toBe(false))
  })

  it('shouldFollowALibraryThatIsAddedAndLetGoOfOneThatIsRemoved', async () => {
    const home = serveHome({ films: [film({ id: 'March', day: 20 })] })
    await openHome(home)
    const extras = { id: 'extras', name: 'Extras', type: 'MOVIE' as const }
    home.libraries = [FILMS, extras]

    act(() => {
      home.socket.publish('LibraryAdded', {
        data: { libraryAdded: { __typename: 'Library', ...extras, backend: 'LOCAL' } },
      })
      home.socket.publish('LibraryRemoved', { data: { libraryRemoved: { libraryId: SHOWS.id } } })
    })
    await waitFor(() => expect(isLive(home, extras.id)).toBe(true))
    await waitFor(() => expect(isLive(home, SHOWS.id)).toBe(false))

    publish(home, extras.id, film({ id: 'May', day: 21 }))
    await waitFor(() => expect(shelf('Extras')).toEqual(['May']))
  })

  it('shouldShowNothingFromTheLastProfileAfterASwitch', async () => {
    const home = serveHome({ films: [film({ id: 'March', day: 20 })] })
    const { router, apolloClient } = await openHome(home)
    const answer = deferred()
    home.held = answer.promise
    home.profile = 'sam'
    home.shelves.set(FILMS.id, [film({ id: 'April', day: 10 })])
    let switched!: Promise<unknown>
    act(() => {
      router.options.context.subscriptions.replaceSocket()
      switched = apolloClient.resetStore()
    })
    await waitFor(() => expect(shelf('Films')).toEqual([]))
    answer.resolve()
    await act(() => switched)
    await waitFor(() => expect(shelf('Films')).toEqual(['April']))
    await waitFor(() => expect(isLive(home, FILMS.id)).toBe(true))

    publish(home, FILMS.id, film({ id: 'May', day: 21 }))
    await waitFor(() => expect(shelf('Films')).toEqual(['May', 'April']))
  })

  it('shouldHideOnlyTheRefusedShelfUntilARetryIsAllowed', async () => {
    const home = serveHome({
      films: [film({ id: 'March', day: 20 })],
      shows: [recentlyAddedEdge({ item: seriesItem(), addedAt: '2026-08-01T00:00:00Z' })],
    })
    const { user } = await openHome(home)
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('March')

    refuse(home, FILMS.id, 'Films is no longer shared with you.')

    const failed = await screen.findByRole('group', { name: 'Recently added in Films' })
    expect(within(failed).getByRole('alert')).toHaveTextContent(
      'Films is no longer shared with you.',
    )
    expect(screen.queryByText('March')).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Grid Series')
    expect(shelf('TV')).toEqual(['Grid Series'])
    expect(isLive(home, SHOWS.id)).toBe(true)
    expect(isLive(home, FILMS.id)).toBe(false)
    expect(home.reads).toBe(2)

    await user.click(within(failed).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(shelf('Films')).toEqual(['March']))
    await waitFor(() => expect(isLive(home, FILMS.id)).toBe(true))
  })

  it('shouldTakeBackEachOfTwoRefusedShelvesOnItsOwnRetry', async () => {
    const home = serveHome({
      films: [film({ id: 'March', day: 20 })],
      shows: [recentlyAddedEdge({ item: seriesItem() })],
    })
    home.watching = [watchingMovie({ id: 'Watched', orderKey: null })]
    const { user } = await openHome(home)
    const failed = (name: string) =>
      screen.findByRole('group', { name: `Recently added in ${name}` })
    const retry = async (name: string) =>
      user.click(within(await failed(name)).getByRole('button', { name: 'Retry' }))

    refuse(home, FILMS.id, 'Films is no longer shared with you.')
    refuse(home, SHOWS.id, 'TV is no longer shared with you.')
    const refuseShows = failAt(['libraries', 1, 'recentlyAdded'])
    home.failing = (answer) =>
      'libraries' in answer
        ? refuseShows(answer).map((error) => ({ ...error, extensions: { code: 'FORBIDDEN' } }))
        : []
    await retry('Films')

    // The Films shelf subscribes again, and all of Home is read once more after it.
    await waitFor(() => expect(home.reads).toBe(3))
    expect(shelf('Films')).toEqual(['March'])
    expect(await failed('TV')).toBeVisible()
    expect(isLive(home, SHOWS.id)).toBe(false)
    home.failing = null
    await retry('TV')
    await waitFor(() => expect(shelf('TV')).toEqual(['Grid Series']))
    await waitFor(() => expect(isLive(home, SHOWS.id)).toBe(true))
  })

  it('shouldKeepARefusedShelfHiddenWhenAnEarlierReadSucceeds', async () => {
    const home = serveHome({
      films: [film({ id: 'March', day: 20 })],
      shows: [recentlyAddedEdge({ item: seriesItem() })],
    })
    const { user } = await openHome(home)
    const earlier = deferred()
    home.held = earlier.promise
    home.shelves.set(SHOWS.id, [
      recentlyAddedEdge({ item: seriesItem({ title: 'Northern Line' }) }),
    ])
    comeBackOnline()
    await waitFor(() => expect(home.reads).toBe(3))

    refuse(home, FILMS.id, 'Films is no longer shared with you.')
    await screen.findByText('Films is no longer shared with you.')
    earlier.resolve()

    // The other library's part of the same answer still counts.
    await waitFor(() => expect(shelf('TV')).toEqual(['Northern Line']))
    expect(shelf('Films')).toEqual([])
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Northern Line')
    expect(screen.getByText('Films is no longer shared with you.')).toBeVisible()
    expect(isLive(home, FILMS.id)).toBe(false)

    // A failure decides nothing, so the refusal stands until the server allows a later read.
    server.use(graphql.query('RecentlyAdded', networkFailure, { once: true }))
    const retry = () => screen.getByRole('button', { name: 'Retry' })
    await user.click(retry())
    await waitFor(() => expect(retry()).not.toHaveAttribute('aria-busy', 'true'))
    expect(screen.getByText('Films is no longer shared with you.')).toBeVisible()
    await user.click(retry())
    await waitFor(() => expect(shelf('Films')).toEqual(['March']))
    await waitFor(() => expect(isLive(home, FILMS.id)).toBe(true))
  })

  it('shouldAskAgainForARefusedShelfWhileAnEarlierReadIsStillOut', async () => {
    const home = serveHome({
      films: [film({ id: 'March', day: 20 })],
      shows: [recentlyAddedEdge({ item: seriesItem() })],
    })
    const { user } = await openHome(home)
    const earlier = deferred()
    home.held = earlier.promise
    home.shelves.set(SHOWS.id, [
      recentlyAddedEdge({ item: seriesItem({ title: 'Northern Line' }) }),
    ])
    comeBackOnline()
    await waitFor(() => expect(home.reads).toBe(3))
    refuse(home, FILMS.id, 'Films is no longer shared with you.')
    await screen.findByText('Films is no longer shared with you.')
    home.held = null
    home.shelves.set(FILMS.id, [film({ id: 'May', day: 21 })])

    await user.click(screen.getByRole('button', { name: 'Retry' }))

    await waitFor(() => expect(shelf('Films')).toEqual(['May']))
    earlier.resolve()
    await waitFor(() => expect(shelf('TV')).toEqual(['Northern Line']))
    expect(shelf('Films')).toEqual(['May'])
    expect(isLive(home, FILMS.id)).toBe(true)
  })

  it('shouldNotShowAShelfOnReturnThatWasRefusedDuringATitle', async () => {
    const home = serveHome({
      films: [film({ id: 'March', day: 20 })],
      shows: [series({ id: 'Northern Line' })],
    })
    const { router } = await openHome(home)
    await goTo(router, '/movie/March')
    await screen.findByRole('heading', { level: 1, name: 'March' })
    refuse(home, FILMS.id, 'Films is no longer shared with you.')
    await waitFor(() => expect(isLive(home, FILMS.id)).toBe(false))

    const answer = deferred()
    home.held = answer.promise
    act(() => router.history.back())
    await screen.findByRole('heading', { name: 'Recently added in TV' })
    expect(shelf('Films')).toEqual([])
    expect(screen.getByText('Films is no longer shared with you.')).toBeVisible()
    answer.resolve()

    await waitFor(() => expect(shelf('Films')).toEqual(['March']))
  })

  it('shouldKeepAShelfWhoseSubscriptionFailsAndFollowItAgainWithTheNextRead', async () => {
    const home = serveHome({ films: [film({ id: 'March', day: 20 })] })
    await openHome(home)

    act(() =>
      home.socket.reject(
        'RecentlyAddedMediaChanged',
        { message: 'Subscription error', extensions: { code: 'INTERNAL_ERROR' } },
        { libraryId: FILMS.id },
      ),
    )
    await waitFor(() => expect(isLive(home, FILMS.id)).toBe(false))
    expect(shelf('Films')).toEqual(['March'])
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    comeBackOnline()
    await waitFor(() => expect(isLive(home, FILMS.id)).toBe(true))
    publish(home, FILMS.id, film({ id: 'May', day: 21 }))
    await waitFor(() => expect(shelf('Films')).toEqual(['May', 'March']))
  })
})

describe('a Recently added shelf during a large scan', () => {
  it.each([
    ['Movie', movieItem({ id: 'Older' })],
    ['Series', seriesItem({ id: 'Older' })],
    ['Season', seasonItem({ id: 'Older', series: { id: 'Its series' } })],
    [
      'Episode',
      episodeItem({ id: 'Older', season: { id: 'Its season', series: { id: 'Its series' } } }),
    ],
  ])('shouldStoreNo%sThatIsOlderThanThoseItShows', async (kind, item) => {
    const newest = Array.from({ length: 24 }, (_, index) =>
      film({
        id: `Film ${index}`,
        addedAt: `2026-09-${String(28 - index).padStart(2, '0')}T12:00:00Z`,
      }),
    )
    const home = serveHome({ films: newest })
    const { apolloClient } = await openHome(home)
    const older = recentlyAddedEdge({ item, addedAt: addedOn(1) })

    publish(home, FILMS.id, older)
    // Its arrival shows that the client has also handled the change before it.
    publish(home, FILMS.id, film({ id: 'Newer', addedAt: '2026-09-29T12:00:00Z' }))
    await waitFor(() => expect(shelf('Films')).toContain('Newer'))

    const stored = Object.keys(apolloClient.cache.extract() as object)
    expect(stored).toContain('Movie:Newer')
    expect(stored).not.toContain(`${kind}:Older`)
    expect(stored).not.toContain('Series:Its series')
  })
})

describe('a Recently added shelf that subscribes after its first read', () => {
  const may = film({ id: 'May', day: 21 })
  const march = film({ id: 'March', day: 20 })
  const noVisitorDevices = {
    householdDevices: {
      __typename: 'DeviceRegistrationConnection',
      edges: [],
      pageInfo: { hasNextPage: false, endCursor: null },
    },
  }

  /** Starts a read that the server answers from what it holds now. Returns what sends the answer. */
  async function holdTheAnswerTo(read: () => unknown, home: ServedHome) {
    const answer = deferred()
    const asked = deferred()
    home.held = answer.promise
    home.failing = () => {
      asked.resolve()
      return []
    }
    await read()
    await asked.promise
    home.held = null
    return answer.resolve
  }

  function arrive(home: ServedHome, libraryId: string, edge: ReturnType<typeof film>) {
    home.shelves.set(libraryId, [edge, ...(home.shelves.get(libraryId) ?? [])])
    publish(home, libraryId, edge)
  }

  it('shouldShowAChangeMadeDuringTheFirstVisitToHome', async () => {
    const home = serveHome({ films: [march] })
    const { router } = renderAppAt('/movie/March')
    await screen.findByRole('heading', { level: 1, name: 'March' })
    await waitFor(() => expect(home.socket.isLive('LibraryRemoved')).toBe(true))

    const sendAnswer = await holdTheAnswerTo(() => goTo(router, '/'), home)
    arrive(home, FILMS.id, may)
    sendAnswer()

    await waitFor(() => expect(shelf('Films')).toEqual(['May', 'March']))
    publish(home, FILMS.id, film({ id: 'June', day: 22 }))
    await waitFor(() => expect(shelf('Films')).toEqual(['June', 'May', 'March']))
    expect(home.reads).toBe(2)
  })

  it('shouldShowAChangeMadeDuringTheFirstReadOfAnAddedLibrary', async () => {
    const home = serveHome({ films: [march] })
    await openHome(home)
    const extras = { id: 'extras', name: 'Extras', type: 'MOVIE' as const }
    home.libraries = [FILMS, SHOWS, extras]
    home.shelves.set(extras.id, [film({ id: 'April', day: 10 })])

    const sendAnswer = await holdTheAnswerTo(
      () =>
        act(() =>
          home.socket.publish('LibraryAdded', {
            data: { libraryAdded: { __typename: 'Library', ...extras, backend: 'LOCAL' } },
          }),
        ),
      home,
    )
    arrive(home, extras.id, may)
    // Its place in Films shows that the client has also handled the change before it.
    arrive(home, FILMS.id, film({ id: 'June', day: 22 }))
    await waitFor(() => expect(shelf('Films')).toEqual(['June', 'March']))
    sendAnswer()

    await waitFor(() => expect(shelf('Extras')).toEqual(['May', 'April']))
    expect(home.reads).toBe(4)
  })

  it('shouldShowAChangeMadeDuringTheRetryOfAShelfThatFailed', async () => {
    const home = serveHome({ films: [march] })
    home.failing = (answer) => {
      Object.assign((answer as { libraries: object[] }).libraries[0], { recentlyAdded: null })
      const path = ['libraries', 0, 'recentlyAdded']
      return [{ path, message: 'Films are unavailable.', extensions: { code: 'INTERNAL' } }]
    }
    renderAppAt('/')
    const retry = await screen.findByRole('button', { name: 'Retry' })
    await waitFor(() => expect(home.reads).toBe(2))
    await waitFor(() => expect(isLive(home, SHOWS.id)).toBe(true))

    const sendAnswer = await holdTheAnswerTo(() => userEvent.setup().click(retry), home)
    arrive(home, FILMS.id, may)
    sendAnswer()

    await waitFor(() => expect(shelf('Films')).toEqual(['May', 'March']))
    expect(home.reads).toBe(3)
  })

  it('shouldNotReadInALoopWhenTheServerHasNoRoomForEveryShelf', async () => {
    const home = serveHome({ films: [march] })
    addLibraries(home, 14)
    const { router } = await openHome(home)
    await waitFor(() => expect(home.socket.liveOperations()).toHaveLength(31))

    publish(home, FILMS.id, may)

    await waitFor(() => expect(shelf('Films')).toEqual(['May', 'March']))
    expect(home.reads).toBe(2)
    expect(home.socket.state.refused).toHaveLength(2)
    expect(isLive(home, home.libraries[13].id)).toBe(false)

    // The shelf without a subscription is current again with every visit.
    home.shelves.set(home.libraries[13].id, [film({ id: 'June', day: 22 })])
    await goTo(router, '/movie/March')
    await screen.findByRole('heading', { level: 1, name: 'March' })
    await goBack(router)
    await waitFor(() => expect(shelf(home.libraries[13].name)).toEqual(['June']))
    expect(home.reads).toBe(3)
  })

  it('shouldLeaveRoomForTheOperationsOfAnotherPage', async () => {
    const home = serveHome({ films: [march] })
    addLibraries(home, 14)
    const { router } = await openHome(home)
    await waitFor(() => expect(home.socket.state.refused).toHaveLength(2))

    await goTo(router, '/library/films')

    await waitFor(() =>
      expect(home.socket.liveOperations()).toEqual(
        expect.arrayContaining(['LibraryItemAdded', 'LibraryItemUpdated', 'LibraryItemRemoved']),
      ),
    )
    expect(home.socket.isLive('RecentlyAddedMediaChanged')).toBe(false)
    expect(home.socket.state.refused).toHaveLength(2)
  })

  it.each([
    ['Active streams', '/settings/server/streams', 'ActiveStreamsChanged'],
    ['Sharing', `/settings/profile/sharing?profile=${ROBIN.id}`, 'ProfileShareChanged'],
    ['Profile', `/settings/profile/details?profile=${ROBIN.id}`, 'ManagerInvitationChanged'],
    ['Visitors', '/settings/household/visitors', 'ProfileShareChanged'],
    ['Pending share requests', '/settings/household/pending-share-requests', 'ProfileShareChanged'],
  ])('shouldFollowEveryShelfWhenAServerAdminReturnsFrom %s', async (_page, path, followedThere) => {
    serveSettingsProfiles()
    const home = serveHome({ films: [march] })
    home.serverAdmin = true
    addLibraries(home, 13)
    server.use(
      graphql.query('ActiveStreams', () => HttpResponse.json({ data: { activeStreams: [] } })),
      graphql.query('SharedWithHousehold', () => HttpResponse.json({ data: shareRequestsData() })),
      graphql.query('PendingShareRequests', () => HttpResponse.json({ data: shareRequestsData() })),
      graphql.query('VisitorDevices', () => HttpResponse.json({ data: noVisitorDevices })),
    )
    const { router } = await openHome(home)
    await waitFor(() => expect(home.socket.liveOperations()).toHaveLength(32))
    await goTo(router, path)
    await waitFor(() => expect(home.socket.isLive(followedThere)).toBe(true))
    await waitFor(() => expect(home.socket.isLive('RecentlyAddedMediaChanged')).toBe(false))

    await goBack(router)

    await waitFor(() => expect(home.socket.isLive(followedThere)).toBe(false))
    await waitFor(() => expect(isLive(home, FILMS.id)).toBe(true))
    expect(home.socket.state.refused).toEqual([])
    // Each shelf has two, for its own changes and for what leaves its Library.
    expect(home.socket.liveOperations()).toHaveLength(32)
    expect(home.libraries.filter(({ id }) => !isLive(home, id))).toEqual([])
  })

  it('shouldFollowTheWaitingShelfOnceALibraryLeavesRoomForIt', async () => {
    const home = serveHome({ films: [march] })
    addLibraries(home, 14)
    await openHome(home)
    await waitFor(() => expect(home.socket.liveOperations()).toHaveLength(31))
    const last = home.libraries[13]
    home.libraries = home.libraries.filter(({ id }) => id !== SHOWS.id)

    act(() => {
      home.socket.publish('LibraryRemoved', { data: { libraryRemoved: { libraryId: SHOWS.id } } })
      home.socket.complete('RecentlyAddedMediaChanged', { libraryId: SHOWS.id })
      home.socket.complete('LibraryItemRemoved', { libraryId: SHOWS.id })
    })
    comeBackOnline()

    await waitFor(() => expect(isLive(home, last.id)).toBe(true))
    await waitFor(() => expect(home.socket.liveOperations()).toHaveLength(31))
    publish(home, last.id, may)
    await waitFor(() => expect(shelf(last.name)).toEqual(['May']))
  })
})

describe('focus on the live Recently added shelves', () => {
  const card = (name: string) => screen.getByRole('link', { name: new RegExp(name) })
  const series = { id: 'line', title: 'Northern Line' }

  it('shouldStayOnACardThatMovesAndOpensAnotherItem', async () => {
    const home = serveHome({
      shows: [
        recentlyAddedEdge({ item: seriesItem({ id: 'other', title: 'Other' }) }),
        recentlyAddedEdge({ item: seriesItem(series), addedAt: '2026-08-01T00:00:00Z' }),
      ],
    })
    await openHome(home)
    act(() => card('Northern Line').focus())

    publish(
      home,
      SHOWS.id,
      recentlyAddedEdge({
        item: seasonItem({ series }),
        episodeCount: 2,
        addedAt: '2026-08-30T00:00:00Z',
      }),
    )

    await waitFor(() => expect(shelf('TV')).toEqual(['Northern Line', 'Other']))
    expect(card('Northern Line')).toHaveFocus()
    expect(card('Northern Line')).toHaveAttribute('href', '/season/season-2')
  })

  it.each([
    ['TheNextCard', 'May', 'March'],
    ['ThePreviousCard', 'March', 'May'],
  ])('shouldMoveTo%sWhenTheFocusedCardLeaves', async (_place, leaves, focused) => {
    const home = serveHome({
      films: [film({ id: 'May', day: 21 }), film({ id: 'March', day: 20 })],
    })
    await openHome(home)
    act(() => card(leaves).focus())

    publish(home, FILMS.id, removedFromList(leaves))

    await waitFor(() => expect(shelf('Films')).toEqual([focused]))
    expect(card(focused)).toHaveFocus()
  })

  it('shouldMoveToTheNextShelfWhenItsLastCardLeaves', async () => {
    const home = serveHome({
      films: [film({ id: 'March', day: 20 })],
      shows: [recentlyAddedEdge({ item: seriesItem(series) })],
    })
    await openHome(home)
    act(() => card('March').focus())

    publish(home, FILMS.id, removedFromList('March'))

    await waitFor(() => expect(shelf('Films')).toEqual([]))
    expect(screen.getByRole('link', { name: 'See all' })).toHaveFocus()
  })
})

/** Ends one operation of the Films shelf, as the server does when too many changes wait. */
function dropSubscription(home: ServedHome) {
  act(() =>
    home.socket.reject(
      'RecentlyAddedMediaChanged',
      { message: 'Too many changes', extensions: { code: 'SUBSCRIPTION_OVERFLOW' } },
      { libraryId: FILMS.id },
    ),
  )
}

function closeSocket(home: ServedHome) {
  act(() => home.socket.closeAll(1001))
}
