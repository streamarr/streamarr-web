import { act, screen, waitFor, within } from '@testing-library/react'
import { graphql, HttpResponse } from 'msw'
import { describe, expect, it } from 'vitest'
import { watchingConnection, watchingMovie } from '../test/continueWatchingFixtures'
import { deferred } from '../test/deferred'
import { comeBackOnline, networkFailure } from '../test/graphqlResponses'
import { serveGraphqlSocket, SOCKET_RECONNECT_DEADLINE_MS } from '../test/graphqlSocket'
import { serveLanguageTabs } from '../test/languageFixtures'
import { meFixture, profileFixture } from '../test/meFixture'
import {
  episodeTarget,
  movieTarget,
  recentlyAddedChange,
  recentlyAddedEdge,
  recentlyAddedShelf,
  seasonTarget,
  seriesTarget,
} from '../test/recentlyAddedFixtures'
import { renderAppAt } from '../test/render'
import { server } from '../test/server'

type Edge = ReturnType<typeof recentlyAddedEdge>

const FILMS = { id: 'films', name: 'Films', type: 'MOVIE' as const }
const SHOWS = { id: 'shows', name: 'TV', type: 'SERIES' as const }

function film(id: string, day: number) {
  return recentlyAddedEdge({
    target: movieTarget({ id, title: id }),
    addedAt: `2026-08-${String(day).padStart(2, '0')}T00:00:00Z`,
  })
}

/** Home as the server holds it. A test changes it before the server would answer another read. */
function serveHome({
  films = [],
  shows = [],
  hasNextPage = false,
}: { films?: Edge[]; shows?: Edge[]; hasNextPage?: boolean } = {}) {
  const home = {
    shelves: new Map<string, Edge[]>([
      [FILMS.id, films],
      [SHOWS.id, shows],
    ]),
    libraries: [FILMS, SHOWS],
    watching: [] as unknown[],
    profile: 'alex',
    reads: 0,
    // What a read waits for before the server answers it.
    held: null as Promise<void> | null,
    socket: serveGraphqlSocket(),
  }
  const libraryWithShelf = (library: (typeof home.libraries)[number]) => ({
    __typename: 'Library',
    ...library,
    recentlyAdded: recentlyAddedShelf(home.shelves.get(library.id), { hasNextPage }),
  })
  serveLanguageTabs()
  server.use(
    graphql.query('Me', () =>
      HttpResponse.json({
        data: {
          me: meFixture({
            scope: 'profile',
            profiles: [profileFixture({ id: home.profile, selected: true })],
          }),
        },
      }),
    ),
    graphql.query('Libraries', () => HttpResponse.json({ data: { libraries: home.libraries } })),
    graphql.query('Home', async () => {
      home.reads++
      await home.held
      return HttpResponse.json({
        data: {
          continueWatching: watchingConnection(home.watching),
          libraries: home.libraries.map(libraryWithShelf),
        },
      })
    }),
    graphql.query('RecentlyAdded', ({ variables }) =>
      HttpResponse.json({
        data: {
          library: libraryWithShelf(home.libraries.find(({ id }) => id === variables.libraryId)!),
        },
      }),
    ),
    graphql.query('MovieDetail', ({ variables }) =>
      HttpResponse.json({
        data: {
          movie: {
            ...movieTarget({ id: variables.id, title: variables.id }),
            contentRating: null,
            directors: [],
            cast: [],
            ratings: [],
            posterImages: [],
          },
        },
      }),
    ),
    graphql.query('LibraryPage', ({ variables }) =>
      HttpResponse.json({
        data: {
          library: {
            ...home.libraries.find(({ id }) => id === variables.libraryId),
            __typename: 'Library',
            itemCount: 0,
            alphabetIndex: [],
            items: recentlyAddedShelf(),
          },
        },
      }),
    ),
  )
  return home
}

type ServedHome = ReturnType<typeof serveHome>
type Rendered = ReturnType<typeof renderAppAt>

// The first read can precede the subscriptions, so the socket's opening earns a second one.
async function openHome(home: ServedHome) {
  const rendered = renderAppAt('/')
  for (const { id } of [FILMS, SHOWS]) {
    await waitFor(() =>
      expect(home.socket.isLive('RecentlyAddedMediaChanged', { libraryId: id })).toBe(true),
    )
  }
  await waitFor(() => expect(home.reads).toBe(2))
  await screen.findByRole('heading', { level: 1 })
  return rendered
}

