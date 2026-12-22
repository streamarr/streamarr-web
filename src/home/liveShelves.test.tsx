import { act, screen, waitFor, within } from '@testing-library/react'
import { graphql, HttpResponse } from 'msw'
import { describe, expect, it } from 'vitest'
import { watchingConnection, watchingMovie } from '../test/continueWatchingFixtures'
import { deferred } from '../test/deferred'
import { networkFailure } from '../test/graphqlResponses'
import { serveGraphqlSocket } from '../test/graphqlSocket'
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
    watching: [] as unknown[],
    reads: 0,
    socket: serveGraphqlSocket(),
  }
  server.use(
    graphql.query('Me', () =>
      HttpResponse.json({
        data: {
          me: meFixture({ scope: 'profile', profiles: [profileFixture({ selected: true })] }),
        },
      }),
    ),
    graphql.query('Libraries', () => HttpResponse.json({ data: { libraries: [FILMS, SHOWS] } })),
    graphql.query('Home', () => {
      home.reads++
      return HttpResponse.json({
        data: {
          continueWatching: watchingConnection(home.watching),
          libraries: [FILMS, SHOWS].map((library) => ({
            __typename: 'Library',
            ...library,
            recentlyAdded: recentlyAddedShelf(home.shelves.get(library.id), { hasNextPage }),
          })),
        },
      })
    }),
  )
  return home
}

type ServedHome = ReturnType<typeof serveHome>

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
