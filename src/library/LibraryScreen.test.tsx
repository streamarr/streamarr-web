import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { graphql, HttpResponse, type GraphQLQuery } from 'msw'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import type {
  LibraryPageQuery,
  LibraryPageQueryVariables,
  WatchStatus,
} from '../graphql/generated/graphql'
import {
  intersectionObserverInstances,
  JSDOM_GRID_HEIGHT,
  JSDOM_ROW_HEIGHT,
  resizeObserverInstances,
} from '../../vitest.setup'
import { selectedProfileState } from '../test/selectedProfileStateFixture'
import { deferred } from '../test/deferred'
import { failsOnceThen, invalidIdResponse } from '../test/graphqlResponses'
import { renderWithProviders } from '../test/render'
import { server } from '../test/server'
import { LibraryScreen, type LibrarySearch } from './LibraryScreen'

const LIBRARY_ID = '11111111-1111-1111-1111-111111111111'

function movieNode(
  overrides: Partial<{
    id: string
    title: string
    watchStatus: WatchStatus
    percentComplete: number | null
  }> = {},
) {
  return {
    __typename: 'Movie' as const,
    id: overrides.id ?? '1',
    title: overrides.title ?? 'Everlight',
    titleSort: overrides.title ?? 'Everlight',
    releaseDate: '2024-01-01',
    runtime: 100,
    selectedProfileState: selectedProfileState({
      watchStatus: overrides.watchStatus,
      watchProgress:
        overrides.percentComplete != null ? { percentComplete: overrides.percentComplete } : null,
    }),
    images: [],
  }
}

function seriesNode(overrides: Partial<{ id: string; title: string }> = {}) {
  return {
    __typename: 'Series' as const,
    id: overrides.id ?? 's-1',
    title: overrides.title ?? 'Northern Line',
    titleSort: overrides.title ?? 'Northern Line',
    firstAirDate: '2017-07-21',
    seasons: [{ id: 'season-1' }],
    selectedProfileState: selectedProfileState(),
    images: [],
  }
}

function libraryData(
  overrides: {
    edges?: { cursor: string; node: ReturnType<typeof movieNode> | ReturnType<typeof seriesNode> }[]
    hasNextPage?: boolean
    alphabetIndex?: LibraryPageQuery['library']['alphabetIndex']
  } = {},
): LibraryPageQuery & {
  library: { __typename: 'Library'; items: NonNullable<LibraryPageQuery['library']['items']> }
} {
  return {
    library: {
      __typename: 'Library',
      id: LIBRARY_ID,
      name: 'Movies',
      itemCount: overrides.alphabetIndex?.reduce((sum, entry) => sum + entry.count, 0) ?? 3,
      alphabetIndex: overrides.alphabetIndex ?? [
        { letter: 'A', count: 1 },
        { letter: 'E', count: 1 },
        { letter: 'N', count: 1 },
      ],
      items: {
        edges: (overrides.edges ?? [{ cursor: 'c1', node: movieNode() }]).map((edge) => ({
          __typename: 'MediaEdge' as const,
          ...edge,
          orderKey: edge.node.title,
        })),
        pageInfo: {
          hasNextPage: overrides.hasNextPage ?? false,
          hasPreviousPage: false,
          startCursor: overrides.edges ? (overrides.edges[0]?.cursor ?? null) : 'c1',
          endCursor: overrides.edges ? (overrides.edges.at(-1)?.cursor ?? null) : 'c1',
        },
      },
    },
  }
}

// One title per row in jsdom, so a row index is a title index.
function titledEdges(count: number) {
  return Array.from({ length: count }, (_, index) => {
    const id = String(index).padStart(2, '0')
    return { cursor: `c${id}`, node: movieNode({ id, title: `Title ${id}` }) }
  })
}

// jsdom lays out no grid tracks; the rows report this many columns instead, until changed.
function rowColumns(initial: number) {
  let tracks = initial
  const computedStyle = window.getComputedStyle.bind(window)
  vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) =>
    element.hasAttribute('data-index')
      ? ({
          gridTemplateColumns: Array.from({ length: tracks }, () => '100px').join(' '),
          rowGap: '',
        } as unknown as CSSStyleDeclaration)
      : computedStyle(element, pseudo),
  )
  return {
    set(next: number) {
      tracks = next
    },
  }
}

function twoColumnRows() {
  rowColumns(2)
}

const DEFAULT_SEARCH: LibrarySearch = { by: 'ADDED', direction: 'DESC' }

const LIBRARY_OF_1799: LibraryPageQuery['library']['alphabetIndex'] = [
  { letter: 'A', count: 1000 },
  { letter: 'E', count: 799 },
]

function Harness({
  initialSearch = DEFAULT_SEARCH,
  onSearchChange,
}: {
  initialSearch?: LibrarySearch
  onSearchChange?: (search: LibrarySearch) => void
}) {
  const [search, setSearch] = useState(initialSearch)
  return (
    <LibraryScreen
      libraryId={LIBRARY_ID}
      search={search}
      onSearchChange={(next) => {
        onSearchChange?.(next)
        setSearch(next)
      }}
    />
  )
}