function publish(home: ServedHome, libraryId: string, itemId: string, edge: Edge | null) {
  act(() =>
    home.socket.publish(
      'RecentlyAddedMediaChanged',
      recentlyAddedChange(libraryId, { itemId, edge }),
      { libraryId },
    ),
  )
}

function isLive(home: ServedHome, libraryId: string) {
  return home.socket.isLive('RecentlyAddedMediaChanged', { libraryId })
}

function refuse(home: ServedHome, libraryId: string, message: string) {
  act(() => {
    home.socket.publish(
      'RecentlyAddedMediaChanged',
      { errors: [{ message, extensions: { code: 'FORBIDDEN' } }] },
      { libraryId },
    )
    home.socket.complete('RecentlyAddedMediaChanged', { libraryId })
  })
}

async function goTo(router: Rendered['router'], to: string) {
  await act(() => router.navigate({ to }))
}

async function goBack(router: Rendered['router']) {
  act(() => router.history.back())
  await screen.findByRole('heading', { name: 'Recently added in Films' })
}

/** The titles of one shelf in the order Home shows them. */
function shelf(name: string) {
  const heading = screen.queryByRole('heading', { name: `Recently added in ${name}` })
  if (!heading) return []
  return within(heading.closest('section')!)
    .getAllByTestId('poster-title')
    .map((title) => title.textContent)
}

