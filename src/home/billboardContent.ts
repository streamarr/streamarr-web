import type { ContinueWatchingItemFieldsFragment as ContinueWatchingItem } from '../graphql/generated/graphql'
import { resolveAmbientColors } from '../media/ambientSource'
import type { AmbientTheme } from '../media/ambientTheme'
import { formatEpisodeLabel, formatRelativeTime, formatRuntime } from '../media/formatting'
import { pickImageVariant, type PickedImage } from '../media/images'
import type { MediaTitleSearch } from '../streaming/usePlayerTitle'
import { watchStateOf } from '../media/selectedProfileWatchState'
import type { ArrivedMedia } from './recentlyAdded'

export interface BillboardMetadataEntry {
  label: string
  value: string
}

export interface BillboardContent {
  title: string
  tagline: string | null
  synopsis: string | null
  backdrop: PickedImage | null
  blurHash: string | null
  // The featured title's theme, so the billboard's action can take its accent (principle 10.3).
  ambientTheme: AmbientTheme | null
  metadata: BillboardMetadataEntry[]
  ctaLabel: string
  ctaFileId: string | null
  ctaMediaTitle: MediaTitleSearch | null
  ctaPositionSeconds: number | null
}

type ContinueWatchingMovie = Extract<ContinueWatchingItem, { __typename: 'Movie' }>
type ContinueWatchingEpisode = Extract<ContinueWatchingItem, { __typename: 'Episode' }>
type ArrivedMovie = Extract<ArrivedMedia['target'], { __typename: 'Movie' }>
type ArrivedEpisode = Extract<ArrivedMedia['target'], { __typename: 'Episode' }>
type ArrivedSeries = ArrivedEpisode['season']['series']

export function billboardFromContinueWatching(media: ContinueWatchingItem): BillboardContent {
  return media.__typename === 'Movie' ? movieBillboard(media) : episodeBillboard(media)
}

export function billboardFromRecentlyAdded(media: ArrivedMedia): BillboardContent {
  const { target } = media
  if (target.__typename === 'Movie') return arrivedMovieBillboard(target, media)
  if (target.__typename === 'Episode') return arrivedEpisodeBillboard(target, media)
  if (target.__typename === 'Season') {
    return arrivedSeriesBillboard(target.series, media, {
      synopsis: target.overview,
      arrived: { label: 'Season', value: target.title ?? String(target.seasonNumber) },
    })
  }
  return arrivedSeriesBillboard(target, media, {
    synopsis: null,
    arrived: { label: 'Seasons', value: String(target.seasons.length) },
  })
}

function movieBillboard(movie: ContinueWatchingMovie): BillboardContent {
  const backdrop = movie.images[0] ?? null
  const position = resumePosition(watchStateOf(movie)?.watchProgress)
  return {
    title: movie.title ?? 'Untitled',
    tagline: movie.tagline,
    synopsis: movie.summary,
    backdrop: pickImageVariant(backdrop, 'LARGE'),
    blurHash: backdrop?.blurHash ?? null,
    ambientTheme: resolveAmbientColors(movie.images)?.theme ?? null,
    metadata: [
      { label: 'Runtime', value: movie.runtime != null ? formatRuntime(movie.runtime) : '—' },
      { label: 'Genre', value: genreLabel(movie.genres) },
      { label: 'Added', value: formatRelativeTime(movie.addedAt) },
    ],
    ctaLabel: position ? 'Resume' : 'Play',
    ctaFileId: movie.files.find((file) => file !== null)?.id ?? null,
    ctaMediaTitle: { movie: movie.id },
    ctaPositionSeconds: position,
  }
}

