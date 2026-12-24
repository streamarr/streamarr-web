import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ContinueWatchingItemFieldsFragment as ContinueWatchingItem } from '../graphql/generated/graphql'
import {
  episodeTarget,
  movieTarget,
  recentlyAddedMedia,
  seasonTarget,
  seriesTarget,
} from '../test/recentlyAddedFixtures'
import { selectedProfileState, stoppedAt } from '../test/selectedProfileStateFixture'
import { billboardFromContinueWatching, billboardFromRecentlyAdded } from './billboardContent'
import type { ArrivedMedia } from './recentlyAdded'

const TEAL = {
  base: '#071f1b',
  panel: '#0e3b34',
  selected: '#123f38',
  accent: '#6fe0bf',
  onAccent: '#06231c',
  textPrimary: '#ffffff',
  textSecondary: '#b9d6cf',
}

function coloredBackdrop(url: string) {
  return {
    aspectRatio: 1.78,
    blurHash: null,
    ambientColors: {
      topLeft: '#071f1b',
      topRight: '#071f1b',
      bottomRight: '#071f1b',
      bottomLeft: '#071f1b',
      primary: '#0d322c',
      theme: TEAL,
    },
    variants: [{ id: url, size: 'LARGE' as const, width: 1920, height: 1080, url }],
  }
}

function continueWatchingMovie(
  overrides: Record<string, unknown> = {},
): Extract<ContinueWatchingItem, { __typename: 'Movie' }> {
  return {
    __typename: 'Movie',
    id: 'movie-1',
    title: 'Everlight',
    tagline: 'Change begins with a whisper.',
    summary: 'A quiet town discovers a secret.',
    runtime: 142,
    addedAt: '2026-08-26T12:00:00Z',
    genres: [{ id: 'g1', name: 'Drama' }],
    images: [
      {
        aspectRatio: 1.78,
        blurHash: 'HASH',
        ambientColors: null,
        variants: [
          { id: 'v1', size: 'LARGE', width: 1920, height: 1080, url: 'movie-backdrop.jpg' },
        ],
      },
    ],
    selectedProfileState: selectedProfileState(),
    files: [{ id: 'file-1' }],
    ...overrides,
  }
}

function continueWatchingEpisode(
  overrides: Record<string, unknown> = {},
): Extract<ContinueWatchingItem, { __typename: 'Episode' }> {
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
        addedAt: '2026-08-27T09:00:00Z',
        genres: [{ id: 'g2', name: 'Crime' }],
        seasons: [{ id: 's1' }, { id: 's2' }, { id: 's3' }, { id: 's4' }],
        images: [
          {
            aspectRatio: 1.78,
            blurHash: 'SERIESHASH',
            ambientColors: null,
            variants: [
              { id: 'v2', size: 'LARGE', width: 1920, height: 1080, url: 'series-backdrop.jpg' },
            ],
          },
        ],
      },
    },
    ...overrides,
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-08-28T12:00:00Z') })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('billboardFromContinueWatching', () => {
  it('shouldDescribeAMovieAndOfferPlayWhenItWasNeverStarted', () => {
    const content = billboardFromContinueWatching(continueWatchingMovie())
    expect(content.title).toBe('Everlight')
    expect(content.metadata).toEqual([
      { label: 'Runtime', value: '2h 22m' },
      { label: 'Genre', value: 'Drama' },
      { label: 'Added', value: '2 days ago' },
    ])
    expect(content.ctaLabel).toBe('Play')
    expect(content.ctaFileId).toBe('file-1')
    expect(content.ctaPositionSeconds).toBeNull()
  })

  it('shouldOfferResumeAtTheSavedPositionWhenAMovieIsInProgress', () => {
    const content = billboardFromContinueWatching(
      continueWatchingMovie({
        selectedProfileState: selectedProfileState({
          watchStatus: 'IN_PROGRESS',
          watchProgress: { positionSeconds: 10, percentComplete: 5, durationSeconds: 100 },
        }),
      }),
    )
    expect(content.ctaLabel).toBe('Resume')
    expect(content.ctaPositionSeconds).toBe(10)
  })

  it('shouldContinueFromTheStartWhenAnEpisodeHasNoSelectedProfileState', () => {
    const content = billboardFromContinueWatching(
      continueWatchingEpisode({ selectedProfileState: null }),
    )
    expect(content.ctaLabel).toBe('Continue S2 E5')
    expect(content.ctaPositionSeconds).toBeNull()
  })

  it('shouldDescribeTheSeriesAndResumeTheEpisodeWhenAnEpisodeIsInProgress', () => {
    const content = billboardFromContinueWatching(continueWatchingEpisode())
    expect(content.title).toBe('Northern Line')
    expect(content.metadata).toEqual([
      { label: 'Seasons', value: '4' },
      { label: 'Genre', value: 'Crime' },
      { label: 'Added', value: '1 day ago' },
    ])
    expect(content.ctaLabel).toBe('Resume S2 E5')
    expect(content.ctaFileId).toBe('file-2')
    expect(content.ctaPositionSeconds).toBe(600)
  })

  it('shouldLeaveTheAddedTimeOpenWhenTheSeriesHasNone', () => {
    const episode = continueWatchingEpisode()
    const series = { ...episode.season.series, addedAt: null }
    const content = billboardFromContinueWatching({
      ...episode,
      season: { ...episode.season, series },
    })
    expect(content.metadata).toContainEqual({ label: 'Added', value: '—' })
  })

  it('shouldUseTheSeriesSummaryWhenTheEpisodeHasNoOverview', () => {
    const content = billboardFromContinueWatching(continueWatchingEpisode({ overview: null }))
    expect(content.synopsis).toBe('A crime drama.')
  })

  it('shouldCarryTheAmbientThemeOfAMovie', () => {
    const content = billboardFromContinueWatching(
      continueWatchingMovie({ images: [coloredBackdrop('movie-backdrop.jpg')] }),
    )
    expect(content.ambientTheme).toEqual(TEAL)
  })

  it('shouldCarryTheAmbientThemeOfTheSeriesWhenAnEpisodeIsBeingWatched', () => {
    const episode = continueWatchingEpisode()
    const content = billboardFromContinueWatching({
      ...episode,
      season: {
        ...episode.season,
        series: { ...episode.season.series, images: [coloredBackdrop('series-backdrop.jpg')] },
      },
    })
    expect(content.ambientTheme).toEqual(TEAL)
  })

  it('shouldCarryNoAmbientThemeWhenTheBackdropHasNoColors', () => {
    expect(billboardFromContinueWatching(continueWatchingMovie()).ambientTheme).toBeNull()
  })

  it('shouldUseTheEpisodeOverviewWhenItHasOne', () => {
    const content = billboardFromContinueWatching(continueWatchingEpisode())
    expect(content.synopsis).toBe('The team regroups.')
  })
})

