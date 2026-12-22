import { selectedProfileState } from '../test/selectedProfileStateFixture'
import {
  watchingConnection,
  watchingEpisode,
  watchingMovie,
} from '../test/continueWatchingFixtures'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { graphql, http, HttpResponse } from 'msw'
import { describe, expect, it, vi } from 'vitest'
import { RecentlyAddedShelfFragmentDoc, type HomeQuery } from '../graphql/generated/graphql'
import { deferred } from '../test/deferred'
import {
  answersInTurn,
  answersThenHolds,
  answerWith,
  comeBackOnline,
  comeBackOnlineUntil,
  failsOnceThen,
  heldAnswer,
  networkFailure,
  serverFailure,
} from '../test/graphqlResponses'
import { meFixture, profileFixture } from '../test/meFixture'
import { LIBRARY, edge } from '../test/libraryContentsFixtures'
import { serveGraphqlSocket } from '../test/graphqlSocket'
import { renderAppAt, renderWithProviders } from '../test/render'
import { server } from '../test/server'
import { Home } from './Home'

const ME = meFixture({ scope: 'profile' })

function continueWatchingMovie(overrides: Record<string, unknown> = {}) {
  return {
    __typename: 'Movie',
    id: 'movie-1',
    title: 'Everlight',
    tagline: 'Change begins with a whisper.',
    summary: 'A quiet town discovers a secret.',
    runtime: 142,
    createdOn: '2026-08-26T12:00:00Z',
    genres: [{ id: 'g1', name: 'Drama' }],
    images: [],
    selectedProfileState: selectedProfileState({
      watchStatus: 'IN_PROGRESS',
      watchProgress: { positionSeconds: 10, percentComplete: 5, durationSeconds: 200 },
    }),
    files: [{ id: 'file-1' }],
    ...overrides,
  }
}

function continueWatchingEpisode(overrides: Record<string, unknown> = {}) {
  return {
    __typename: 'Episode',
    id: 'episode-1',
    title: 'Breakage',
    episodeNumber: 5,
    overview: 'The team regroups.',
    runtime: 47,
    images: [],
    selectedProfileState: selectedProfileState({
      watchStatus: 'IN_PROGRESS',
      watchProgress: { positionSeconds: 600, percentComplete: 40, durationSeconds: 1500 },
    }),
    files: [{ id: 'file-2' }],
    season: {
      id: 'season-1',
      seasonNumber: 2,
      series: {
        id: 'series-1',
        title: 'Northern Line',
        tagline: 'Their last resort.',
        summary: 'A crime drama.',
        createdOn: '2026-08-27T09:00:00Z',
        genres: [{ id: 'g2', name: 'Crime' }],
        seasons: [{ id: 's1' }, { id: 's2' }],
        images: [],
      },
    },
    ...overrides,
  }
}

function recentMovie(overrides: Record<string, unknown> = {}) {
  return {
    __typename: 'Movie',
    id: 'movie-2',
    title: 'Grid Movie',
    titleSort: 'Grid Movie',
    releaseDate: '2024-01-01',
    runtime: 90,
    selectedProfileState: selectedProfileState(),
    images: [],
    tagline: null,
    summary: null,
    createdOn: '2026-08-01T00:00:00Z',
    genres: [],
    files: [{ id: 'file-3' }],
    backdropImages: [],
    ...overrides,
  }
}

function recentSeries(overrides: Record<string, unknown> = {}) {
  return {
    __typename: 'Series',
    id: 'series-2',
    title: 'Grid Series',
    titleSort: 'Grid Series',
    firstAirDate: '2020-01-01',
    selectedProfileState: selectedProfileState(),
    images: [],
    tagline: null,
    summary: null,
    createdOn: '2026-08-01T00:00:00Z',
    genres: [],
    seasons: [{ id: 's1' }],
    backdropImages: [],
    ...overrides,
  }
}

function library(overrides: Record<string, unknown> = {}) {
  return {
    __typename: 'Library',
    id: 'lib-movies',
    name: 'Movies',
    type: 'MOVIE',
    items: { edges: [] },
    ...overrides,
  }
}

function homeData(
  overrides: Partial<{ continueWatching: unknown[]; libraries: unknown[] }> = {},
): HomeQuery {
  return {
    continueWatching: watchingConnection(overrides.continueWatching ?? []),
    libraries: overrides.libraries ?? [],
  } as HomeQuery
}

function serve(data: HomeQuery) {
  server.use(
    graphql.query('Me', () => HttpResponse.json({ data: { me: ME } })),
    graphql.query('Libraries', () => HttpResponse.json({ data: { libraries: [] } })),
    graphql.query('Home', () => HttpResponse.json({ data })),
  )
}