function episodeBillboard(episode: ContinueWatchingEpisode): BillboardContent {
  const series = episode.season.series
  const backdrop = series.images[0] ?? null
  const position = resumePosition(watchStateOf(episode)?.watchProgress)
  return {
    title: series.title ?? 'Untitled',
    tagline: series.tagline,
    synopsis: episode.overview ?? series.summary,
    backdrop: pickImageVariant(backdrop, 'LARGE'),
    blurHash: backdrop?.blurHash ?? null,
    ambientTheme: resolveAmbientColors(series.images)?.theme ?? null,
    metadata: [
      { label: 'Seasons', value: String(series.seasons.length) },
      { label: 'Genre', value: genreLabel(series.genres) },
      { label: 'Added', value: series.addedAt ? formatRelativeTime(series.addedAt) : '—' },
    ],
    // Resume = mid-watch stream, Continue = next unwatched episode (principle 14).
    ctaLabel: `${position ? 'Resume' : 'Continue'} ${formatEpisodeLabel(episode.season.seasonNumber, episode.episodeNumber)}`,
    ctaFileId: episode.files.find((file) => file !== null)?.id ?? null,
    ctaMediaTitle: { episode: episode.id },
    ctaPositionSeconds: position,
  }
}

function arrivedMovieBillboard(movie: ArrivedMovie, { addedAt }: ArrivedMedia): BillboardContent {
  const backdrop = movie.backdropImages[0] ?? null
  const position = resumePosition(watchStateOf(movie)?.watchProgress)
  return {
    title: movie.title ?? 'Untitled',
    tagline: movie.tagline,
    synopsis: movie.summary,
    backdrop: pickImageVariant(backdrop, 'LARGE'),
    blurHash: backdrop?.blurHash ?? null,
    ambientTheme: resolveAmbientColors(movie.backdropImages)?.theme ?? null,
    metadata: [
      { label: 'Runtime', value: movie.runtime != null ? formatRuntime(movie.runtime) : '—' },
      { label: 'Genre', value: genreLabel(movie.genres) },
      { label: 'Added', value: formatRelativeTime(addedAt) },
    ],
    ctaLabel: position ? 'Resume' : 'Play',
    ctaFileId: movie.files.find((file) => file !== null)?.id ?? null,
    ctaMediaTitle: { movie: movie.id },
    ctaPositionSeconds: position,
  }
}

function arrivedEpisodeBillboard(episode: ArrivedEpisode, media: ArrivedMedia): BillboardContent {
  const number = formatEpisodeLabel(episode.season.seasonNumber, episode.episodeNumber)
  const position = resumePosition(watchStateOf(episode)?.watchProgress)
  return {
    ...arrivedSeriesBillboard(
      episode.season.series,
      { ...media, episodeCount: null },
      {
        synopsis: episode.overview,
        arrived: {
          label: 'Episode',
          value: episode.title ? `${number} · ${episode.title}` : number,
        },
      },
    ),
    ctaLabel: `${position ? 'Resume' : 'Play'} ${number}`,
    ctaFileId: episode.files.find((file) => file !== null)?.id ?? null,
    ctaMediaTitle: { episode: episode.id },
    ctaPositionSeconds: position,
  }
}

function arrivedSeriesBillboard(
  series: ArrivedSeries,
  { addedAt, episodeCount }: Pick<ArrivedMedia, 'addedAt' | 'episodeCount'>,
  { synopsis, arrived }: { synopsis: string | null; arrived: BillboardMetadataEntry },
): BillboardContent {
  const backdrop = series.backdropImages[0] ?? null
  return {
    title: series.title ?? 'Untitled',
    tagline: series.tagline,
    synopsis: synopsis ?? series.summary,
    backdrop: pickImageVariant(backdrop, 'LARGE'),
    blurHash: backdrop?.blurHash ?? null,
    ambientTheme: resolveAmbientColors(series.backdropImages)?.theme ?? null,
    metadata: [
      arrived,
      ...(episodeCount === null
        ? []
        : [{ label: 'New episodes', value: episodeCount.toLocaleString() }]),
      { label: 'Genre', value: genreLabel(series.genres) },
      { label: 'Added', value: formatRelativeTime(addedAt) },
    ],
    ctaLabel: 'Play',
    ctaFileId: null,
    ctaMediaTitle: null,
    ctaPositionSeconds: null,
  }
}

function resumePosition(progress: { positionSeconds: number } | null | undefined): number | null {
  return progress && progress.positionSeconds > 0 ? progress.positionSeconds : null
}

function genreLabel(genres: ReadonlyArray<{ name: string } | null>): string {
  const names = genres
    .filter((genre): genre is { name: string } => genre !== null)
    .map((genre) => genre.name)
  return names.length > 0 ? names.join(', ') : '—'
}