describe('billboardFromRecentlyAdded', () => {
  const added = { label: 'Added', value: '3 weeks ago' }
  const crime = { label: 'Genre', value: 'Crime' }
  const series = { title: 'Northern Line', genres: [{ id: 'g2', name: 'Crime' }] }

  it.each([
    {
      kind: 'Movie',
      media: recentlyAddedMedia({ target: movieTarget({ genres: series.genres }) }),
      title: 'Grid Movie',
      metadata: [{ label: 'Runtime', value: '1h 30m' }, crime, added],
      action: { ctaLabel: 'Play', ctaFileId: 'file-3', ctaMediaTitle: { movie: 'movie-2' } },
    },
    {
      kind: 'Episode',
      media: recentlyAddedMedia({
        target: episodeTarget({ season: { series } }),
        episodeCount: 1,
      }),
      title: 'Northern Line',
      metadata: [{ label: 'Episode', value: 'S2 E5 · Breakage' }, crime, added],
      action: {
        ctaLabel: 'Play S2 E5',
        ctaFileId: 'file-5',
        ctaMediaTitle: { episode: 'episode-5' },
      },
    },
    {
      kind: 'Season',
      media: recentlyAddedMedia({ target: seasonTarget({ series }), episodeCount: 3 }),
      title: 'Northern Line',
      metadata: [
        { label: 'Season', value: '2' },
        { label: 'New episodes', value: '3' },
        crime,
        added,
      ],
      action: { ctaFileId: null, ctaMediaTitle: null },
    },
    {
      kind: 'Series',
      media: recentlyAddedMedia({ target: seriesTarget(series), episodeCount: 12 }),
      title: 'Northern Line',
      metadata: [
        { label: 'Seasons', value: '2' },
        { label: 'New episodes', value: '12' },
        crime,
        added,
      ],
      action: { ctaFileId: null, ctaMediaTitle: null },
    },
  ])('shouldDescribeWhatArrivedFor: $kind', ({ media, title, metadata, action }) => {
    const content = billboardFromRecentlyAdded(media as ArrivedMedia)
    expect(content).toMatchObject({ title, ...action, ctaPositionSeconds: null })
    expect(content.metadata).toEqual(metadata)
  })

  it.each([
    { target: movieTarget({ selectedProfileState: stoppedAt(600) }), label: 'Resume' },
    { target: episodeTarget({ selectedProfileState: stoppedAt(600) }), label: 'Resume S2 E5' },
  ])('shouldOfferResumeAtTheSavedPositionWhenATitleThatArrivedIsInProgress: $label', (arrived) => {
    const media = recentlyAddedMedia({ target: arrived.target }) as ArrivedMedia
    expect(billboardFromRecentlyAdded(media)).toMatchObject({
      ctaLabel: arrived.label,
      ctaPositionSeconds: 600,
    })
  })

  it.each([
    ['the season', 'The city floods.', 'The city floods.'],
    ['the series', null, 'A crime drama.'],
  ])('shouldTakeTheSeasonBillboardSynopsisFrom %s', (_source, overview, synopsis) => {
    const target = seasonTarget({ overview, series: { summary: 'A crime drama.' } })
    const content = billboardFromRecentlyAdded(recentlyAddedMedia({ target }) as ArrivedMedia)
    expect(content.synopsis).toBe(synopsis)
  })

  it.each([
    ['a movie', movieTarget({ backdropImages: [coloredBackdrop('backdrop.jpg')] })],
    [
      'an episode',
      episodeTarget({ season: { series: { backdropImages: [coloredBackdrop('backdrop.jpg')] } } }),
    ],
  ])('shouldCarryTheBackdropAndAmbientThemeOf %s', (_kind, target) => {
    const content = billboardFromRecentlyAdded(recentlyAddedMedia({ target }) as ArrivedMedia)
    expect(content.ambientTheme).toEqual(TEAL)
    expect(content.backdrop?.url).toBe('backdrop.jpg')
  })
})