function visitLibraryFromHome(
  home: Parameters<typeof graphql.query>[1],
  titles: Parameters<typeof edge>[0][] = [{}],
) {
  server.use(
    graphql.query('Me', () =>
      HttpResponse.json({
        data: {
          me: meFixture({ scope: 'profile', profiles: [profileFixture({ selected: true })] }),
        },
      }),
    ),
    graphql.query('Libraries', () => HttpResponse.json({ data: { libraries: [] } })),
    graphql.query('Home', home),
    graphql.query('LibraryPage', () =>
      HttpResponse.json({
        data: {
          library: {
            __typename: 'Library',
            id: LIBRARY,
            name: 'Movies',
            itemCount: titles.length,
            alphabetIndex: [{ letter: 'A', count: 1 }],
            items: {
              edges: titles.map((title) => edge(title)),
              pageInfo: {
                hasNextPage: false,
                hasPreviousPage: false,
                startCursor: 'cursor-a',
                endCursor: 'cursor-a',
              },
            },
          },
        },
      }),
    ),
  )
  const socket = serveGraphqlSocket()
  const { router } = renderAppAt('/')
  return {
    socket,
    async openLibrary() {
      await act(async () => {
        await router.navigate({
          to: '/library/$libraryId',
          params: { libraryId: LIBRARY },
          search: { by: 'TITLE', direction: 'ASC' },
        })
      })
      await screen.findByRole('link', { name: /Alpha/ })
    },
    async returnHome() {
      await act(async () => {
        await router.navigate({ to: '/' })
      })
    },
  }
}

async function expireRead(start: () => void) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    start()
    await act(() => vi.advanceTimersByTimeAsync(15_000))
  } finally {
    vi.useRealTimers()
  }
}

