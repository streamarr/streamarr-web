import { selectedProfileState } from '../test/selectedProfileStateFixture'
import { watchingConnection } from '../test/continueWatchingFixtures'
import { screen, waitFor } from '@testing-library/react'
import { HttpResponse, graphql, http } from 'msw'
import { describe, expect, it } from 'vitest'
import type {
  MovieDetailQuery,
  SeasonDetailQuery,
  SeriesDetailQuery,
} from '../graphql/generated/graphql'
import { heldAnswer } from '../test/graphqlResponses'
import { film, FILMS, isLive, openHome, serveHome, shelf, SHOWS } from '../test/homeServer'
import { meFixture, profileFixture } from '../test/meFixture'
import { renderAppAt } from '../test/render'
import { server } from '../test/server'
import { signIn } from '../test/signIn'
import styles from '../ui/HomeShell.module.css'

const ME = meFixture({ scope: 'profile' })

const MOVIE: MovieDetailQuery = {
  movie: {
    __typename: 'Movie',
    id: 'm1',
    title: 'Everlight',
    tagline: null,
    summary: null,
    runtime: 142,
    releaseDate: '2024-05-10',
    contentRating: null,
    genres: [],
    directors: [],
    cast: [],
    ratings: [],
    files: [],
    selectedProfileState: selectedProfileState(),
    backdropImages: [],
    posterImages: [],
  },
} as MovieDetailQuery

const SERIES: SeriesDetailQuery = {
  series: {
    __typename: 'Series',
    id: 'series-1',
    title: 'Northern Line',
    tagline: null,
    summary: null,
    firstAirDate: '2017-07-21',
    contentRating: null,
    genres: [],
    directors: [],
    cast: [],
    selectedProfileState: selectedProfileState(),
    seasons: [],
    backdropImages: [],
    posterImages: [],
  },
} as SeriesDetailQuery

const SEASON: SeasonDetailQuery = {
  season: {
    __typename: 'Season',
    id: 'season-2',
    title: 'Season 2',
    seasonNumber: 2,
    overview: null,
    airDate: '2018-03-01',
    selectedProfileState: selectedProfileState(),
    series: {
      id: 'series-1',
      title: 'Northern Line',
      contentRating: null,
      directors: [],
      seasons: [],
      backdropImages: [],
    },
    episodes: [],
    backdropImages: [],
    posterImages: [],
  },
} as SeasonDetailQuery