describe('LibraryScreen', () => {
  it.each([
    { cause: 'null', errors: undefined, message: "Couldn't load this library." },
    {
      cause: 'field error',
      errors: [
        {
          path: ['library', 'items'],
          message: 'Titles unavailable.',
          extensions: { code: 'UNAVAILABLE' },
        },
      ],
      message: 'Titles unavailable.',
    },
  ])('shouldRetireTheOldGridOnceTheNewFilterFails($cause)', async ({ errors, message }) => {
    const pending = deferred()
    const initial = libraryData()
    server.use(
      graphql.query<GraphQLQuery, LibraryPageQueryVariables>(
        'LibraryPage',
        async ({ variables }) => {
          if (!variables.filter?.watchStatus) return HttpResponse.json({ data: initial })
          await pending.promise
          return HttpResponse.json({
            data: { library: { ...initial.library, items: null } },
            errors,
          })
        },
      ),
    )
    const { user } = renderWithProviders(<Harness />)
    await screen.findByText('Everlight')
    await user.click(screen.getByRole('button', { name: 'Unwatched' }))
    expect(screen.getByText('Everlight')).toBeVisible()
    pending.resolve()
    expect(await screen.findByRole('alert')).toHaveTextContent(message)
    expect(screen.queryByText('Everlight')).not.toBeInTheDocument()
    expect(screen.queryByText('No items match this filter.')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeVisible()
    server.use(
      graphql.query<GraphQLQuery, LibraryPageQueryVariables>('LibraryPage', ({ variables }) =>
        HttpResponse.json({
          data:
            variables.filter?.watchStatus === 'UNWATCHED' ? libraryData({ edges: [] }) : initial,
        }),
      ),
    )
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('No items match this filter.')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Unwatched', pressed: true })).toBeVisible()
  })

  it('shouldOfferRetryInsteadOfAnEmptyLibraryWhenOnlyTheNameArrives', async () => {
    const { library } = libraryData()
    server.use(
      graphql.query('LibraryPage', () =>
        HttpResponse.json({ data: { library: { ...library, items: null } } }),
      ),
    )
    const { user } = renderWithProviders(<Harness />)
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load this library.")
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeVisible()
    expect(screen.queryByText('No items match this filter.')).not.toBeInTheDocument()
    server.use(
      graphql.query('LibraryPage', () => HttpResponse.json({ data: libraryData({ edges: [] }) })),
    )
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('No items match this filter.')).toBeVisible()
  })

  it('shouldExplainAFailedFirstPageEvenWhenTheLibraryNameIsAvailable', async () => {
    const { library } = libraryData()
    server.use(
      graphql.query('LibraryPage', () =>
        HttpResponse.json({
          data: { library: { ...library, items: null } },
          errors: [
            {
              path: ['library', 'items'],
              message: 'Storage is offline.',
              extensions: { code: 'UNAVAILABLE' },
            },
          ],
        }),
      ),
    )
    renderWithProviders(<Harness />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Storage is offline.')
    expect(screen.getByRole('button', { name: 'Retry' })).toBeVisible()
    expect(screen.queryByText('No items match this filter.')).not.toBeInTheDocument()
  })

  it('shouldShowHashFirstWhenTheServerListsItLast', async () => {
    const data = libraryData()
    data.library.alphabetIndex.push({ letter: 'HASH', count: 2 })
    server.use(graphql.query('LibraryPage', () => HttpResponse.json({ data })))
    renderWithProviders(<Harness initialSearch={{ by: 'TITLE', direction: 'ASC' }} />)

    const rail = await screen.findByRole('navigation', { name: 'Jump to letter' })

    expect(
      within(rail)
        .getAllByRole('button')
        .map((button) => button.textContent),
    ).toEqual(['#', 'A', 'E', 'N'])
  })

  it.each([
    { by: 'ADDED', direction: 'DESC', letter: 'N' },
    { by: 'TITLE', direction: 'ASC', letter: 'N', watchStatus: 'UNWATCHED' },
  ] satisfies LibrarySearch[])(
    'ignores a hidden letter constraint in initial search state: %j',
    async (initialSearch) => {
      server.use(
        graphql.query<GraphQLQuery, LibraryPageQueryVariables>('LibraryPage', ({ variables }) =>
          HttpResponse.json({
            data: libraryData({
              edges: variables.filter?.startLetter
                ? []
                : [{ cursor: 'a', node: movieNode({ title: 'Available Alpha' }) }],
            }),
          }),
        ),
      )
      renderWithProviders(<Harness initialSearch={initialSearch} />)
      await screen.findByText('Available Alpha')
      expect(screen.queryByRole('navigation', { name: 'Jump to letter' })).not.toBeInTheDocument()
    },
  )

  it('shows matching earlier titles when a watch filter is applied after a letter jump', async () => {
    server.use(
      graphql.query<GraphQLQuery, LibraryPageQueryVariables>('LibraryPage', ({ variables }) =>
        HttpResponse.json({
          data: libraryData({
            edges: variables.filter?.watchStatus
              ? variables.filter.startLetter
                ? []
                : [{ cursor: 'a', node: movieNode({ id: 'a', title: 'Alpha Unwatched' }) }]
              : [{ cursor: 'n', node: movieNode({ id: 'n', title: 'Northern' }) }],
          }),
        }),
      ),
    )
    const { user } = renderWithProviders(
      <Harness initialSearch={{ by: 'TITLE', direction: 'ASC', letter: 'N' }} />,
    )
    await screen.findByText('Northern')
    await user.click(screen.getByRole('button', { name: 'Unwatched' }))
    await screen.findByText('Alpha Unwatched')
    expect(screen.queryByText('No items match this filter.')).not.toBeInTheDocument()
  })

  it('shouldRetryTheLibraryAfterItFailsToLoad', async () => {
    const libraryPage = failsOnceThen(libraryData())
    server.use(graphql.query('LibraryPage', libraryPage.resolver))
    const { user } = renderWithProviders(<Harness />)

    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load this library.")
    expect(screen.queryByText(/boom/)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByRole('heading', { name: 'Movies' })).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(libraryPage.calls).toBe(2)
  })

  it('shouldShowNotFoundWithoutRetryWhenTheLibraryIdIsMalformed', async () => {
    server.use(graphql.query('LibraryPage', () => invalidIdResponse('library')))
    renderWithProviders(<Harness />)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "This library doesn't exist or was removed.",
    )
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Back' })).toBeInTheDocument()
  })

  it('shouldShowTheLibraryTotalOnceOnTheAllChip', async () => {
    server.use(
      graphql.query('LibraryPage', () =>
        HttpResponse.json({ data: libraryData({ alphabetIndex: LIBRARY_OF_1799 }) }),
      ),
    )
    renderWithProviders(<Harness />)

    const allChip = await screen.findByRole('button', { name: 'All 1,799' })
    const totals = screen.getAllByText(/1,799/)
    expect(totals).toHaveLength(1)
    expect(allChip).toContainElement(totals[0])
    expect(screen.queryByText(/items ·/)).not.toBeInTheDocument()
    expect(screen.queryByText(/^Showing/)).not.toBeInTheDocument()
  })

  it('shouldShowNoScanStatusInTheLibraryHeader', async () => {
    server.use(graphql.query('LibraryPage', () => HttpResponse.json({ data: libraryData() })))
    renderWithProviders(<Harness />)

    expect(await screen.findByRole('heading', { name: 'Movies' })).toBeInTheDocument()
    expect(screen.queryByText(/scan/)).not.toBeInTheDocument()
  })

  it.each([
    ['AWatchStatusFilter', { watchStatus: 'UNWATCHED' }, 'Unwatched'],
    ['ALetterSeek', { letter: 'N' }, 'All 1,799'],
  ] satisfies [string, Partial<LibrarySearch>, string][])(
    'shouldKeepTheLibraryTotalOnTheAllChipWhen%sIsActive',
    async (_filter, search, pressed) => {
      server.use(
        graphql.query('LibraryPage', () =>
          HttpResponse.json({
            data: libraryData({ alphabetIndex: LIBRARY_OF_1799, hasNextPage: true }),
          }),
        ),
      )
      renderWithProviders(<Harness initialSearch={{ by: 'TITLE', direction: 'ASC', ...search }} />)

      await screen.findByText('Everlight')
      expect(screen.getByRole('button', { name: pressed })).toHaveAttribute('aria-pressed', 'true')
      expect(screen.getByRole('button', { name: 'All 1,799' })).toBeInTheDocument()
      expect(screen.getAllByText(/1,799/)).toHaveLength(1)
    },
  )

  it('renders a watched badge for a WATCHED item', async () => {
    server.use(
      graphql.query('LibraryPage', () =>
        HttpResponse.json({
          data: libraryData({
            edges: [{ cursor: 'c1', node: movieNode({ watchStatus: 'WATCHED' }) }],
          }),
        }),
      ),
    )
    renderWithProviders(<Harness />)
    await waitFor(() => expect(screen.getByLabelText('Watched')).toBeInTheDocument())
  })

  it('shows an empty state when no items match', async () => {
    server.use(
      graphql.query('LibraryPage', () => HttpResponse.json({ data: libraryData({ edges: [] }) })),
    )
    renderWithProviders(<Harness />)
    await waitFor(() => expect(screen.getByText('No items match this filter.')).toBeInTheDocument())
  })

  it('hides the alphabet rail under a watch-status filter, since alphabetIndex has no filter argument', async () => {
    server.use(
      graphql.query('LibraryPage', () => HttpResponse.json({ data: libraryData({ edges: [] }) })),
    )
    renderWithProviders(
      <Harness initialSearch={{ by: 'TITLE', direction: 'ASC', watchStatus: 'IN_PROGRESS' }} />,
    )
    await waitFor(() => expect(screen.getByText('No items match this filter.')).toBeInTheDocument())
    expect(screen.queryByRole('navigation', { name: 'Jump to letter' })).not.toBeInTheDocument()
  })

  it('shows the alphabet rail again once the watch-status filter is cleared', async () => {
    server.use(graphql.query('LibraryPage', () => HttpResponse.json({ data: libraryData() })))
    renderWithProviders(<Harness initialSearch={{ by: 'TITLE', direction: 'ASC' }} />)
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Movies' })).toBeInTheDocument())
    expect(screen.getByRole('navigation', { name: 'Jump to letter' })).toBeInTheDocument()
  })

  it('links each movie card to its detail page', async () => {
    server.use(
      graphql.query('LibraryPage', () =>
        HttpResponse.json({
          data: libraryData({
            edges: [{ cursor: 'c1', node: movieNode({ id: 'm-1', title: 'Alright' }) }],
          }),
        }),
      ),
    )
    renderWithProviders(<Harness />)
    await waitFor(() =>
      expect(screen.getByRole('link', { name: /Alright/ })).toHaveAttribute('href', '/movie/m-1'),
    )
  })

  it('links each series card to its detail page', async () => {
    server.use(
      graphql.query('LibraryPage', () =>
        HttpResponse.json({
          data: libraryData({
            edges: [{ cursor: 'c1', node: seriesNode({ id: 's-9', title: 'Northern Line' }) }],
          }),
        }),
      ),
    )
    renderWithProviders(<Harness />)
    await waitFor(() =>
      expect(screen.getByRole('link', { name: /Northern Line/ })).toHaveAttribute(
        'href',
        '/series/s-9',
      ),
    )
  })

  it('hides the alphabet rail when sorted by anything other than TITLE, since a tap would silently shrink the library to one letter (ADR 0023)', async () => {
    server.use(graphql.query('LibraryPage', () => HttpResponse.json({ data: libraryData() })))
    renderWithProviders(<Harness initialSearch={{ by: 'ADDED', direction: 'DESC' }} />)
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Movies' })).toBeInTheDocument())
    expect(screen.queryByRole('navigation', { name: 'Jump to letter' })).not.toBeInTheDocument()
  })

  it('reports a filter chip tap through onSearchChange', async () => {
    server.use(graphql.query('LibraryPage', () => HttpResponse.json({ data: libraryData() })))
    const onSearchChange = vi.fn()
    const user = userEvent.setup()
    renderWithProviders(<Harness onSearchChange={onSearchChange} />)
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Movies' })).toBeInTheDocument())

    await user.click(screen.getByRole('button', { name: 'Unwatched' }))

    expect(onSearchChange).toHaveBeenCalledWith({ ...DEFAULT_SEARCH, watchStatus: 'UNWATCHED' })
  })

  it('forces TITLE/ASC in a single onSearchChange call when a rail letter is tapped under a different sort', async () => {
    server.use(graphql.query('LibraryPage', () => HttpResponse.json({ data: libraryData() })))
    const onSearchChange = vi.fn()
    const user = userEvent.setup()
    renderWithProviders(
      <Harness initialSearch={{ by: 'TITLE', direction: 'ASC' }} onSearchChange={onSearchChange} />,
    )
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Movies' })).toBeInTheDocument())

    await user.click(screen.getByText('N'))

    expect(onSearchChange).toHaveBeenCalledTimes(1)
    expect(onSearchChange).toHaveBeenCalledWith({ by: 'TITLE', direction: 'ASC', letter: 'N' })
  })

  it('clears an active letter when sort changes away from TITLE', async () => {
    server.use(graphql.query('LibraryPage', () => HttpResponse.json({ data: libraryData() })))
    const onSearchChange = vi.fn()
    const user = userEvent.setup()
    renderWithProviders(
      <Harness
        initialSearch={{ by: 'TITLE', direction: 'ASC', letter: 'N' }}
        onSearchChange={onSearchChange}
      />,
    )
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Movies' })).toBeInTheDocument())

    await user.click(screen.getByRole('button', { name: /Sort:/ }))
    await user.click(screen.getByRole('menuitemradio', { name: 'Recently added' }))

    expect(onSearchChange).toHaveBeenCalledWith({
      by: 'ADDED',
      direction: 'DESC',
      letter: undefined,
    })
  })

  it('updates the rail highlight from scroll position without issuing a new query', async () => {
    let queryCount = 0
    server.use(
      graphql.query('LibraryPage', () => {
        queryCount += 1
        return HttpResponse.json({
          data: libraryData({
            edges: [
              { cursor: 'c1', node: movieNode({ id: '1', title: 'Alright' }) },
              { cursor: 'c2', node: movieNode({ id: '2', title: 'Northern Line' }) },
              { cursor: 'c3', node: movieNode({ id: '3', title: 'Tundra' }) },
              { cursor: 'c4', node: movieNode({ id: '4', title: 'Twilight' }) },
            ],
            alphabetIndex: [
              { letter: 'A', count: 1 },
              { letter: 'N', count: 1 },
              { letter: 'T', count: 2 },
            ],
          }),
        })
      }),
    )
    renderWithProviders(<Harness initialSearch={{ by: 'TITLE', direction: 'ASC' }} />)
    await waitFor(() => expect(screen.getByText('Northern Line')).toBeInTheDocument())
    await waitFor(() => expect(screen.getByText('A')).toHaveAttribute('aria-pressed', 'true'))
    const queriesAfterLoad = queryCount

    // Four 300px rows leave room to scroll the second row to the top of the 800px viewport.
    const grid = libraryGrid()
    grid.scrollTop = JSDOM_ROW_HEIGHT
    fireEvent.scroll(grid)

    await waitFor(() => expect(screen.getByText('N')).toHaveAttribute('aria-pressed', 'true'))
    expect(queryCount).toBe(queriesAfterLoad)
  })

  it('does not apply an abandoned backward page measurement after changing the watch filter', async () => {
    const requests = vi.spyOn(globalThis, 'fetch')
    let release!: () => void
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    let backwardRequested = false
    server.use(
      graphql.query<GraphQLQuery, LibraryPageQueryVariables>(
        'LibraryPage',
        async ({ variables }) => {
          // The titles before the letter arrive with it; the next page up is the one abandoned.
          if (variables.before === 'n') {
            const data = libraryData({
              edges: [{ cursor: 'm', node: movieNode({ id: 'm', title: 'Middle' }) }],
            })
            data.library.items.pageInfo.hasPreviousPage = true
            return HttpResponse.json({ data })
          }
          if (variables.before) {
            backwardRequested = true
            await pending
            return HttpResponse.json({
              data: libraryData({
                edges: [{ cursor: 'old', node: movieNode({ id: 'old', title: 'Old backfill' }) }],
              }),
            })
          }
          if (variables.filter?.watchStatus) {
            return HttpResponse.json({
              data: libraryData({
                edges: [
                  { cursor: 'a', node: movieNode({ id: 'a', title: 'Available Alpha' }) },
                  { cursor: 'z', node: movieNode({ id: 'z', title: 'Available Zeta' }) },
                ],
              }),
            })
          }
          const data = libraryData({
            edges: [{ cursor: 'n', node: movieNode({ id: 'n', title: 'Northern' }) }],
          })
          data.library.items.pageInfo.hasPreviousPage = true
          return HttpResponse.json({ data })
        },
      ),
    )
    const { user } = renderWithProviders(
      <Harness initialSearch={{ by: 'TITLE', direction: 'ASC', letter: 'N' }} />,
    )
    await screen.findByText('Northern')
    const oldGrid = libraryGrid()
    const sentinel = oldGrid.querySelector('[data-edge="start"]')!
    const observer = intersectionObserverInstances.find((instance) =>
      instance.observe.mock.calls.some((call) => call[0] === sentinel),
    )!
    act(() =>
      observer.callback(
        [{ target: sentinel, isIntersecting: true } as IntersectionObserverEntry],
        observer,
      ),
    )
    await waitFor(() => expect(backwardRequested).toBe(true))
    const backwardCompletion = requests.mock.results.at(-1)!.value as Promise<unknown>

    await user.click(screen.getByRole('button', { name: 'Unwatched' }))
    await screen.findByText('Available Alpha')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await act(async () => {
        release()
        await backwardCompletion
        // Flush Apollo's deferred query notifications before checking the rendered grid.
        await vi.runOnlyPendingTimersAsync()
      })
    } finally {
      vi.useRealTimers()
    }

    const filteredGrid = libraryGrid()
    expect(screen.queryByText('Old backfill')).not.toBeInTheDocument()
    expect(filteredGrid.scrollTop).toBe(0)
  })

  it('compensates scrollTop when the top sentinel loads more, so it leaves the intersecting zone and the view does not jump', async () => {
    server.use(
      graphql.query<GraphQLQuery, LibraryPageQueryVariables>('LibraryPage', ({ variables }) => {
        if (variables.before) {
          return HttpResponse.json({
            data: libraryData({
              edges: [{ cursor: 'c0', node: movieNode({ id: '0', title: 'Aardvark' }) }],
              hasNextPage: false,
            }),
          })
        }
        return HttpResponse.json({
          data: {
            ...libraryData(),
            library: {
              ...libraryData().library,
              items: {
                edges: [
                  {
                    __typename: 'MediaEdge' as const,
                    cursor: 'c1',
                    orderKey: 'Beta',
                    node: movieNode({ id: '1', title: 'Beta' }),
                  },
                ],
                pageInfo: {
                  hasNextPage: false,
                  hasPreviousPage: true,
                  startCursor: 'c1',
                  endCursor: 'c1',
                },
              },
            },
          },
        })
      }),
    )
    renderWithProviders(<Harness />)
    await waitFor(() => expect(screen.getByText('Beta')).toBeInTheDocument())

    const grid = libraryGrid()
    const sentinel = grid.querySelector('[data-edge="start"]') as HTMLDivElement
    grid.scrollTop = 50

    const observer = intersectionObserverInstances.find((instance) =>
      instance.observe.mock.calls.some((call) => call[0] === sentinel),
    )!
    observer.callback(
      [{ target: sentinel, isIntersecting: true } as unknown as IntersectionObserverEntry],
      observer,
    )

    await waitFor(() => expect(screen.getByText('Aardvark')).toBeInTheDocument())
    // scrollTop should track the prepended row exactly.
    await waitFor(() => expect(grid.scrollTop).toBe(50 + JSDOM_ROW_HEIGHT))
  })

  it('highlights the pressed letter when its first title shares the top row with the letter before it', async () => {
    // Two columns, so the backfilled Ozark and the landing Paddington share the top row.
    twoColumnRows()
    const withRail = (edges: { cursor: string; node: ReturnType<typeof movieNode> }[]) => {
      const data = libraryData({ edges })
      data.library.alphabetIndex = [
        { letter: 'A', count: 1 },
        { letter: 'O', count: 1 },
        { letter: 'P', count: 1 },
      ]
      return data
    }
    server.use(
      graphql.query<GraphQLQuery, LibraryPageQueryVariables>('LibraryPage', ({ variables }) => {
        if (variables.before) {
          return HttpResponse.json({
            data: withRail([{ cursor: 'o', node: movieNode({ id: 'o', title: 'Ozark' }) }]),
          })
        }
        if (variables.filter?.startLetter === 'P') {
          const data = withRail([
            { cursor: 'p', node: movieNode({ id: 'p', title: 'Paddington' }) },
          ])
          data.library.items.pageInfo.hasPreviousPage = true
          return HttpResponse.json({ data })
        }
        return HttpResponse.json({
          data: withRail([{ cursor: 'a', node: movieNode({ id: 'a', title: 'Alright' }) }]),
        })
      }),
    )
    const user = userEvent.setup()
    renderWithProviders(<Harness initialSearch={{ by: 'TITLE', direction: 'ASC' }} />)
    await screen.findByText('Alright')

    await user.click(screen.getByRole('button', { name: 'P' }))

    await screen.findByText('Ozark')
    expect(screen.getByText('Paddington')).toBeInTheDocument()
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'P' })).toHaveAttribute('aria-pressed', 'true'),
    )
    expect(screen.getByRole('button', { name: 'O' })).toHaveAttribute('aria-pressed', 'false')
  })

  it('lands the grid on the jump target and keeps it there when the continuity page is prepended above', async () => {
    server.use(
      graphql.query<GraphQLQuery, LibraryPageQueryVariables>('LibraryPage', ({ variables }) => {
        if (variables.before) {
          return HttpResponse.json({
            data: libraryData({
              edges: [{ cursor: 'c-alright', node: movieNode({ id: 'a', title: 'Alright' }) }],
              hasNextPage: false,
            }),
          })
        }
        if (variables.filter?.startLetter === 'N') {
          return HttpResponse.json({
            data: {
              library: {
                ...libraryData().library,
                items: {
                  edges: [
                    {
                      __typename: 'MediaEdge' as const,
                      cursor: 'c-northern',
                      orderKey: 'Northern Line',
                      node: movieNode({ id: 'n', title: 'Northern Line' }),
                    },
                  ],
                  pageInfo: {
                    hasNextPage: false,
                    hasPreviousPage: true,
                    startCursor: 'c-northern',
                    endCursor: 'c-northern',
                  },
                },
              },
            },
          })
        }
        return HttpResponse.json({ data: libraryData() })
      }),
    )
    const user = userEvent.setup()
    renderWithProviders(<Harness initialSearch={{ by: 'TITLE', direction: 'ASC' }} />)
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Movies' })).toBeInTheDocument())

    await user.click(screen.getByText('N'))

    await waitFor(() => expect(screen.getByText('Alright')).toBeInTheDocument())
    expect(screen.getByText('Northern Line')).toBeInTheDocument()
    // The prepended Alright row sits above Northern Line, which stays at the top of the grid.
    const grid = libraryGrid()
    await waitFor(() => expect(grid.scrollTop).toBe(JSDOM_ROW_HEIGHT))
  })

  it('keeps the focused card mounted, and focused, when its row scrolls out of the rendered range', async () => {
    server.use(
      graphql.query('LibraryPage', () =>
        HttpResponse.json({ data: libraryData({ edges: titledEdges(12) }) }),
      ),
    )
    renderWithProviders(<Harness />)
    const first = await screen.findByRole('link', { name: /Title 00/ })
    act(() => first.focus())
    expect(first).toHaveFocus()

    // Nine rows down, rows 0 to 6 are outside the viewport and its overscan.
    const grid = libraryGrid()
    grid.scrollTop = 9 * JSDOM_ROW_HEIGHT
    fireEvent.scroll(grid)

    await screen.findByRole('link', { name: /Title 09/ })
    expect(screen.queryByRole('link', { name: /Title 01/ })).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Title 00/ })).toBe(first)
    expect(first).toHaveFocus()
  })

  it('offers one tab stop into the grid, moves between cards with the arrow keys, and leaves it on Tab', async () => {
    twoColumnRows()
    server.use(
      graphql.query('LibraryPage', () =>
        HttpResponse.json({ data: libraryData({ edges: titledEdges(4) }) }),
      ),
    )
    const { user } = renderWithProviders(
      <Harness initialSearch={{ by: 'TITLE', direction: 'ASC' }} />,
    )
    await screen.findByRole('link', { name: /Title 03/ })
    // Two columns: Title 00 and 01 share the first row, 02 and 03 the second.
    const cards = screen.getAllByRole('link', { name: /Title/ })
    expect(cards.map((card) => card.tabIndex)).toEqual([0, -1, -1, -1])

    act(() => cards[0].focus())
    await user.keyboard('{ArrowRight}')
    expect(cards[1]).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(cards[3]).toHaveFocus()
    await user.keyboard('{ArrowLeft}')
    expect(cards[2]).toHaveFocus()
    await user.keyboard('{ArrowUp}')
    expect(cards[0]).toHaveFocus()
    await user.keyboard('{End}')
    expect(cards[1]).toHaveFocus()
    await user.keyboard('{Home}')
    expect(cards[0]).toHaveFocus()

    await user.keyboard('{ArrowRight}')
    await user.tab()
    expect(screen.getByRole('button', { name: 'A' })).toHaveFocus()
    // The grid remembers its place: Shift+Tab returns to the card that had focus.
    await user.tab({ shift: true })
    expect(cards[1]).toHaveFocus()
  })

  it('keeps the arrow keys moving between cards after a click on the grid itself', async () => {
    twoColumnRows()
    server.use(
      graphql.query('LibraryPage', () =>
        HttpResponse.json({ data: libraryData({ edges: titledEdges(4) }) }),
      ),
    )
    const { user } = renderWithProviders(
      <Harness initialSearch={{ by: 'TITLE', direction: 'ASC' }} />,
    )
    await screen.findByRole('link', { name: /Title 03/ })
    const cards = screen.getAllByRole('link', { name: /Title/ })
    act(() => cards[0].focus())

    await user.click(screen.getByRole('grid', { name: 'Items' }))
    expect(screen.getByRole('grid', { name: 'Items' })).toHaveFocus()
    await user.keyboard('{ArrowRight}')
    expect(cards[1]).toHaveFocus()
  })

  it('enters the grid at its tab stop when a navigation key arrives with the grid itself focused', async () => {
    twoColumnRows()
    server.use(
      graphql.query('LibraryPage', () =>
        HttpResponse.json({ data: libraryData({ edges: titledEdges(4) }) }),
      ),
    )
    const { user } = renderWithProviders(
      <Harness initialSearch={{ by: 'TITLE', direction: 'ASC' }} />,
    )
    await screen.findByRole('link', { name: /Title 03/ })
    const claimed: string[] = []
    document.addEventListener('keydown', (event) => {
      if (event.defaultPrevented) claimed.push(event.key)
    })

    await user.click(screen.getByRole('grid', { name: 'Items' }))
    await user.keyboard('{ArrowDown}')

    expect(screen.getByRole('link', { name: /Title 00/ })).toHaveFocus()
    expect(claimed).toEqual(['ArrowDown'])
  })

  it('exposes the rows as a grid whose total the client does not know, each rendered row carrying its index', async () => {
    twoColumnRows()
    server.use(
      graphql.query('LibraryPage', () =>
        HttpResponse.json({ data: libraryData({ edges: titledEdges(24) }) }),
      ),
    )
    renderWithProviders(<Harness />)
    await screen.findByRole('link', { name: /Title 00/ })
    const grid = screen.getByRole('grid', { name: 'Items' })
    expect(grid).toHaveAttribute('aria-rowcount', '-1')
    const firstRow = within(grid).getAllByRole('row')[0]
    expect(firstRow).toHaveAttribute('aria-rowindex', '1')
    expect(within(firstRow).getAllByRole('gridcell')).toHaveLength(2)

    const scroller = libraryGrid()
    scroller.scrollTop = 9 * JSDOM_ROW_HEIGHT
    fireEvent.scroll(scroller)

    const nineteenth = await screen.findByRole('link', { name: /Title 18/ })
    expect(nineteenth.closest('[role="row"]')).toHaveAttribute('aria-rowindex', '10')
  })

  it('moves focus to the landing card after a letter jump made from the keyboard, and not after a pointer jump', async () => {
    server.use(
      graphql.query<GraphQLQuery, LibraryPageQueryVariables>('LibraryPage', ({ variables }) =>
        HttpResponse.json({
          data: libraryData({
            edges:
              variables.filter?.startLetter === 'N'
                ? [{ cursor: 'n', node: movieNode({ id: 'n', title: 'Northern Line' }) }]
                : [{ cursor: 'a', node: movieNode({ id: 'a', title: 'Alright' }) }],
          }),
        }),
      ),
    )
    const { user } = renderWithProviders(
      <Harness initialSearch={{ by: 'TITLE', direction: 'ASC' }} />,
    )
    await screen.findByRole('link', { name: /Alright/ })

    act(() => screen.getByRole('button', { name: 'N' }).focus())
    await user.keyboard('{Enter}')

    const landing = await screen.findByRole('link', { name: /Northern Line/ })
    await waitFor(() => expect(landing).toHaveFocus())

    await user.click(screen.getByRole('button', { name: 'A' }))

    await screen.findByRole('link', { name: /Alright/ })
    expect(screen.getByRole('button', { name: 'A' })).toHaveFocus()
  })

  it('re-lays the rows for a new width before the browser paints the frame that resized the grid', async () => {
    const columns = rowColumns(2)
    server.use(
      graphql.query('LibraryPage', () =>
        HttpResponse.json({ data: libraryData({ edges: titledEdges(4) }) }),
      ),
    )
    renderWithProviders(<Harness />)
    await screen.findByRole('link', { name: /Title 03/ })
    const cellsInFirstRow = () =>
      within(screen.getAllByRole('row')[0]).getAllByRole('gridcell').length
    expect(cellsInFirstRow()).toBe(2)

    // The grid narrows to one column; every observer of it hears after layout, before paint.
    columns.set(1)
    const grid = libraryGrid()
    const observers = resizeObserverInstances.filter((instance) =>
      instance.observe.mock.calls.some((call) => call[0] === grid),
    )
    expect(observers).not.toHaveLength(0)
    const resized = {
      target: grid,
      borderBoxSize: [{ inlineSize: 400, blockSize: JSDOM_GRID_HEIGHT }],
    } as unknown as ResizeObserverEntry
    act(() => {
      for (const observer of observers) {
        observer.callback([resized], observer)
      }
      // Before React flushes anything deferred: the rows already hold one card each.
      expect(cellsInFirstRow()).toBe(1)
    })
    expect(screen.getAllByRole('row')).toHaveLength(4)
  })

  it('keeps focus on the same card when a new width re-lays the rows around it', async () => {
    const columns = rowColumns(2)
    server.use(
      graphql.query('LibraryPage', () =>
        HttpResponse.json({ data: libraryData({ edges: titledEdges(4) }) }),
      ),
    )
    renderWithProviders(<Harness />)
    // Title 01 ends the first row now and will head a row of its own, keyed by its cursor.
    const card = await screen.findByRole('link', { name: /Title 01/ })
    act(() => card.focus())
    expect(card).toHaveFocus()

    columns.set(1)
    const grid = libraryGrid()
    const resized = {
      target: grid,
      borderBoxSize: [{ inlineSize: 400, blockSize: JSDOM_GRID_HEIGHT }],
    } as unknown as ResizeObserverEntry
    act(() => {
      for (const observer of resizeObserverInstances.filter((instance) =>
        instance.observe.mock.calls.some((call) => call[0] === grid),
      )) {
        observer.callback([resized], observer)
      }
    })

    expect(screen.getAllByRole('row')).toHaveLength(4)
    expect(screen.getByRole('link', { name: /Title 01/ })).toHaveFocus()
  })

  it('keeps focus on a re-keyed card after an earlier focused card left with its result', async () => {
    const columns = rowColumns(2)
    const unseen = Array.from({ length: 4 }, (_, index) => ({
      cursor: `u${index}`,
      node: movieNode({ id: `u${index}`, title: `Unseen 0${index}` }),
    }))
    server.use(
      graphql.query<GraphQLQuery, LibraryPageQueryVariables>('LibraryPage', ({ variables }) =>
        HttpResponse.json({
          data: libraryData({
            edges: variables.filter?.watchStatus ? unseen : titledEdges(4),
          }),
        }),
      ),
    )
    renderWithProviders(<Harness />)
    const card = await screen.findByRole('link', { name: /Title 00/ })
    act(() => card.focus())
    // A filter chosen without moving focus, as Safari leaves it on a click: the focused card
    // leaves with its result while it is still the active element.
    fireEvent.click(screen.getByRole('button', { name: 'Unwatched' }))
    const next = await screen.findByRole('link', { name: /Unseen 01/ })
    act(() => next.focus())
    expect(next).toHaveFocus()

    columns.set(1)
    const grid = libraryGrid()
    const resized = {
      target: grid,
      borderBoxSize: [{ inlineSize: 400, blockSize: JSDOM_GRID_HEIGHT }],
    } as unknown as ResizeObserverEntry
    act(() => {
      for (const observer of resizeObserverInstances.filter((instance) =>
        instance.observe.mock.calls.some((call) => call[0] === grid),
      )) {
        observer.callback([resized], observer)
      }
    })

    expect(screen.getAllByRole('row')).toHaveLength(4)
    expect(screen.getByRole('link', { name: /Unseen 01/ })).toHaveFocus()
  })

  it('keeps focus on the landing card when the page before it re-flows the rows', async () => {
    twoColumnRows()
    server.use(
      graphql.query<GraphQLQuery, LibraryPageQueryVariables>('LibraryPage', ({ variables }) => {
        if (variables.before) {
          return HttpResponse.json({
            data: libraryData({
              edges: [{ cursor: 'm', node: movieNode({ id: 'm', title: 'Mountain' }) }],
            }),
          })
        }
        if (variables.filter?.startLetter === 'N') {
          const data = libraryData({
            edges: [{ cursor: 'n', node: movieNode({ id: 'n', title: 'Northern Line' }) }],
          })
          data.library.items.pageInfo.hasPreviousPage = true
          return HttpResponse.json({ data })
        }
        return HttpResponse.json({
          data: libraryData({
            edges: [{ cursor: 'a', node: movieNode({ id: 'a', title: 'Alright' }) }],
          }),
        })
      }),
    )
    const { user } = renderWithProviders(
      <Harness initialSearch={{ by: 'TITLE', direction: 'ASC' }} />,
    )
    await screen.findByText('Alright')

    act(() => screen.getByRole('button', { name: 'N' }).focus())
    await user.keyboard('{Enter}')
    await waitFor(() => expect(screen.getByRole('link', { name: /Northern Line/ })).toHaveFocus())

    // Mountain lands in front of Northern Line on the same two-column row.
    await screen.findByText('Mountain')
    expect(screen.getByRole('link', { name: /Northern Line/ })).toHaveFocus()
  })

  it('moves focus down from a card whose row is kept only for its focus, after scrolling away', async () => {
    server.use(
      graphql.query('LibraryPage', () =>
        HttpResponse.json({ data: libraryData({ edges: titledEdges(12) }) }),
      ),
    )
    const { user } = renderWithProviders(<Harness />)
    const first = await screen.findByRole('link', { name: /Title 00/ })
    act(() => first.focus())
    const grid = libraryGrid()
    grid.scrollTop = 9 * JSDOM_ROW_HEIGHT
    fireEvent.scroll(grid)
    await screen.findByRole('link', { name: /Title 09/ })
    expect(screen.queryByRole('link', { name: /Title 01/ })).not.toBeInTheDocument()

    await user.keyboard('{ArrowDown}')

    expect(screen.getByRole('link', { name: /Title 01/ })).toHaveFocus()
  })

  it('claims a navigation key at the edge of a row, so the browser does not scroll instead', async () => {
    twoColumnRows()
    server.use(
      graphql.query('LibraryPage', () =>
        HttpResponse.json({ data: libraryData({ edges: titledEdges(4) }) }),
      ),
    )
    const { user } = renderWithProviders(<Harness />)
    await screen.findByRole('link', { name: /Title 03/ })
    const cards = screen.getAllByRole('link', { name: /Title/ })
    const claimed: string[] = []
    document.addEventListener('keydown', (event) => {
      if (event.defaultPrevented) claimed.push(event.key)
    })

    // The last row's first card: Home and ArrowDown have nowhere to go, End moves once.
    act(() => cards[2].focus())
    await user.keyboard('{Home}')
    expect(cards[2]).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(cards[2]).toHaveFocus()
    await user.keyboard('{End}')
    expect(cards[3]).toHaveFocus()
    await user.keyboard('{End}')
    expect(cards[3]).toHaveFocus()

    expect(claimed).toEqual(['Home', 'ArrowDown', 'End', 'End'])
  })
})

// The grid's scroll container, found by the id its scroll position is restored under.
function libraryGrid() {
  return document.querySelector('[data-scroll-restoration-id="library-grid"]') as HTMLDivElement
}
