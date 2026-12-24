import type {
  MediaType,
  RecentlyAddedMediaFieldsFragment,
  RecentlyAddedShelfFragment,
} from '../graphql/generated/graphql'
import { definedEdges } from '../media/edges'
import { formatEpisodeLabel } from '../media/formatting'
import { pickImageVariant, type PickedImage } from '../media/images'
import { watchStateOf } from '../media/selectedProfileWatchState'
import { summarizeMedia } from '../media/summarizeMedia'
import { badgeFromWatchState, type WatchedBadgeProps } from '../media/WatchedBadge'

type ArrivedItem = NonNullable<RecentlyAddedMediaFieldsFragment['item']>
type Season = Extract<ArrivedItem, { __typename: 'Episode' }>['season']

/** Recently added media whose item Home can show and open. */
export type ArrivedMedia = Omit<RecentlyAddedMediaFieldsFragment, 'item'> & { item: ArrivedItem }

interface ArrivedSummary {
  title: string
  meta: string
  detail: string | null
  poster: PickedImage | null
  blurHash: string | null
  badge: WatchedBadgeProps | undefined
}

// The server can add a kind of item before this client knows how to open it.
const KNOWN_ITEMS = new Set<string>(['Movie', 'Series', 'Season', 'Episode'])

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
        media.item != null && KNOWN_ITEMS.has(media.item.__typename),
    )
}

// The server leaves out zero fractions, so its times do not sort as text.
export function addedLater(media: ArrivedMedia, other: ArrivedMedia): boolean {
  return Date.parse(media.addedAt) > Date.parse(other.addedAt)
}

export function summarizeArrival(media: ArrivedMedia): ArrivedSummary {
  const watchState = watchStateOf(media.item)
  return {
    ...describeArrival(media),
    badge: badgeFromWatchState(
      watchState?.watchStatus ?? null,
      watchState?.watchProgress?.percentComplete ?? null,
    ),
  }
}

function describeArrival({ item, episodeCount }: ArrivedMedia): Omit<ArrivedSummary, 'badge'> {
  if (item.__typename === 'Episode') {
    return {
      ...seriesTitleAndPoster(item.season),
      meta: formatEpisodeLabel(item.season.seasonNumber, item.episodeNumber),
      detail: item.title,
    }
  }
  if (item.__typename === 'Season') {
    return {
      ...seriesTitleAndPoster(item),
      meta: seasonName(item),
      detail: newEpisodes(episodeCount),
    }
  }
  const { title, meta, poster, blurHash } = summarizeMedia(item)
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

function newEpisodes(count: number | null): string | null {
  if (count === null) return null
  return `${count.toLocaleString()} new episode${count === 1 ? '' : 's'}`
}
