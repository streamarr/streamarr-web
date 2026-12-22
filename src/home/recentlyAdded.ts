import type {
  MediaType,
  RecentlyAddedMediaFieldsFragment,
  RecentlyAddedShelfFragment,
} from '../graphql/generated/graphql'
import { definedEdges } from '../media/edges'
import { pickImageVariant, type PickedImage } from '../media/images'
import { watchStateOf } from '../media/selectedProfileWatchState'
import { summarizeMedia } from '../media/summarizeMedia'
import { badgeFromWatchState, type WatchedBadgeProps } from '../media/WatchedBadge'

type Target = NonNullable<RecentlyAddedMediaFieldsFragment['target']>
type Season = Extract<Target, { __typename: 'Episode' }>['season']

/** Recently added media whose target Home can show and open. */
export type ArrivedMedia = Omit<RecentlyAddedMediaFieldsFragment, 'target'> & { target: Target }

interface ArrivedSummary {
  title: string
  meta: string
  detail: string | null
  poster: PickedImage | null
  blurHash: string | null
  badge: WatchedBadgeProps | undefined
}

// The server can add a kind of target before this client knows how to open it.
const KNOWN_TARGETS = new Set<string>(['Movie', 'Series', 'Season', 'Episode'])

export function hasShelf(library: { type: MediaType }): boolean {
  return library.type === 'MOVIE' || library.type === 'SERIES'
}

export function arrivedMedia(
  shelf: RecentlyAddedShelfFragment['recentlyAdded'] | undefined,
): ArrivedMedia[] {
  return definedEdges(shelf?.edges)
    .map((edge) => edge.node)
    .filter(
      (media): media is typeof media & ArrivedMedia =>
        media.target != null && KNOWN_TARGETS.has(media.target.__typename),
    )
}

// The server leaves out zero fractions, so its times do not sort as text.
export function addedLater(media: ArrivedMedia, other: ArrivedMedia): boolean {
  return Date.parse(media.addedAt) > Date.parse(other.addedAt)
}

export function summarizeArrival(media: ArrivedMedia): ArrivedSummary {
  const watchState = watchStateOf(media.target)
  return {
    ...describeArrival(media),
    badge: badgeFromWatchState(
      watchState?.watchStatus ?? null,
      watchState?.watchProgress?.percentComplete ?? null,
    ),
  }
}

function describeArrival({ target, episodeCount }: ArrivedMedia): Omit<ArrivedSummary, 'badge'> {
  if (target.__typename === 'Episode') {
    return {
      ...seriesTitleAndPoster(target.season),
      meta: episodeNumber(target),
      detail: target.title,
    }
  }
  if (target.__typename === 'Season') {
    return {
      ...seriesTitleAndPoster(target),
      meta: seasonName(target),
      detail: newEpisodes(episodeCount),
    }
  }
  const { title, meta, poster, blurHash } = summarizeMedia(target)
  return { title, meta, poster, blurHash, detail: newEpisodes(episodeCount) }
}

function seriesTitleAndPoster(season: Season) {
  const poster = season.images[0] ?? season.series.images[0] ?? null
  return {
    title: season.series.title ?? 'Untitled',
    poster: pickImageVariant(poster, 'MEDIUM'),
    blurHash: poster?.blurHash ?? null,
  }
}

export function seasonName(season: { title: string | null; seasonNumber: number }): string {
  return season.title ?? `Season ${season.seasonNumber}`
}

export function episodeNumber(episode: {
  episodeNumber: number
  season: { seasonNumber: number }
}): string {
  return `S${episode.season.seasonNumber} E${episode.episodeNumber}`
}

function newEpisodes(count: number | null): string | null {
  if (count === null) return null
  return `${count.toLocaleString()} new episode${count === 1 ? '' : 's'}`
}
