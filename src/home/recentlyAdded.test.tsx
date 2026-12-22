import { screen, within } from '@testing-library/react'
import { graphql, HttpResponse } from 'msw'
import { describe, expect, it } from 'vitest'
import { watchingConnection } from '../test/continueWatchingFixtures'
import { serveGraphqlSocket } from '../test/graphqlSocket'
import { meFixture, profileFixture } from '../test/meFixture'
import {
  episodeTarget,
  movieTarget,
  poster,
  recentlyAddedEdge,
  recentlyAddedMedia,
  recentlyAddedShelf,
  seasonTarget,
  seriesTarget,
} from '../test/recentlyAddedFixtures'
import { renderAppAt } from '../test/render'
import { selectedProfileState } from '../test/selectedProfileStateFixture'
import { server } from '../test/server'

const SHOWS = {
  __typename: 'Library' as const,
  id: 'shows',
  name: 'TV',
  type: 'SERIES' as const,
}

function serveHome(edges: { cursor: string; node: unknown }[]) {
  server.use(
    graphql.query('Me', () =>
      HttpResponse.json({
        data: {
          me: meFixture({ scope: 'profile', profiles: [profileFixture({ selected: true })] }),
        },
      }),
    ),
    graphql.query('Libraries', () => HttpResponse.json({ data: { libraries: [SHOWS] } })),
    graphql.query('Home', () =>
      HttpResponse.json({
        data: {
          continueWatching: watchingConnection([]),
          libraries: [{ ...SHOWS, recentlyAdded: recentlyAddedShelf(edges) }],
        },
      }),
    ),
  )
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
      lines: ['2020 · 2 seasons', '1,204 new episodes'],
    },
  ])('shouldSayWhatArrivedAndOpenIt: $kind', async ({ edge, href, title, lines }) => {
    serveHome([recentlyAddedEdge(edge)])
    serveGraphqlSocket()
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
    serveHome([recentlyAddedEdge({ target: episodeTarget({ selectedProfileState: watching }) })])
    renderAppAt('/')

    const card = (await findShelf('TV')).getByRole('link', { name: /Breakage/ })

    expect(card).toHaveAttribute('href', '/play/file-5?episode=episode-5&position=600')
    expect(within(card).getByRole('progressbar')).toHaveAttribute('aria-valuenow', '40')
  })

  it('shouldOpenTheSeasonWhenNoFileOfTheEpisodeIsAvailable', async () => {
    serveHome([recentlyAddedEdge({ target: episodeTarget({ files: [null] }) })])
    renderAppAt('/')

    const card = (await findShelf('TV')).getByRole('link', { name: /Breakage/ })

    expect(card).toHaveAttribute('href', '/season/season-2')
  })

  it.each([
    ['the season', [poster('/season.jpg')], '/season.jpg'],
    ['the series when the season has none', [], '/series.jpg'],
  ])('shouldShowThePosterOf %s', async (_source, images, url) => {
    const series = { images: [poster('/series.jpg')] }
    serveHome([
      recentlyAddedEdge({ target: seasonTarget({ images, series }), episodeCount: 2 }),
      recentlyAddedEdge({
        target: episodeTarget({ season: { images, series: { ...series, id: 'other' } } }),
      }),
    ])
    renderAppAt('/')

    const posters = (await findShelf('TV')).getAllByRole('img', { name: 'Grid Series' })

    expect(posters.map((image) => image.getAttribute('src'))).toEqual([url, url])
  })

  it('shouldShowTheOtherMediaWhenATargetFailedOrIsOfAnUnknownKind', async () => {
    const unknown = { ...recentlyAddedMedia({ id: 'album' }), target: { __typename: 'Album' } }
    serveHome([
      recentlyAddedEdge({ id: 'failed', target: null }),
      { ...recentlyAddedEdge({ id: 'album' }), node: unknown },
      recentlyAddedEdge(),
    ])
    renderAppAt('/')

    const cards = (await findShelf('TV')).getAllByRole('link', { name: /^(?!See all)/ })

    expect(cards.map((card) => card.getAttribute('href'))).toEqual(['/movie/movie-2'])
  })
})