describe('live Recently added shelves', () => {
  it('shouldPutAnArrivalInItsPlaceWithoutReadingHomeAgain', async () => {
    const home = serveHome({ films: [film('March', 20), film('April', 10)] })
    await openHome(home)

    publish(home, FILMS.id, 'May', film('May', 15))

    await waitFor(() => expect(shelf('Films')).toEqual(['March', 'May', 'April']))
    expect(home.reads).toBe(2)
  })

  it('shouldFollowOneSeriesThroughItsTargetsAndBackToAnOlderGroup', async () => {
    const series = { id: 'line', title: 'Northern Line' }
    const steps = [
      { target: seasonTarget({ series }), episodeCount: 2, addedAt: '2026-08-10T00:00:00Z' },
      { target: seriesTarget(series), episodeCount: 3, addedAt: '2026-08-11T00:00:00Z' },
      {
        target: episodeTarget({ season: { series } }),
        episodeCount: 1,
        addedAt: '2026-08-21T00:00:00Z',
      },
      { target: seriesTarget(series), episodeCount: 3, addedAt: '2026-08-11T00:00:00Z' },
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
      target: seriesTarget({ id: 'other', title: 'Other' }),
      addedAt: '2026-08-20T00:00:00Z',
    })
    const first = recentlyAddedEdge({
      target: episodeTarget({ season: { series } }),
      episodeCount: 1,
      addedAt: '2026-08-09T00:00:00Z',
    })
    const home = serveHome({ shows: [other, first] })
    await openHome(home)

    for (const [index, step] of steps.entries()) {
      publish(home, SHOWS.id, 'line', recentlyAddedEdge(step))

      const { order, says, href } = shown[index]
      const card = await screen.findByRole('link', { name: new RegExp(`Northern Line.*${says}`) })
      expect(card).toHaveAttribute('href', href)
      expect(shelf('TV')).toEqual(order)
    }
    expect(home.reads).toBe(2)
  })

  it('shouldChangeOnlyTheShelfOfTheLibraryThatChanged', async () => {
    const shared = recentlyAddedEdge({ target: movieTarget({ id: 'shared', title: 'Shared' }) })
    const home = serveHome({ films: [shared], shows: [shared] })
    await openHome(home)

    publish(home, FILMS.id, 'shared', null)

    await waitFor(() => expect(shelf('Films')).toEqual([]))
    expect(shelf('TV')).toEqual(['Shared'])
  })

  it('shouldGrowPastTheFirstPageInRangeAndLeaveOlderMediaToPagination', async () => {
    const films = Array.from({ length: 18 }, (_, index) => film(`Film ${index}`, 28 - index))
    const home = serveHome({ films, hasNextPage: true })
    await openHome(home)

    publish(home, FILMS.id, 'Too old', film('Too old', 5))
    publish(home, FILMS.id, 'In range', film('In range', 30))
    await waitFor(() => expect(shelf('Films')).toHaveLength(19))
    expect(shelf('Films')).not.toContain('Too old')

    // The last film moves past the end of the loaded range, whose end stays where it was.
    publish(home, FILMS.id, 'Film 17', film('Film 17', 4))
    await waitFor(() => expect(shelf('Films')).not.toContain('Film 17'))
    publish(home, FILMS.id, 'Late', { ...film('Late', 11), orderKey: `${films[17].orderKey}` })
    await waitFor(() => expect(shelf('Films').at(-1)).toBe('Late'))
    expect(home.reads).toBe(2)
  })

  it('shouldRemoveOnlyTheMembershipWhenMediaLeavesTheShelfAndTakeItBack', async () => {
    const home = serveHome({ films: [film('March', 20), film('April', 10)] })
    home.watching = [watchingMovie({ id: 'April', orderKey: null })]
    await openHome(home)

    publish(home, FILMS.id, 'April', null)
    await waitFor(() => expect(shelf('Films')).toEqual(['March']))
    expect(screen.getByRole('heading', { name: 'Continue watching' })).toBeInTheDocument()

    publish(home, FILMS.id, 'April', film('April', 21))
    await waitFor(() => expect(shelf('Films')).toEqual(['April', 'March']))
    expect(home.reads).toBe(2)
  })

  it('shouldDropADeletedTitleFromEveryShelf', async () => {
    const home = serveHome({ films: [film('March', 20), film('April', 10)] })
    home.watching = [watchingMovie({ id: 'April', orderKey: null })]
    await openHome(home)

    act(() =>
      home.socket.publish(
        'LibraryItemRemoved',
        {
          data: {
            change: {
              __typename: 'RemovedLibraryItem',
              libraryId: FILMS.id,
              itemId: 'April',
              kind: 'MOVIE',
            },
          },
        },
        { libraryId: FILMS.id },
      ),
    )

    await waitFor(() => expect(shelf('Films')).toEqual(['March']))
    expect(screen.queryByRole('heading', { name: 'Continue watching' })).not.toBeInTheDocument()
  })

  it('shouldShowAShelfInLibraryOrderWithItsFirstMediaAndOmitItAfterItsLast', async () => {
    const home = serveHome({ shows: [recentlyAddedEdge({ target: seriesTarget() })] })
    await openHome(home)
    const headings = () =>
      screen
        .getAllByRole('heading', { name: /^Recently added in/ })
        .map((heading) => heading.textContent)
    expect(headings()).toEqual(['Recently added in TV'])

    publish(home, FILMS.id, 'First', film('First', 1))
    await waitFor(() =>
      expect(headings()).toEqual(['Recently added in Films', 'Recently added in TV']),
    )

    publish(home, FILMS.id, 'First', null)
    await waitFor(() => expect(headings()).toEqual(['Recently added in TV']))
  })

  const failedAt = (...path: (string | number)[]) => ({
    errors: [{ message: 'Timed out', path: ['change', ...path] }],
  })
  it.each([
    { lost: 'the whole change', change: null, failure: failedAt('media') },
    {
      lost: 'the edge',
      change: { ...recentlyAddedChange(FILMS.id, { itemId: 'April', edge: null }).data.change },
      failure: failedAt('edge', 'cursor'),
    },
    {
      lost: 'the node',
      change: { edge: { ...film('April', 30), node: null }, media: null },
      failure: failedAt('edge', 'node', 'addedAt'),
    },
    {
      lost: 'the target',
      change: { edge: recentlyAddedEdge({ id: 'April', target: null }), media: { id: 'April' } },
      failure: failedAt('edge', 'node', 'target', 'genres'),
    },
  ])('shouldKeepMediaAndReadHomeAgainWhenAChangeLoses $lost', async ({ change, failure }) => {
    const home = serveHome({ films: [film('March', 20), film('April', 10)] })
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
          data: { change: change && { libraryId: FILMS.id, itemId: 'April', ...change } },
          ...failure,
        },
        { libraryId: FILMS.id },
      ),
    )
    await waitFor(() => expect(home.reads).toBe(3))
    recovery.resolve()

    publish(home, FILMS.id, 'May', film('May', 25))
    await waitFor(() => expect(shelf('Films')).toEqual(['May', 'March', 'April']))
  })

  it.each([
    ['its edge has no node', { edge: { ...film('April', 30), node: null }, media: null }],
    [
      'its media has no target',
      { edge: recentlyAddedEdge({ id: 'April', target: null }), media: { id: 'April' } },
    ],
    ['only its edge is missing', { edge: null, media: { id: 'April' } }],
  ])('shouldNotTakeAChangeForADepartureWhen %s', async (_case, change) => {
    const home = serveHome({ films: [film('March', 20), film('April', 10)] })
    await openHome(home)

    act(() =>
      home.socket.publish(
        'RecentlyAddedMediaChanged',
        { data: { change: { libraryId: FILMS.id, itemId: 'April', ...change } } },
        { libraryId: FILMS.id },
      ),
    )
    publish(home, FILMS.id, 'May', film('May', 25))

    await waitFor(() => expect(shelf('Films')).toEqual(['May', 'March', 'April']))
  })
})