describe('Home', () => {
  it('shouldOfferRetryAfterAStalledInitialReadAndIgnoreItsLateResult', async () => {
    const stale = heldAnswer(homeData({ continueWatching: [continueWatchingEpisode()] }))
    serve(homeData({ continueWatching: [continueWatchingMovie()] }))
    server.use(graphql.query('Home', stale.answer, { once: true }))
    await expireRead(() => renderWithProviders(<Home />))
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load Home.")
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await screen.findByRole('heading', { name: 'Everlight' })
    await act(async () => stale.release())
    expect(screen.getByRole('heading', { name: 'Everlight' })).toBeVisible()
    expect(screen.queryByRole('link', { name: /Breakage/ })).not.toBeInTheDocument()
  })

  it('shouldReleaseAStalledShelfRetryAndLeaveTheOtherTitlesAvailable', async () => {
    const stale = heldAnswer({ library: library() })
    serve(
      homeData({
        continueWatching: [continueWatchingMovie()],
        libraries: [library({ items: null })],
      }),
    )
    const latest = library({ items: { edges: [{ cursor: '1', node: recentMovie() }] } })
    server.use(
      graphql.query(
        'RecentlyAdded',
        answersInTurn(stale.answer, answerWith({ library: latest })).resolver,
      ),
    )
    const { user } = renderWithProviders(<Home />)
    const retry = await screen.findByRole('button', { name: 'Retry' })
    await expireRead(() => fireEvent.click(retry))
    expect(retry).toHaveAttribute('aria-busy', 'false')
    expect(screen.getByRole('heading', { name: 'Everlight' })).toBeVisible()
    await user.click(retry)
    await screen.findByRole('link', { name: /Grid Movie/ })
    await act(async () => stale.release())
    expect(screen.getByRole('link', { name: /Grid Movie/ })).toBeVisible()
  })

  it('shouldKeepTheResumePositionWhenAShelfRetryReturnsATitleBeingWatched', async () => {
    let homeReads = 0
    const progress = { __typename: 'WatchProgress', percentComplete: 10 }
    const watching = continueWatchingMovie({
      selectedProfileState: selectedProfileState({
        watchStatus: 'IN_PROGRESS',
        watchProgress: { ...progress, positionSeconds: 600, durationSeconds: 6000 },
      }),
    })
    server.use(
      graphql.query('Home', () => {
        homeReads++
        return HttpResponse.json({
          data: homeData({ continueWatching: [watching], libraries: [library({ items: null })] }),
          errors: [
            {
              path: ['libraries', 0, 'items'],
              message: 'Unavailable.',
              extensions: { code: 'UNAVAILABLE' },
            },
          ],
        })
      }),
      graphql.query('RecentlyAdded', () =>
        HttpResponse.json({
          data: {
            library: library({
              items: {
                __typename: 'MediaConnection',
                edges: [
                  {
                    __typename: 'MediaEdge',
                    cursor: watching.id,
                    node: recentMovie({
                      id: watching.id,
                      title: watching.title,
                      files: watching.files,
                      selectedProfileState: selectedProfileState({
                        watchStatus: 'IN_PROGRESS',
                        watchProgress: progress,
                      }),
                    }),
                  },
                ],
              },
            }),
          },
        }),
      ),
    )
    const { user } = renderWithProviders(<Home />)
    await user.click(await screen.findByRole('button', { name: 'Retry' }))
    await screen.findByRole('heading', { name: 'Recently added in Movies' })
    expect(screen.getByRole('link', { name: 'Resume' })).toHaveAttribute(
      'href',
      '/play/file-1?movie=movie-1&position=600',
    )
    expect(screen.getByText('1h 30m left')).toBeVisible()
    expect(homeReads).toBe(1)
  })

  it('shouldKeepTheLastShelfAndReadAgainWhenAnOnlineRefreshStalls', async () => {
    serve(homeData({ continueWatching: [continueWatchingMovie()] }))
    renderAppAt('/')
    await screen.findByRole('heading', { name: 'Everlight' })
    const stale = heldAnswer(homeData())
    const latest = homeData({ continueWatching: [continueWatchingEpisode()] })
    server.use(graphql.query('Home', answersInTurn(stale.answer, answerWith(latest)).resolver))
    await expireRead(comeBackOnline)
    expect(screen.getByRole('heading', { name: 'Everlight' })).toBeVisible()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    comeBackOnline()
    await screen.findByRole('link', { name: /Breakage/ })
    await act(async () => stale.release())
    expect(screen.getByRole('link', { name: /Breakage/ })).toBeVisible()
  })

  it('shouldUseTheFirstExplanationInShelfOrderAndHandPanelFocusToTheFirstRecoveredCard', async () => {
    const pending = deferred()
    const error = (path: (string | number)[], message: string) => ({
      path,
      message,
      extensions: { code: 'UNAVAILABLE' },
    })
    const libraries = [
      library({ id: 'b', name: 'Films', items: null }),
      library({ id: 'a', name: 'TV', items: null }),
    ]
    server.use(
      graphql.query('Home', () =>
        HttpResponse.json({
          data: { continueWatching: null, libraries },
          errors: [
            error(['libraries', 1, 'items'], 'Second error.'),
            error(['libraries', 0, 'items'], 'First error.'),
            error(['continueWatching'], '  '),
          ],
        }),
      ),
      graphql.query('ContinueWatching', async () => {
        await pending.promise
        return HttpResponse.json({ data: { continueWatching: watchingConnection([]) } })
      }),
      graphql.query('RecentlyAdded', ({ variables }) => {
        const id = String(variables.libraryId)
        if (id === 'b')
          return HttpResponse.json({
            data: { library: { __typename: 'Library', id, items: null } },
            errors: [error(['library', 'items'], 'Still offline.')],
          })
        return HttpResponse.json({
          data: {
            library: {
              __typename: 'Library',
              id,
              items: { edges: [{ cursor: '1', node: recentMovie() }] },
            },
          },
        })
      }),
    )
    const { user } = renderWithProviders(<Home />)
    expect(await screen.findByRole('alert')).toHaveTextContent('First error.')
    const panel = screen.getByRole('button', { name: 'Retry' })
    panel.focus()
    await user.keyboard('{Enter}')
    const card = await screen.findByRole('link', { name: /Grid Movie/ })
    expect(card).toHaveFocus()
    const watching = screen.getByRole('group', { name: 'Continue watching' })
    expect(watching).toHaveTextContent("Couldn't load Continue watching.")
    expect(within(watching).getByRole('button', { name: 'Retry' })).toHaveAttribute(
      'aria-disabled',
      'true',
    )
    const films = screen.getByRole('group', { name: 'Recently added in Films' })
    expect(films).toHaveTextContent('Still offline.')
    expect(within(films).getByRole('button', { name: 'Retry' })).toBeEnabled()
    pending.resolve()
    await waitFor(() => expect(watching).not.toBeInTheDocument())
    expect(card).toHaveFocus()
  })

  it.each([
    {
      section: 'RecentlyAdded',
      data: {
        ...homeData(),
        libraries: [library({ items: { edges: [{ __typename: 'MediaEdge', node: null }] } })],
      },
      path: ['libraries', 0, 'items', 'edges', 0, 'node', 'genres'],
    },
    {
      section: 'ContinueWatching',
      data: {
        ...homeData({ libraries: [library()] }),
        continueWatching: { edges: [{ __typename: 'ContinueWatchingEdge', node: null }] },
      },
      path: ['continueWatching', 'edges', 0, 'node', 'genres'],
    },
  ])('shouldOfferRetryWhenAFieldErrorRemovesTheOnlyTitleIn$section', async ({ data, path }) => {
    server.use(
      graphql.query('Home', () =>
        HttpResponse.json({
          data,
          errors: [{ path, message: 'Genres unavailable.', extensions: { code: 'UNAVAILABLE' } }],
        }),
      ),
    )
    renderWithProviders(<Home />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Genres unavailable.')
    expect(screen.getByRole('button', { name: 'Retry' })).toBeVisible()
    expect(screen.queryByText('Nothing to watch yet.')).not.toBeInTheDocument()
  })

  it('shouldKeepTheShelfWhenAFieldErrorRemovesItsOnlyTitleOnRefresh', async () => {
    const shelf = { edges: [{ __typename: 'MediaEdge', cursor: 'm', node: recentMovie() }] }
    serve(homeData({ libraries: [library({ items: shelf })] }))
    renderAppAt('/')
    await screen.findByRole('link', { name: /Grid Movie/ })
    server.use(
      graphql.query('Home', () =>
        HttpResponse.json({
          data: homeData({
            continueWatching: [continueWatchingMovie()],
            libraries: [library({ items: { edges: [{ ...shelf.edges[0], node: null }] } })],
          }),
          errors: [
            {
              path: ['libraries', 0, 'items', 'edges', 0, 'node', 'genres'],
              message: 'Genres unavailable.',
              extensions: { code: 'UNAVAILABLE' },
            },
          ],
        }),
      ),
    )
    comeBackOnline()
    await screen.findByRole('heading', { name: 'Continue watching' })
    expect(screen.getByRole('link', { name: /Grid Movie/ })).toBeVisible()
  })

  it('shouldKeepUsableTitlesWhenOptionalFieldsFailAndUseTheNamedShelfFallback', async () => {
    server.use(
      graphql.query('Home', () =>
        HttpResponse.json({
          data: homeData({
            continueWatching: [continueWatchingMovie({ selectedProfileState: null })],
            libraries: [
              library({ items: null }),
              library({
                id: 'shows',
                name: 'TV',
                items: { edges: [{ cursor: '1', node: recentMovie({ summary: null }) }] },
              }),
            ],
          }),
          errors: [
            {
              path: ['libraries', 1, 'items', 'edges', 0, 'node', 'summary'],
              message: 'Synopsis unavailable.',
              extensions: { code: 'UNAVAILABLE' },
            },
            {
              path: ['continueWatching', 'edges', 0, 'node', 'selectedProfileState'],
              message: 'Progress unavailable.',
              extensions: { code: 'UNAVAILABLE' },
            },
            { path: ['libraries', 0, 'items'], message: '  ', extensions: { code: 'UNAVAILABLE' } },
          ],
        }),
      ),
    )
    renderWithProviders(<Home />)
    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't load recently added titles in Movies.",
    )
    expect(screen.getByRole('heading', { name: 'Continue watching' })).toBeVisible()
    expect(screen.getByRole('link', { name: /Grid Movie/ })).toBeVisible()
  })

  it('shouldForgetDependentShelvesWhenTheLibraryListIsRefused', async () => {
    serve(
      homeData({
        libraries: [library({ items: { edges: [{ cursor: 'm', node: recentMovie() }] } })],
      }),
    )
    const {
      apolloClient: { cache },
    } = renderAppAt('/')
    const shelf = () =>
      cache.readFragment({
        id: cache.identify(library()),
        fragment: RecentlyAddedShelfFragmentDoc,
        fragmentName: 'RecentlyAddedShelf',
      })
    await screen.findByRole('heading', { name: 'Grid Movie' })
    expect(shelf()?.items?.edges).toHaveLength(1)
    server.use(
      graphql.query('Home', () =>
        HttpResponse.json({
          data: { continueWatching: watchingConnection([]), libraries: null },
          errors: [
            { path: ['libraries'], message: 'Access removed.', extensions: { code: 'FORBIDDEN' } },
          ],
        }),
      ),
    )
    comeBackOnline()
    expect(await screen.findByRole('alert')).toHaveTextContent('Access removed.')
    expect(screen.queryByTestId('billboard-hero')).not.toBeInTheDocument()
    expect(shelf()?.items ?? null).toBeNull()
  })

  it('shouldKeepOnlyTheMembershipOfAStaleShelfWhenItsMovieAlsoArrivesInWatching', async () => {
    const initial = homeData({
      libraries: [library({ items: { edges: [{ cursor: 'm', node: recentMovie() }] } })],
    })
    server.use(
      graphql.query('Me', () => HttpResponse.json({ data: { me: ME } })),
      graphql.query('Libraries', () => HttpResponse.json({ data: { libraries: [] } })),
      graphql.query(
        'Home',
        answersInTurn(answerWith(initial), () =>
          HttpResponse.json({
            data: homeData({
              continueWatching: [continueWatchingMovie({ id: 'movie-2', title: 'Updated' })],
              libraries: [library({ items: null })],
            }),
            errors: [
              {
                path: ['libraries', 0, 'items'],
                extensions: { code: 'INTERNAL' },
                message: 'Unavailable.',
              },
            ],
          }),
        ).resolver,
      ),
    )
    renderAppAt('/')
    await screen.findByRole('heading', { name: 'Grid Movie' })
    comeBackOnline()
    await screen.findByRole('heading', { name: 'Continue watching' })
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Updated')
    expect(screen.getByRole('link', { name: /^Updated 2024/ })).toHaveAttribute(
      'href',
      '/movie/movie-2',
    )
  })

  it('shouldKeepWatchingWhenTheLibraryListFailsInTheSameResponse', async () => {
    server.use(
      graphql.query('Home', () =>
        HttpResponse.json({
          data: {
            continueWatching: watchingConnection([continueWatchingMovie()]),
            libraries: null,
          },
          errors: [
            {
              message: 'Storage is offline.',
              path: ['libraries'],
              extensions: { code: 'UNAVAILABLE' },
            },
          ],
        }),
      ),
    )
    renderWithProviders(<Home />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Storage is offline.')
    expect(screen.getByRole('heading', { name: 'Continue watching' })).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Sign out' })).not.toBeInTheDocument()
  })

  it('shouldKeepRecentlyAddedCachedWhenReturningFromLibrary', async () => {
    const resume = deferred()
    let reads = 0
    const data = homeData({
      libraries: [
        library({
          __typename: 'Library',
          id: LIBRARY,
          items: { edges: [{ cursor: 'movie', node: recentMovie() }] },
        }),
      ],
    })
    const visit = visitLibraryFromHome(async () => {
      reads++
      if (reads > 2) await resume.promise
      return HttpResponse.json({ data })
    })
    await screen.findByRole('heading', { name: 'Grid Movie' })
    await waitFor(() => expect(reads).toBe(2))
    await visit.openLibrary()
    await waitFor(() => expect(visit.socket.isLive('LibraryItemAdded')).toBe(true))
    try {
      await visit.returnHome()
      expect(await screen.findByRole('heading', { name: 'Grid Movie' })).toBeInTheDocument()
      expect(reads).toBe(2)
    } finally {
      resume.resolve()
    }
  })

  it('shouldLeaveTitlesRemovedInTheirLibraryOffBothShelvesWhenReturningHome', async () => {
    const resume = deferred()
    let reads = 0
    const removed = { id: 'movie-2', title: 'Grid Movie' }
    const kept = {
      id: 'movie-3',
      title: 'Kept Movie',
      files: [{ id: 'file-1' }],
      selectedProfileState: watchingMovie({ id: 'movie-3', orderKey: null }).selectedProfileState,
    }
    const episode = watchingEpisode({ id: 'episode-1', orderKey: null })
    const data = homeData({
      continueWatching: [episode, continueWatchingMovie(removed), continueWatchingMovie(kept)],
      libraries: [
        library({
          id: LIBRARY,
          items: {
            edges: [
              { __typename: 'MediaEdge', cursor: 'removed', node: recentMovie() },
              { __typename: 'MediaEdge', cursor: 'kept', node: recentMovie(kept) },
            ],
          },
        }),
      ],
    })
    const visit = visitLibraryFromHome(async () => {
      reads++
      if (reads > 2) await resume.promise
      return HttpResponse.json({ data })
    }, [{}, removed])
    await screen.findByRole('link', { name: new RegExp(episode.title) })
    await waitFor(() => expect(reads).toBe(2))
    await visit.openLibrary()
    await waitFor(() => expect(visit.socket.isLive('LibraryItemRemoved')).toBe(true))
    for (const [itemId, kind] of [
      [episode.season.series.id, 'SERIES'],
      [removed.id, 'MOVIE'],
    ]) {
      visit.socket.publish('LibraryItemRemoved', {
        data: { change: { __typename: 'RemovedLibraryItem', libraryId: LIBRARY, itemId, kind } },
      })
    }
    await waitFor(() => expect(screen.queryByText(removed.title)).not.toBeInTheDocument())
    try {
      await visit.returnHome()
      expect(await screen.findByRole('link', { name: 'Resume' })).toHaveAttribute(
        'href',
        '/play/file-1?movie=movie-3&position=600',
      )
      expect(screen.getAllByRole('link', { name: /Kept Movie/ })).toHaveLength(2)
      expect(
        screen.queryByRole('link', { name: new RegExp(episode.title) }),
      ).not.toBeInTheDocument()
      expect(screen.queryByText(removed.title)).not.toBeInTheDocument()
      expect(reads).toBe(2)
    } finally {
      resume.resolve()
    }
  })

  it('shouldPlayARecentMovieWhenItsFirstFileIsNull', async () => {
    serve(
      homeData({
        libraries: [
          library({
            items: {
              edges: [
                { cursor: 'movie', node: recentMovie({ files: [null, { id: 'available' }] }) },
              ],
            },
          }),
        ],
      }),
    )
    renderAppAt('/')
    expect(await screen.findByRole('link', { name: 'Play' })).toHaveAttribute(
      'href',
      '/play/available?movie=movie-2',
    )
  })

  it.each([
    {
      make: continueWatchingMovie,
      title: 'Everlight',
      action: 'Resume',
      mediaTitle: 'movie=movie-1',
      position: 10,
    },
    {
      make: continueWatchingEpisode,
      title: 'Breakage',
      action: 'Resume S2 E5',
      mediaTitle: 'episode=episode-1',
      position: 600,
    },
  ])(
    'shouldLinkTheBillboardAndShelfToAnAvailableFileFor$action',
    async ({ make, title, action, mediaTitle, position }) => {
      serve(homeData({ continueWatching: [make({ files: [null, { id: 'available' }] })] }))
      renderAppAt('/')
      const href = `/play/available?${mediaTitle}&position=${position}`
      expect(await screen.findByRole('link', { name: action })).toHaveAttribute('href', href)
      expect(screen.getByRole('link', { name: new RegExp(title) })).toHaveAttribute('href', href)
    },
  )

  it('guides an eligible admin to creation only for a successfully empty inventory', async () => {
    serve(homeData())
    server.use(
      graphql.query('Me', () =>
        HttpResponse.json({ data: { me: meFixture({ scope: 'profile', serverAdmin: true }) } }),
      ),
    )
    renderAppAt('/')
    expect(await screen.findByRole('link', { name: 'Add library' })).toHaveAttribute(
      'href',
      '/settings/server/libraries/new',
    )
  })

  it('does not mistake existing libraries with no indexed media for a new server', async () => {
    serve(homeData({ libraries: [library()] }))
    server.use(
      graphql.query('Me', () =>
        HttpResponse.json({ data: { me: meFixture({ scope: 'profile', serverAdmin: true }) } }),
      ),
    )
    renderAppAt('/')
    await screen.findByText('Nothing to watch yet.')
    expect(screen.queryByRole('link', { name: 'Add library' })).not.toBeInTheDocument()
  })

  it('gives regular users helpful empty-state copy without admin actions', async () => {
    serve(homeData())
    renderAppAt('/')
    await screen.findByText('Ask your server admin to add a library.')
    expect(screen.queryByRole('link', { name: 'Add library' })).not.toBeInTheDocument()
  })
  it('shouldWaitForTheAccountBeforeChoosingTheEmptyLibraryGuidance', async () => {
    const account = deferred()
    server.use(
      graphql.query('Home', () => HttpResponse.json({ data: homeData() })),
      graphql.query('Me', async () => {
        await account.promise
        return HttpResponse.json({
          data: { me: meFixture({ scope: 'profile', serverAdmin: true }) },
        })
      }),
    )
    renderWithProviders(<Home />)

    expect(await screen.findByRole('status', { name: 'Loading your account' })).toBeInTheDocument()
    expect(screen.queryByText('Ask your server admin to add a library.')).not.toBeInTheDocument()

    account.resolve()

    expect(await screen.findByRole('link', { name: 'Add library' })).toBeInTheDocument()
    expect(screen.queryByText('Ask your server admin to add a library.')).not.toBeInTheDocument()
  })

  it('shouldOfferRetryWhenTheAccountFailsBehindAnEmptyInventory', async () => {
    const account = failsOnceThen({ me: meFixture({ scope: 'profile', serverAdmin: true }) })
    server.use(
      graphql.query('Home', () => HttpResponse.json({ data: homeData() })),
      graphql.query('Me', account.resolver),
    )
    const { user } = renderWithProviders(<Home />)

    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load your account.")
    expect(screen.queryByText('Ask your server admin to add a library.')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByRole('link', { name: 'Add library' })).toBeInTheDocument()
  })

  it('omits empty recently-added sections when there is content elsewhere', async () => {
    serve(
      homeData({
        continueWatching: [continueWatchingMovie()],
        libraries: [library({ name: 'Empty library' })],
      }),
    )
    renderAppAt('/')
    await screen.findByRole('heading', { name: 'Everlight' })
    expect(
      screen.queryByRole('heading', { name: 'Recently added in Empty library' }),
    ).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'See all' })).not.toBeInTheDocument()
  })

  it('shows content from a second library of the same type when the first is empty', async () => {
    serve(
      homeData({
        libraries: [
          library({ id: 'empty', name: 'Empty movies' }),
          library({
            id: 'family',
            name: 'Family movies',
            items: {
              edges: [{ cursor: 'family-film', node: recentMovie({ title: 'Family Film' }) }],
            },
          }),
        ],
      }),
    )
    renderAppAt('/')
    await screen.findByRole('heading', { name: 'Family Film' })
    expect(
      screen.getByRole('heading', { name: 'Recently added in Family movies' }),
    ).toBeInTheDocument()
    expect(screen.queryByText('Nothing to watch yet.')).not.toBeInTheDocument()
  })

  it('shouldRetryHomeAfterItFailsToLoad', async () => {
    const home = failsOnceThen(homeData({ continueWatching: [continueWatchingMovie()] }))
    server.use(
      graphql.query('Me', () => HttpResponse.json({ data: { me: ME } })),
      graphql.query('Libraries', () => HttpResponse.json({ data: { libraries: [] } })),
      graphql.query('Home', home.resolver),
    )
    const { user } = renderAppAt('/')

    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load Home.")
    expect(screen.queryByText(/try again/i)).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByRole('heading', { name: 'Everlight' })).toBeInTheDocument()
    expect(home.calls).toBe(2)
  })

  it('shouldKeepTheShelvesOnScreenWhileHomeReadsThemAgain', async () => {
    const home = answersThenHolds(
      homeData({ continueWatching: [continueWatchingMovie()] }),
      homeData({ continueWatching: [continueWatchingMovie(), continueWatchingEpisode()] }),
    )
    server.use(
      graphql.query('Me', () => HttpResponse.json({ data: { me: ME } })),
      graphql.query('Libraries', () => HttpResponse.json({ data: { libraries: [] } })),
      graphql.query('Home', home.resolver),
    )
    renderAppAt('/')
    const shelf = await screen.findByRole('heading', { name: 'Continue watching' })

    comeBackOnline()
    await waitFor(() => expect(home.calls).toBe(2))
    expect(shelf).toBeInTheDocument()
    home.release()

    expect(await screen.findByRole('link', { name: /Breakage/ })).toBeInTheDocument()
    expect(shelf).toBeInTheDocument()
  })

  it.each([
    ['NetworkError', networkFailure],
    ['ServerError', serverFailure],
  ])('shouldKeepTheShelvesWhenReadingThemAgainEndsInA%s', async (_kind, failure) => {
    const fresh = heldAnswer(
      homeData({ continueWatching: [continueWatchingMovie(), continueWatchingEpisode()] }),
    )
    const home = answersInTurn(
      answerWith(homeData({ continueWatching: [continueWatchingMovie()] })),
      failure,
      fresh.answer,
    )
    server.use(
      graphql.query('Me', () => HttpResponse.json({ data: { me: ME } })),
      graphql.query('Libraries', () => HttpResponse.json({ data: { libraries: [] } })),
      graphql.query('Home', home.resolver),
    )
    renderAppAt('/')
    const shelf = await screen.findByRole('heading', { name: 'Continue watching' })

    await comeBackOnlineUntil(home, 3)
    expect(shelf).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /Breakage/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    fresh.release()

    expect(await screen.findByRole('link', { name: /Breakage/ })).toBeInTheDocument()
    expect(shelf).toBeInTheDocument()
  })

  it('shouldShowHomeOnceTheBrowserComesBackOnlineAfterAFailedFirstRead', async () => {
    const home = answersInTurn(
      networkFailure,
      answerWith(homeData({ continueWatching: [continueWatchingMovie()] })),
    )
    server.use(
      graphql.query('Me', () => HttpResponse.json({ data: { me: ME } })),
      graphql.query('Libraries', () => HttpResponse.json({ data: { libraries: [] } })),
      graphql.query('Home', home.resolver),
    )
    renderAppAt('/')
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load Home.")

    comeBackOnline()

    expect(await screen.findByRole('heading', { name: 'Everlight' })).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shouldShowTheRefusalWhenReadingHomeAgainIsForbidden', async () => {
    const home = answersInTurn(
      answerWith(homeData({ continueWatching: [continueWatchingMovie()] })),
      () =>
        HttpResponse.json({
          errors: [{ message: 'This Profile is not shared.', extensions: { code: 'FORBIDDEN' } }],
        }),
    )
    server.use(
      graphql.query('Me', () => HttpResponse.json({ data: { me: ME } })),
      graphql.query('Libraries', () => HttpResponse.json({ data: { libraries: [] } })),
      graphql.query('Home', home.resolver),
    )
    renderAppAt('/')
    await screen.findByRole('heading', { name: 'Continue watching' })

    comeBackOnline()

    expect(await screen.findByRole('alert')).toHaveTextContent('This Profile is not shared.')
    expect(screen.queryByRole('heading', { name: 'Continue watching' })).not.toBeInTheDocument()
  })

  it.each(['reconnect', 'retry'])('shouldKeepRefusedHomeHiddenDuring%s', async (recovery) => {
    const data = homeData({ continueWatching: [continueWatchingMovie()] })
    const fresh = heldAnswer(data)
    const refused = () =>
      HttpResponse.json({
        errors: [{ message: 'This Profile is not shared.', extensions: { code: 'FORBIDDEN' } }],
      })
    const home = answersInTurn(answerWith(data), refused, fresh.answer)
    server.use(
      graphql.query('Me', () => HttpResponse.json({ data: { me: ME } })),
      graphql.query('Libraries', () => HttpResponse.json({ data: { libraries: [] } })),
      graphql.query('Home', home.resolver),
    )
    const { user } = renderAppAt('/')
    await screen.findByRole('heading', { name: 'Continue watching' })
    comeBackOnline()
    expect(await screen.findByRole('alert')).toHaveTextContent('This Profile is not shared.')

    if (recovery === 'retry') await user.click(screen.getByRole('button', { name: 'Retry' }))
    else comeBackOnline()
    const retry = await screen.findByRole('button', { name: 'Retry', busy: true })
    expect(screen.queryByRole('heading', { name: 'Continue watching' })).not.toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('This Profile is not shared.')
    try {
      expect(retry).toHaveAttribute('aria-disabled', 'true')
    } finally {
      fresh.release()
    }
    expect(await screen.findByRole('heading', { name: 'Continue watching' })).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shouldSignInAgainWhenReadingHomeAgainFindsTheSessionGone', async () => {
    const home = answersInTurn(
      answerWith(homeData({ continueWatching: [continueWatchingMovie()] })),
      () => HttpResponse.json({ code: 'AUTHENTICATION_REQUIRED' }, { status: 401 }),
    )
    server.use(
      graphql.query('Me', () => HttpResponse.json({ data: { me: ME } })),
      graphql.query('Libraries', () => HttpResponse.json({ data: { libraries: [] } })),
      graphql.query('Home', home.resolver),
    )
    const { router } = renderAppAt('/')
    await screen.findByRole('heading', { name: 'Continue watching' })

    comeBackOnline()

    await waitFor(() => expect(router.state.location.pathname).toBe('/login'))
    expect(router.state.location.search).toEqual({ redirect: '/' })
  })

  it('shouldShowTheServersWordsWhenHomeFails', async () => {
    server.use(
      graphql.query('Me', () => HttpResponse.json({ data: { me: ME } })),
      graphql.query('Libraries', () => HttpResponse.json({ data: { libraries: [] } })),
      graphql.query('Home', () =>
        HttpResponse.json({
          errors: [{ message: 'Library storage is offline.', extensions: { code: 'UNAVAILABLE' } }],
        }),
      ),
    )
    renderAppAt('/')

    expect(await screen.findByRole('alert')).toHaveTextContent('Library storage is offline.')
  })

  it('shouldSignOutFromAFailedHome', async () => {
    let revoked = false
    server.use(
      graphql.query('Me', () => HttpResponse.json({ data: { me: ME } })),
      graphql.query('Libraries', () => HttpResponse.json({ data: { libraries: [] } })),
      graphql.query('Home', () => HttpResponse.json({ errors: [{ message: 'boom' }] })),
      http.post('/api/auth/refresh/revoke', () => {
        revoked = true
        return new HttpResponse(null, { status: 204 })
      }),
    )
    const { router, user } = renderAppAt('/')
    await screen.findByRole('alert')

    await user.click(screen.getByRole('button', { name: 'Sign out' }))

    await waitFor(() => expect(router.state.location.pathname).toBe('/login'))
    expect(revoked).toBe(true)
  })

  it('shows a full empty state when there is nothing anywhere', async () => {
    serve(homeData())
    renderAppAt('/')
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Nothing to watch yet' })).toBeInTheDocument(),
    )
  })

  it('builds the billboard from a Movie in continueWatching, resuming at its saved position', async () => {
    serve(homeData({ continueWatching: [continueWatchingMovie()] }))
    renderAppAt('/')
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Everlight' })).toBeInTheDocument(),
    )
    expect(screen.getByRole('link', { name: 'Resume' })).toHaveAttribute(
      'href',
      '/play/file-1?movie=movie-1&position=10',
    )
  })

  it('shouldSetTheBillboardTaglineBelowTheTitle', async () => {
    serve(homeData({ continueWatching: [continueWatchingMovie()] }))
    renderAppAt('/')
    const title = await screen.findByRole('heading', { level: 1, name: 'Everlight' })
    const tagline = screen.getByText('Change begins with a whisper.')
    expect(title.compareDocumentPosition(tagline) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('builds the billboard from an Episode in continueWatching, reading the parent series', async () => {
    serve(homeData({ continueWatching: [continueWatchingEpisode()] }))
    renderAppAt('/')
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Northern Line' })).toBeInTheDocument(),
    )
    expect(screen.getByRole('link', { name: 'Resume S2 E5' })).toHaveAttribute(
      'href',
      '/play/file-2?episode=episode-1&position=600',
    )
  })

  it('resumes a Continue Watching card at its saved position', async () => {
    serve(homeData({ continueWatching: [continueWatchingMovie(), continueWatchingEpisode()] }))
    renderAppAt('/')
    await waitFor(() => expect(screen.getByText('Continue watching')).toBeInTheDocument())
    expect(screen.getByRole('link', { name: /Breakage/ })).toHaveAttribute(
      'href',
      '/play/file-2?episode=episode-1&position=600',
    )
  })

  it('shouldShowNoCounterOnContinueWatching', async () => {
    serve(homeData({ continueWatching: [continueWatchingMovie(), continueWatchingEpisode()] }))
    renderAppAt('/')
    await screen.findByRole('heading', { name: 'Continue watching' })
    expect(screen.queryByText(/\d+ in progress/)).not.toBeInTheDocument()
  })

  it.each([
    ['Episode', /Breakage/, 'S2 E5 · Breakage · 15m left', 40],
    ['Movie', /Everlight/, '3m left', 5],
  ])('shouldPairThe%sCardsTimeLeftWithItsWatchedBar', async (_kind, title, readout, watched) => {
    serve(homeData({ continueWatching: [continueWatchingMovie(), continueWatchingEpisode()] }))
    renderAppAt('/')
    await screen.findByRole('heading', { name: 'Continue watching' })

    const card = screen.getByRole('link', { name: title })
    expect(within(card).getAllByText(readout)).toHaveLength(1)
    expect(within(card).getByRole('progressbar', { name: 'In progress' })).toHaveAttribute(
      'aria-valuenow',
      String(watched),
    )
  })

  it('falls back to the newest recently-added item when continueWatching is empty', async () => {
    serve(
      homeData({
        libraries: [
          library({
            items: {
              edges: [
                {
                  cursor: 'c1',
                  node: recentMovie({ title: 'Older Movie', createdOn: '2026-08-01T00:00:00Z' }),
                },
              ],
            },
          }),
          library({
            id: 'lib-series',
            name: 'Series',
            type: 'SERIES',
            items: {
              edges: [
                {
                  cursor: 'c2',
                  node: recentSeries({ title: 'Fresher Show', createdOn: '2026-08-27T00:00:00Z' }),
                },
              ],
            },
          }),
        ],
      }),
    )
    renderAppAt('/')
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Fresher Show' })).toBeInTheDocument(),
    )
  })

  it('hides the Continue Watching shelf when it is empty', async () => {
    serve(
      homeData({
        continueWatching: [],
        libraries: [library({ items: { edges: [{ cursor: 'c1', node: recentMovie() }] } })],
      }),
    )
    renderAppAt('/')
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Grid Movie' })).toBeInTheDocument(),
    )
    expect(screen.queryByText('Continue watching')).not.toBeInTheDocument()
  })

  it('links a recently-added movie card to its detail page', async () => {
    serve(
      homeData({
        libraries: [library({ items: { edges: [{ cursor: 'c1', node: recentMovie() }] } })],
      }),
    )
    renderAppAt('/')
    await waitFor(() =>
      expect(screen.getByRole('link', { name: /Grid Movie/ })).toHaveAttribute(
        'href',
        '/movie/movie-2',
      ),
    )
  })

  it('links a recently-added series card to its detail page', async () => {
    serve(
      homeData({
        libraries: [
          library({
            id: 'lib-series',
            name: 'Series',
            type: 'SERIES',
            items: { edges: [{ cursor: 'c2', node: recentSeries() }] },
          }),
        ],
      }),
    )
    renderAppAt('/')
    await waitFor(() =>
      expect(screen.getByRole('link', { name: /Grid Series/ })).toHaveAttribute(
        'href',
        '/series/series-2',
      ),
    )
  })

  it('renders a rail for each available library, hiding a missing type', async () => {
    serve(
      homeData({
        continueWatching: [continueWatchingMovie()],
        libraries: [library({ items: { edges: [{ cursor: 'c1', node: recentMovie() }] } })],
      }),
    )
    renderAppAt('/')
    await waitFor(() => expect(screen.getByText('Recently added in Movies')).toBeInTheDocument())
    expect(screen.queryByText(/Recently added in Series/)).not.toBeInTheDocument()
  })
})
