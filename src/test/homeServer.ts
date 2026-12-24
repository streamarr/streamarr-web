import { act, screen, waitFor, within } from '@testing-library/react'
import type { GraphQLFormattedError } from 'graphql'
import { graphql, HttpResponse, type GraphQLQuery, type GraphQLResponseBody } from 'msw'
import { expect } from 'vitest'
import type { RecentlyAddedPageQueryVariables } from '../graphql/generated/graphql'
import { watchingConnection } from './continueWatchingFixtures'
import { serveGraphqlSocket } from './graphqlSocket'
import { serveLanguageTabs } from './languageFixtures'
import { meFixture, profileFixture } from './meFixture'
import {
  addedOn,
  movieItem,
  recentlyAddedChange,
  recentlyAddedEdge,
  recentlyAddedPage,
  recentlyAddedShelf,
  seriesItem,
  type RecentlyAddedOptions,
} from './recentlyAddedFixtures'
import { renderAppAt } from './render'
import { selectedProfileState } from './selectedProfileStateFixture'
import { server } from './server'

type Edge = ReturnType<typeof recentlyAddedEdge>
type WatchState = ReturnType<typeof selectedProfileState>
export type AnswerPath = (string | number)[]
type PageArguments = Pick<RecentlyAddedPageQueryVariables, 'first' | 'after'>
type Library = { id: string; name: string; type: 'MOVIE' | 'SERIES' }

export const FILMS: Library = { id: 'films', name: 'Films', type: 'MOVIE' }
export const SHOWS: Library = { id: 'shows', name: 'TV', type: 'SERIES' }

/** A film titled and sorted by its id, added on a day of August 2026 or at an exact time. */
export function film({
  id,
  day = 1,
  title = id,
  state = selectedProfileState(),
  ...options
}: { id: string; day?: number; title?: string; state?: WatchState } & Omit<
  RecentlyAddedOptions,
  'id'
>) {
  // Continue watching gives a movie the same file.
  const files = [{ __typename: 'MediaFile' as const, id: `file-${id}` }]
  return recentlyAddedEdge({
    item: movieItem({ id, title, titleSort: id, files, selectedProfileState: state }),
    addedAt: addedOn(day),
    ...options,
  })
}

/** A series titled by its id, with a few new episodes. */
export function series({ id, day = 1 }: { id: string; day?: number }) {
  return recentlyAddedEdge({
    item: seriesItem({ id, title: id }),
    addedAt: addedOn(day),
    episodeCount: 4,
  })
}

/**
 * Home as the server holds it. A test changes it before the server would answer another read, and
 * an answer that waits still holds what the server knew when the read arrived.
 */
