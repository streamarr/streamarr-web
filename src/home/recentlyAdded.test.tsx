import { act, screen, waitFor, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { watchingEpisode, watchingMovie } from '../test/continueWatchingFixtures'
import { comeBackOnline } from '../test/graphqlResponses'
import { film, FILMS, isLive, openHome, serveHome, SHOWS } from '../test/homeServer'
import {
  addedOn,
  episodeTarget,
  movieTarget,
  poster,
  recentlyAddedEdge,
  seasonTarget,
  seriesTarget,
} from '../test/recentlyAddedFixtures'
import { renderAppAt } from '../test/render'
import { selectedProfileState } from '../test/selectedProfileStateFixture'

type AnswerEdge = { node: { target: object | null } | null }

/** The TV shelf inside an answer to Home. */
function shelfIn(answer: object) {
  const { libraries } = answer as { libraries: { recentlyAdded: { edges: AnswerEdge[] } }[] }
  return libraries[1].recentlyAdded
}

type Path = (string | number)[]

/** Nulls the field at a path of an answer because a field below it failed. */
function failAt(path: Path, ...below: Path) {
  return (answer: object) => {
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

function failWatchState(...title: Path) {
  return failAt([...title, 'selectedProfileState'], 'watchState', 'watchStatus')
}

/** Fails the watch state of the first TV title, whether all of Home or only that shelf is read. */
function failArrivedWatchState(answer: object) {
  const shelf = 'library' in answer ? ['library'] : ['libraries', 1]
  return failWatchState(...shelf, 'recentlyAdded', 'edges', 0, 'node', 'target')(answer)
}

function playLinks() {
  const links = screen.getAllByRole('link').map((link) => link.getAttribute('href'))
  return links.filter((href) => href?.startsWith('/play'))
}

async function findShelf(name: string) {
  const heading = await screen.findByRole('heading', { name: `Recently added in ${name}` })
  return within(heading.closest('section')!)
}

describe('Recently added on Home', () => {
  it.each([
    {
      kind: 'Movie',
      edge: { target: movieTarget() },
      href: '/movie/movie-2',
      title: 'Grid Movie',
      lines: ['2024 · 1h 30m'],
    },
    {
      kind: 'Episode',
      edge: { target: episodeTarget(), episodeCount: 1 },
      href: '/play/file-5?episode=episode-5',
      title: 'Grid Series',
      lines: ['S2 E5', 'Breakage'],
    },
    {
      kind: 'Season',
      edge: { target: seasonTarget(), episodeCount: 3 },
      href: '/season/season-2',
      title: 'Grid Series',
      lines: ['Season 2', '3 new episodes'],
    },
    {
      kind: 'Series',
      edge: { target: seriesTarget(), episodeCount: 1204 },
      href: '/series/series-2',
      title: 'Grid Series',
      lines: ['2020 · 2 seasons', `${(1204).toLocaleString()} new episodes`],
    },
  ])('shouldSayWhatArrivedAndOpenIt: $kind', async ({ edge, href, title, lines }) => {
    serveHome({ shows: [recentlyAddedEdge(edge)] })
    renderAppAt('/')

    const card = (await findShelf('TV')).getByRole('link', { name: new RegExp(title) })

    expect(card).toHaveAttribute('href', href)
    for (const line of lines) expect(within(card).getByText(line)).toBeVisible()
  })

  it('shouldResumeAnEpisodeAtTheSavedPosition', async () => {
    const watching = selectedProfileState({
      watchStatus: 'IN_PROGRESS',
      watchProgress: {
        __typename: 'WatchProgress',
        positionSeconds: 600,
        percentComplete: 40,
        durationSeconds: 1500,
      },
    })
    serveHome({
      shows: [recentlyAddedEdge({ target: episodeTarget({ selectedProfileState: watching }) })],
    })
    renderAppAt('/')

    const card = (await findShelf('TV')).getByRole('link', { name: /Breakage/ })

    expect(card).toHaveAttribute('href', '/play/file-5?episode=episode-5&position=600')
    expect(within(card).getByRole('progressbar')).toHaveAttribute('aria-valuenow', '40')
  })

  it.each([
    ['Movie', movieTarget(), FILMS],
    ['Episode', episodeTarget(), SHOWS],
    ['Season', seasonTarget(), SHOWS],
    ['Series', seriesTarget(), SHOWS],
  ])('shouldMarkTheCardWatchedOnceTheServerSaysSo: %s', async (_kind, target, library) => {
    const home = serveHome()
    home.shelves.set(library.id, [recentlyAddedEdge({ target, episodeCount: 1 })])
    await openHome(home)
    const cards = await findShelf(library.name)
    expect(cards.queryByLabelText('Watched')).not.toBeInTheDocument()

    act(() =>
      home.socket.publish('WatchStateChanged', {
        data: {
          watchStateChanged: {
            __typename: 'WatchStateChange',
            continueWatching: [],
            items: [
              {
                ...target,
                unmatched: false,
                library: { __typename: 'Library', id: library.id },
                selectedProfileState: selectedProfileState({ watchStatus: 'WATCHED' }),
              },
            ],
          },
        },
      }),
    )

    expect(await cards.findByLabelText('Watched')).toBeVisible()
    expect(home.reads).toBe(2)
  })

  it.each([
    ['AMovie', { target: movieTarget() }, '/play/file-3?movie=movie-2'],
    ['OneEpisode', { target: episodeTarget() }, '/play/file-5?episode=episode-5'],
    ['AMovieWithoutAFile', { target: movieTarget({ files: [null] }) }, undefined],
    ['SeveralEpisodes', { target: seasonTarget(), episodeCount: 3 }, undefined],
  ])('shouldOfferOnTheBillboardOnlyWhatCanPlayFor%s', async (_arrival, edge, href) => {
    await openHome(serveHome({ shows: [recentlyAddedEdge(edge)] }))

    const billboard = within(screen.getByTestId('billboard-hero'))

    expect(billboard.queryByRole('link')?.getAttribute('href')).toBe(href)
  })

  it('shouldOpenTheSeasonWhenNoFileOfTheEpisodeIsAvailable', async () => {
    serveHome({ shows: [recentlyAddedEdge({ target: episodeTarget({ files: [null] }) })] })
    renderAppAt('/')

    const card = (await findShelf('TV')).getByRole('link', { name: /Breakage/ })

    expect(card).toHaveAttribute('href', '/season/season-2')
  })

  it.each([
    ['the season', [poster('/season.jpg')], '/season.jpg'],
    ['the series when the season has none', [], '/series.jpg'],
  ])('shouldShowThePosterOf %s', async (_source, images, url) => {
    const series = { images: [poster('/series.jpg')] }
    serveHome({
      shows: [
        recentlyAddedEdge({ target: seasonTarget({ images, series }), episodeCount: 2 }),
        recentlyAddedEdge({
          target: episodeTarget({
            season: { id: 'other-season', images, series: { ...series, id: 'other' } },
          }),
        }),
      ],
    })
    renderAppAt('/')

    const posters = (await findShelf('TV')).getAllByRole('img', { name: 'Grid Series' })

    expect(posters.map((image) => image.getAttribute('src'))).toEqual([url, url])
  })

  it('shouldShowTheOtherMediaWhenATargetFailedOrIsOfAnUnknownKind', async () => {
    const home = serveHome({
      shows: [
        recentlyAddedEdge({ id: 'failed', target: null }),
        recentlyAddedEdge({ id: 'album' }),
        recentlyAddedEdge({ target: seriesTarget() }),
      ],
    })
    home.failing = (answer) => {
      shelfIn(answer).edges[1].node!.target = { __typename: 'Album' }
      return []
    }
    renderAppAt('/')

    const cards = (await findShelf('TV')).getAllByRole('link', { name: /^(?!See all)/ })

    expect(cards.map((card) => card.getAttribute('href'))).toEqual(['/series/series-2'])
  })

  it('shouldShowNoShelfWhenEveryTargetIsOfAnUnknownKind', async () => {
    const home = serveHome({ shows: [recentlyAddedEdge({ id: 'album' })] })
    home.failing = (answer) => {
      shelfIn(answer).edges[0].node!.target = { __typename: 'Album' }
      return []
    }
    renderAppAt('/')

    expect(await screen.findByText('Nothing to watch yet.')).toBeVisible()
    expect(screen.queryByRole('heading', { name: 'Recently added in TV' })).not.toBeInTheDocument()
  })

  it.each([
    {
      lost: 'node',
      at: ['addedAt'],
      lose: (edge: AnswerEdge) => {
        edge.node = null
      },
    },
    {
      lost: 'target',
      at: ['target', 'seasonNumber'],
      lose: (edge: AnswerEdge) => {
        edge.node!.target = null
      },
    },
  ])('shouldKeepATitleOnRefreshWhenItLosesIts $lost', async ({ at, lose }) => {
    const movie = movieTarget({ runtime: 90 })
    const show = recentlyAddedEdge({
      target: seasonTarget(),
      episodeCount: 2,
      addedAt: addedOn(20),
    })
    const home = serveHome({ shows: [show, recentlyAddedEdge({ target: movie })] })
    await openHome(home)
    expect(screen.getByRole('link', { name: /2 new episodes/ })).toBeVisible()

    home.shelves.set(SHOWS.id, [show, recentlyAddedEdge({ target: movieTarget({ runtime: 61 }) })])
    home.failing = (answer) => {
      lose(shelfIn(answer).edges[0])
      const path = ['libraries', 1, 'recentlyAdded', 'edges', 0, 'node', ...at]
      return [{ path, message: 'Unavailable.', extensions: { code: 'UNAVAILABLE' } }]
    }
    comeBackOnline()

    expect(await screen.findByText('2024 · 1h 01m')).toBeVisible()
    expect(screen.getByRole('link', { name: /2 new episodes/ })).toBeVisible()
  })

  it('shouldOfferRetryWhenTheOnlyTargetFails', async () => {
    const home = serveHome({ shows: [recentlyAddedEdge({ id: 'lost', target: null })] })
    home.failing = () => [
      {
        path: ['libraries', 1, 'recentlyAdded', 'edges', 0, 'node', 'target'],
        message: 'Titles unavailable.',
        extensions: { code: 'UNAVAILABLE' },
      },
    ]
    renderAppAt('/')

    expect(await screen.findByRole('alert')).toHaveTextContent('Titles unavailable.')
    expect(screen.getByRole('button', { name: 'Retry' })).toBeVisible()
  })
})

describe('The watch state that Continue watching and Recently added share', () => {
  const movie = watchingMovie({ id: 'march', orderKey: null })
  const episode = watchingEpisode({ id: 'pilot', orderKey: null })
  // The billboard and the Continue watching card play either one. A shelf plays only an episode.
  const titles = [
    {
      kind: 'Movie',
      watching: movie,
      target: movieTarget(movie),
      link: '/play/file-march?movie=march',
      links: 2,
    },
    {
      kind: 'Episode',
      watching: episode,
      target: episodeTarget(episode),
      link: '/play/file-pilot?episode=pilot',
      links: 3,
    },
  ]
  const resumed = (link: string) => `${link}&position=600`

  describe.each(titles)('of one $kind', ({ watching, target, link, links }) => {
    function serveTitle() {
      const home = serveHome({ shows: [recentlyAddedEdge({ target })] })
      home.watching = [watching]
      return home
    }

    it('shouldResumeWhenRecentlyAddedFailsToReadIt', async () => {
      const home = serveTitle()
      home.failing = failArrivedWatchState

      await openHome(home)

      expect(playLinks()).toEqual(Array(links).fill(resumed(link)))
    })

    it('shouldResumeWhenTheRetryOfTheShelfFailsToReadIt', async () => {
      const home = serveTitle()
      home.failing = failAt(['libraries', 1, 'recentlyAdded'])
      renderAppAt('/')
      await waitFor(() => expect(home.reads).toBe(2))
      const retry = await screen.findByRole('button', { name: 'Retry' })
      await waitFor(() => expect(retry).toHaveAttribute('aria-busy', 'false'))
      home.failing = failArrivedWatchState

      await userEvent.setup().click(retry)

      await findShelf('TV')
      expect(playLinks()).toEqual(Array(links).fill(resumed(link)))
      await waitFor(() => expect(home.reads).toBe(3))
      await waitFor(() => expect(isLive(home, SHOWS.id)).toBe(true))
      expect(playLinks()).toEqual(Array(links).fill(resumed(link)))
    })

    it('shouldResumeAtTheLastKnownPositionWhenNeitherListCanReadIt', async () => {
      const home = serveTitle()
      await openHome(home)
      home.failing = (answer) => [
        ...failWatchState('continueWatching', 'edges', 0, 'node')(answer),
        ...failArrivedWatchState(answer),
      ]

      home.shelves.set(FILMS.id, [film({ id: 'april', day: 20 })])

      comeBackOnline()

      await findShelf('Films')
      expect(playLinks()).toEqual(Array(links).fill(resumed(link)))
    })

    it('shouldStartOverWhenTheServerClearsThePosition', async () => {
      const home = serveTitle()
      await openHome(home)
      const cleared = { selectedProfileState: selectedProfileState() }
      home.watching = [{ ...watching, ...cleared }]
      home.shelves.set(SHOWS.id, [recentlyAddedEdge({ target: { ...target, ...cleared } })])

      comeBackOnline()

      await waitFor(() => expect(playLinks()).toEqual(Array(links).fill(link)))
    })
  })
})
