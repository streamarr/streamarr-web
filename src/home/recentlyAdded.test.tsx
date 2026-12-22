import { screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { comeBackOnline } from '../test/graphqlResponses'
import { openHome, serveHome, SHOWS } from '../test/homeServer'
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