export function serveHome({ films = [], shows = [] }: { films?: Edge[]; shows?: Edge[] } = {}) {
  const home = {
    shelves: new Map<string, Edge[]>([
      [FILMS.id, films],
      [SHOWS.id, shows],
    ]),
    libraries: [FILMS, SHOWS],
    watching: [] as object[],
    profile: 'alex',
    serverAdmin: false,
    reads: 0,
    /** The pages read past the first one of a shelf. */
    pages: [] as { libraryId: string; first: number }[],
    held: null as Promise<void> | null,
    /** Takes fields out of an answer, and returns the errors that explain them. */
    failing: null as ((answer: object) => GraphQLFormattedError[]) | null,
    socket: serveGraphqlSocket(),
  }
  const libraryWithShelf = (library: Library) => ({
    __typename: 'Library',
    ...library,
    recentlyAdded: recentlyAddedPage(home.shelves.get(library.id) ?? []),
  })
  const answer = async (data: Record<string, unknown>) => {
    const sent = structuredClone(data)
    const errors = home.failing?.(sent) ?? []
    await home.held
    return HttpResponse.json<GraphQLResponseBody<GraphQLQuery>>({
      data: sent,
      ...(errors.length > 0 && { errors }),
    })
  }
  serveLanguageTabs()
  server.use(
    graphql.query('Me', () =>
      HttpResponse.json({
        data: {
          me: meFixture({
            scope: 'profile',
            serverAdmin: home.serverAdmin,
            profiles: [profileFixture({ id: home.profile, selected: true })],
          }),
        },
      }),
    ),
    graphql.query('Libraries', () => HttpResponse.json({ data: { libraries: home.libraries } })),
    graphql.query('Home', () => {
      home.reads++
      return answer({
        continueWatching: watchingConnection(home.watching),
        libraries: home.libraries.map(libraryWithShelf),
      })
    }),
    graphql.query('RecentlyAdded', ({ variables }) =>
      answer({
        library: libraryWithShelf(home.libraries.find(({ id }) => id === variables.libraryId)!),
      }),
    ),
    graphql.query('RecentlyAddedPage', ({ variables }) => {
      const { libraryId, first, after } = variables as { libraryId: string } & PageArguments
      home.pages.push({ libraryId, first })
      return answer({
        library: {
          __typename: 'Library',
          id: libraryId,
          recentlyAdded: recentlyAddedPage(home.shelves.get(libraryId) ?? [], { first, after }),
        },
      })
    }),
    graphql.query('MovieDetail', ({ variables }) =>
      HttpResponse.json({
        data: {
          movie: {
            ...movieItem({ id: variables.id, title: String(variables.id) }),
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

export type ServedHome = ReturnType<typeof serveHome>
type Rendered = ReturnType<typeof renderAppAt>

// The first read can precede the subscriptions, so the socket's opening earns a second one.
export async function openHome(home: ServedHome) {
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

export function publish(
  home: ServedHome,
  libraryId: string,
  movieOrSeriesId: string,
  edge: Edge | null,
) {
  act(() =>
    home.socket.publish(
      'RecentlyAddedMediaChanged',
      recentlyAddedChange(libraryId, { movieOrSeriesId, edge }),
      { libraryId },
    ),
  )
}

/** Deletes a title. The change can arrive on the operation of another Library. */
export function publishDeletion(
  home: ServedHome,
  operation: string,
  change: { libraryId?: string; itemId: string; kind: string },
) {
  home.socket.publish(
    'LibraryItemRemoved',
    { data: { change: { __typename: 'RemovedLibraryItem', libraryId: operation, ...change } } },
    { libraryId: operation },
  )
}

export function isLive(home: ServedHome, libraryId: string) {
  return home.socket.isLive('RecentlyAddedMediaChanged', { libraryId })
}

export function refuse(home: ServedHome, libraryId: string, message: string) {
  act(() => {
    home.socket.publish(
      'RecentlyAddedMediaChanged',
      { errors: [{ message, extensions: { code: 'FORBIDDEN' } }] },
      { libraryId },
    )
    home.socket.complete('RecentlyAddedMediaChanged', { libraryId })
  })
}

/** Nulls the field at a path because a field below it failed, in each answer with such a path. */
export function failAt(path: AnswerPath, ...below: AnswerPath) {
  return (answer: object) => {
    if (!(path[0] in answer)) return []
    const parent = path
      .slice(0, -1)
      .reduce<unknown>((value, key) => Reflect.get(value as object, key), answer)
    Reflect.set(parent as object, path.at(-1)!, null)
    return [
      {
        path: [...path, ...below],
        message: 'The server cannot read this.',
        extensions: { code: 'INTERNAL' },
      },
    ]
  }
}

/** Nulls the field at a path because the server refused it. */
export function refuseAt(path: AnswerPath, message: string) {
  const fail = failAt(path)
  return (answer: object) =>
    fail(answer).map((error) => ({ ...error, message, extensions: { code: 'FORBIDDEN' } }))
}

/** Fills Home up to this many Libraries. The added ones have no media yet. */
export function addLibraries(home: ServedHome, total: number) {
  for (let count = home.libraries.length + 1; count <= total; count++)
    home.libraries.push({ id: `library-${count}`, name: `Library ${count}`, type: 'MOVIE' })
}

export async function goTo(router: Rendered['router'], to: string) {
  await act(() => router.navigate({ to }))
}

export async function goBack(router: Rendered['router']) {
  act(() => router.history.back())
  await screen.findByRole('heading', { name: 'Recently added in Films' })
}

/** The titles of one shelf in the order Home shows them. */
export function shelf(name: string) {
  const heading = screen.queryByRole('heading', { name: `Recently added in ${name}` })
  if (!heading) return []
  return within(heading.closest('section')!)
    .getAllByTestId('poster-title')
    .map((title) => title.textContent)
}

/** Where each play link starts, in the order of the page, and what the badge in one shelf says. */
export function playback(name = 'Films') {
  const links = screen.getAllByRole('link').map((link) => link.getAttribute('href')!)
  const starts = links
    .filter((href) => href.startsWith('/play'))
    .map((href) => new URL(href, 'http://home').searchParams.get('position') ?? 'the start')
  const heading = screen.queryByRole('heading', { name: `Recently added in ${name}` })
  const cards = heading && within(heading.closest('section')!)
  const progress = cards?.queryByRole('progressbar')?.getAttribute('aria-valuenow')
  return { starts, badge: cards?.queryByLabelText('Watched') ? 'Watched' : (progress ?? null) }
}