describe('the root layout', () => {
  it('shouldRenderACeremonyWithoutTheSignedInChrome', async () => {
    renderAppAt('/login')

    expect(await screen.findByRole('button', { name: /sign in/i })).toBeInTheDocument()
    expect(screen.queryByRole('banner')).not.toBeInTheDocument()
    expect(document.querySelector(`.${styles.homeShell}`)).toBeNull()
  })

  it('shouldKeepTheSignedInChromeOnTheAmbientMovieDetailPage', async () => {
    server.use(
      graphql.query('Me', () => HttpResponse.json({ data: { me: ME } })),
      graphql.query('Libraries', () => HttpResponse.json({ data: { libraries: [] } })),
      graphql.query('MovieDetail', () => HttpResponse.json({ data: MOVIE })),
    )
    renderAppAt('/movie/m1')

    expect(await screen.findByRole('heading', { level: 1, name: 'Everlight' })).toBeInTheDocument()
    expect(screen.getByTestId('ambient-scope')).toContainElement(
      screen.getByRole('navigation', { name: 'Primary' }),
    )
    expect(document.querySelector(`.${styles.homeShell}`)).toBeNull()
  })

  it('shouldKeepTheSignedInChromeOnTheAmbientSeriesDetailPage', async () => {
    server.use(
      graphql.query('Me', () => HttpResponse.json({ data: { me: ME } })),
      graphql.query('Libraries', () => HttpResponse.json({ data: { libraries: [] } })),
      graphql.query('SeriesDetail', () => HttpResponse.json({ data: SERIES })),
    )
    renderAppAt('/series/series-1')

    expect(
      await screen.findByRole('heading', { level: 1, name: 'Northern Line' }),
    ).toBeInTheDocument()
    expect(screen.getByTestId('ambient-scope')).toContainElement(
      screen.getByRole('navigation', { name: 'Primary' }),
    )
    expect(document.querySelector(`.${styles.homeShell}`)).toBeNull()
  })

  it('shouldKeepTheSignedInChromeOnTheAmbientSeasonDetailPage', async () => {
    server.use(
      graphql.query('Me', () => HttpResponse.json({ data: { me: ME } })),
      graphql.query('Libraries', () => HttpResponse.json({ data: { libraries: [] } })),
      graphql.query('SeasonDetail', () => HttpResponse.json({ data: SEASON })),
    )
    renderAppAt('/season/season-2')

    expect(await screen.findByRole('heading', { level: 1, name: 'Season 2' })).toBeInTheDocument()
    expect(screen.getByTestId('ambient-scope')).toContainElement(
      screen.getByRole('navigation', { name: 'Primary' }),
    )
    expect(document.querySelector(`.${styles.homeShell}`)).toBeNull()
  })

  it('shouldRenderThePlayerWithoutTheSignedInChrome', async () => {
    server.use(
      graphql.query('Me', () => HttpResponse.json({ data: { me: ME } })),
      graphql.query('Libraries', () => HttpResponse.json({ data: { libraries: [] } })),
      graphql.mutation('CreatePlaybackSession', () =>
        HttpResponse.json({
          data: {
            createPlaybackSession: {
              playbackSession: null,
              userErrors: [
                { __typename: 'TranscodeCapacityUnavailableError', message: 'Every slot is busy.' },
              ],
            },
          },
        }),
      ),
    )
    renderAppAt('/play/file-1')

    expect(await screen.findByRole('alert')).toHaveTextContent('Every slot is busy.')
    expect(screen.getByRole('button', { name: 'Back' })).toBeInTheDocument()
    expect(screen.queryByRole('banner')).not.toBeInTheDocument()
    expect(document.querySelector(`.${styles.homeShell}`)).toBeNull()
  })

  it('shouldWrapASignedInPageInTheChrome', async () => {
    server.use(
      graphql.query('Me', () => HttpResponse.json({ data: { me: ME } })),
      graphql.query('Libraries', () => HttpResponse.json({ data: { libraries: [] } })),
      graphql.query('Home', () =>
        HttpResponse.json({ data: { continueWatching: watchingConnection([]), libraries: [] } }),
      ),
    )
    renderAppAt('/')

    expect(await screen.findByText(/nothing to watch yet/i)).toBeInTheDocument()
    expect(screen.getByRole('banner')).toBeInTheDocument()
    expect(document.querySelector(`.${styles.homeShell}`)).not.toBeNull()
  })

  it('shouldFollowNoLibraryForTheProfileBeforeOnceAnotherPersonSignsIn', async () => {
    const home = serveHome({ films: [film({ id: 'Everlight' })] })
    const next = heldAnswer({
      me: meFixture({
        scope: 'profile',
        profiles: [profileFixture({ id: 'robin', name: 'Robin', selected: true })],
      }),
    })
    server.use(
      http.post('/api/auth/refresh/revoke', () => new HttpResponse(null, { status: 204 })),
      http.post('/api/auth/login', () => {
        server.use(graphql.query('Me', next.answer))
        return HttpResponse.json({ accessTokenExpiresAt: '2030-01-01T00:00:00Z', scope: 'profile' })
      }),
    )
    const { user } = await openHome(home)
    await user.click(screen.getByRole('button', { name: /^Profile menu/ }))
    await user.click(await screen.findByRole('button', { name: 'Sign out' }))
    await screen.findByRole('heading', { name: 'Sign in' })
    const followed = home.socket.state.subscribes
    followed.length = 0

    await signIn(user)
    await screen.findByRole('heading', { name: 'Recently added in Films' })
    expect(shelf('Films')).toEqual(['Everlight'])
    next.release()
    await screen.findByRole('button', { name: /^Profile menu \(Robin\)/ })
    await waitFor(() => expect(isLive(home, SHOWS.id)).toBe(true))

    expect(isLive(home, FILMS.id)).toBe(true)
    expect(followed.filter((name) => name === 'RecentlyAddedMediaChanged')).toHaveLength(2)
    expect(followed.filter((name) => name === 'LibraryItemRemoved')).toHaveLength(2)
  })
})