describe('the subscriptions of the Recently added shelves', () => {
  it('shouldStayOpenWhileATitleIsOpenSoThatHomeReturnsCurrentWithoutReading', async () => {
    const home = serveHome({ films: [film('March', 20)] })
    const { router } = await openHome(home)
    await goTo(router, '/movie/March')
    await screen.findByRole('heading', { level: 1, name: 'March' })

    publish(home, FILMS.id, 'May', film('May', 21))
    await goBack(router)

    await waitFor(() => expect(shelf('Films')).toEqual(['May', 'March']))
    expect(home.reads).toBe(2)
  })

  it('shouldEndOnAnotherPageAndStartAgainBeforeHomeReads', async () => {
    const home = serveHome({ films: [film('March', 20)] })
    const { router } = await openHome(home)
    await goTo(router, '/library/films')
    await waitFor(() => expect(isLive(home, SHOWS.id)).toBe(false))
    expect(isLive(home, FILMS.id)).toBe(false)

    const answer = deferred()
    home.held = answer.promise
    home.shelves.set(FILMS.id, [film('May', 21), film('March', 20)])
    await goBack(router)
    await waitFor(() => expect(home.reads).toBe(3))
    await waitFor(() => expect(isLive(home, FILMS.id)).toBe(true))
    expect(shelf('Films')).toEqual(['March'])
    answer.resolve()

    await waitFor(() => expect(shelf('Films')).toEqual(['May', 'March']))
  })

  it('shouldStayOpenWhenTheViewerTurnsBackBeforeAnotherPageOpens', async () => {
    const home = serveHome({ films: [film('March', 20)] })
    const { router } = await openHome(home)
    act(() => {
      void router.navigate({
        to: '/library/$libraryId',
        params: { libraryId: 'films' },
        search: { by: 'TITLE', direction: 'ASC' },
      })
    })
    expect(screen.getByRole('heading', { name: 'Recently added in Films' })).toBeInTheDocument()
    await goTo(router, '/')

    publish(home, FILMS.id, 'May', film('May', 21))

    await waitFor(() => expect(shelf('Films')).toEqual(['May', 'March']))
  })

  it('shouldNotCountAVisitThatEndedBeforeItsReadAsCurrent', async () => {
    const home = serveHome({ films: [film('March', 20)] })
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

    home.shelves.set(FILMS.id, [film('May', 21), film('March', 20)])
    await goBack(router)

    await waitFor(() => expect(shelf('Films')).toEqual(['May', 'March']))
  })

  it('shouldReadAgainOnReturnWhenATitleInterruptedTheReadOfMissedChanges', async () => {
    const home = serveHome({ films: [film('March', 20)] })
    const { router } = await openHome(home)
    const answer = deferred()
    home.held = answer.promise
    closeSocket(home)
    await waitFor(() => expect(home.reads).toBe(3), { timeout: SOCKET_RECONNECT_DEADLINE_MS })
    await goTo(router, '/movie/March')
    await screen.findByRole('heading', { level: 1, name: 'March' })
    home.held = null
    answer.resolve()

    home.shelves.set(FILMS.id, [film('May', 21), film('March', 20)])
    await goBack(router)

    await waitFor(() => expect(shelf('Films')).toEqual(['May', 'March']))
  })

  it.each([
    ['TheServerDropsASubscription', dropSubscription],
    ['TheSocketCloses', closeSocket],
  ])('shouldReadHomeAgainAfter%s', async (_cause, interrupt) => {
    const home = serveHome({ films: [film('March', 20)] })
    await openHome(home)
    home.shelves.set(FILMS.id, [film('May', 21), film('March', 20)])

    interrupt(home)

    await waitFor(() => expect(shelf('Films')).toEqual(['May', 'March']), {
      timeout: SOCKET_RECONNECT_DEADLINE_MS,
    })
    expect(isLive(home, FILMS.id)).toBe(true)
  })

  it.each([
    ['TheServerDropsASubscription', dropSubscription],
    ['TheSocketCloses', closeSocket],
  ])('shouldReadHomeAgainOnReturnWhenDuringATitle%s', async (_cause, interrupt) => {
    const home = serveHome({ films: [film('March', 20)] })
    const { router } = await openHome(home)
    await goTo(router, '/movie/March')
    await screen.findByRole('heading', { level: 1, name: 'March' })
    home.shelves.set(FILMS.id, [film('May', 21), film('March', 20)])
    const subscribes = home.socket.state.subscribes.length
    interrupt(home)
    await waitFor(() => expect(home.socket.state.subscribes.length).toBeGreaterThan(subscribes), {
      timeout: SOCKET_RECONNECT_DEADLINE_MS,
    })

    await goBack(router)

    await waitFor(() => expect(shelf('Films')).toEqual(['May', 'March']))
    await waitFor(() => expect(isLive(home, FILMS.id)).toBe(true))
  })

  it('shouldFollowALibraryThatIsAddedAndLetGoOfOneThatIsRemoved', async () => {
    const home = serveHome({ films: [film('March', 20)] })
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

    publish(home, extras.id, 'May', film('May', 21))
    await waitFor(() => expect(shelf('Extras')).toEqual(['May']))
  })

  it('shouldShowNothingFromTheLastProfileAfterASwitch', async () => {
    const home = serveHome({ films: [film('March', 20)] })
    const { router, apolloClient } = await openHome(home)
    const answer = deferred()
    home.held = answer.promise
    home.profile = 'sam'
    home.shelves.set(FILMS.id, [film('April', 10)])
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

    publish(home, FILMS.id, 'May', film('May', 21))
    await waitFor(() => expect(shelf('Films')).toEqual(['May', 'April']))
  })

  it('shouldHideOnlyTheRefusedShelfUntilARetryIsAllowed', async () => {
    const home = serveHome({
      films: [film('March', 20)],
      shows: [recentlyAddedEdge({ target: seriesTarget(), addedAt: '2026-08-01T00:00:00Z' })],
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

  it('shouldNotShowAShelfOnReturnThatWasRefusedDuringATitle', async () => {
    const home = serveHome({ films: [film('March', 20)], shows: [recentlyAddedEdge()] })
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
    answer.resolve()

    await waitFor(() => expect(shelf('Films')).toEqual(['March']))
  })

  it('shouldKeepAShelfWhoseSubscriptionFailsAndFollowItAgainWithTheNextRead', async () => {
    const home = serveHome({ films: [film('March', 20)] })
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
  })
})

describe('focus on the live Recently added shelves', () => {
  const card = (name: string) => screen.getByRole('link', { name: new RegExp(name) })
  const series = { id: 'line', title: 'Northern Line' }

  it('shouldStayOnACardThatMovesAndOpensAnotherTarget', async () => {
    const home = serveHome({
      shows: [
        recentlyAddedEdge({ target: seriesTarget({ id: 'other', title: 'Other' }) }),
        recentlyAddedEdge({ target: seriesTarget(series), addedAt: '2026-08-01T00:00:00Z' }),
      ],
    })
    await openHome(home)
    act(() => card('Northern Line').focus())

    publish(
      home,
      SHOWS.id,
      'line',
      recentlyAddedEdge({
        target: seasonTarget({ series }),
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
    const home = serveHome({ films: [film('May', 21), film('March', 20)] })
    await openHome(home)
    act(() => card(leaves).focus())

    publish(home, FILMS.id, leaves, null)

    await waitFor(() => expect(shelf('Films')).toEqual([focused]))
    expect(card(focused)).toHaveFocus()
  })

  it('shouldMoveToTheNextShelfWhenItsLastCardLeaves', async () => {
    const home = serveHome({
      films: [film('March', 20)],
      shows: [recentlyAddedEdge({ target: seriesTarget(series) })],
    })
    await openHome(home)
    act(() => card('March').focus())

    publish(home, FILMS.id, 'March', null)

    await waitFor(() => expect(shelf('Films')).toEqual([]))
    expect(screen.getByRole('link', { name: 'See all' })).toHaveFocus()
  })
})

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
