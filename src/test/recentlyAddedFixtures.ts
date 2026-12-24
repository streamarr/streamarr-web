import { removedFromList } from './removedFromList'
import { selectedProfileState } from './selectedProfileStateFixture'

export function poster(url: string) {
  return {
    __typename: 'Image' as const,
    aspectRatio: 0.67,
    blurHash: null,
    ambientColors: null,
    variants: [
      {
        __typename: 'ImageVariant' as const,
        id: url,
        size: 'MEDIUM',
        width: 342,
        height: 513,
        url,
      },
    ],
  }
}

interface TitleOptions extends Record<string, unknown> {
  title?: string
}

export function movieItem(overrides: TitleOptions = {}) {
  return {
    __typename: 'Movie' as const,
    id: 'movie-2',
    title: 'Grid Movie',
    titleSort: overrides.title ?? 'Grid Movie',
    releaseDate: '2024-01-01',
    runtime: 90,
    movieAddedAt: '2026-08-01T00:00:00Z',
    tagline: null,
    summary: null,
    genres: [],
    files: [{ __typename: 'MediaFile' as const, id: 'file-3' }],
    images: [],
    backdropImages: [],
    selectedProfileState: selectedProfileState(),
    ...overrides,
  }
}

export function seriesItem(overrides: TitleOptions = {}) {
  return {
    __typename: 'Series' as const,
    id: 'series-2',
    title: 'Grid Series',
    titleSort: overrides.title ?? 'Grid Series',
    firstAirDate: '2020-01-01',
    addedAt: '2026-08-01T00:00:00Z',
    tagline: null,
    summary: null,
    genres: [],
    seasons: [
      { __typename: 'Season' as const, id: 'season-1' },
      { __typename: 'Season' as const, id: 'season-2' },
    ],
    images: [],
    backdropImages: [],
    selectedProfileState: selectedProfileState(),
    ...overrides,
  }
}

export function seasonItem({ series = {}, ...overrides }: Record<string, unknown> = {}) {
  return {
    __typename: 'Season' as const,
    id: 'season-2',
    title: null,
    seasonNumber: 2,
    overview: null,
    images: [],
    selectedProfileState: selectedProfileState(),
    series: seriesItem(series as Record<string, unknown>),
    ...overrides,
  }
}

export function episodeItem({ season = {}, ...overrides }: Record<string, unknown> = {}) {
  return {
    __typename: 'Episode' as const,
    id: 'episode-5',
    title: 'Breakage',
    episodeNumber: 5,
    overview: null,
    files: [{ __typename: 'MediaFile' as const, id: 'file-5' }],
    selectedProfileState: selectedProfileState(),
    season: seasonItem(season as Record<string, unknown>),
    ...overrides,
  }
}

export type ArrivedItem = ReturnType<
  typeof movieItem | typeof seriesItem | typeof seasonItem | typeof episodeItem
>

export interface RecentlyAddedOptions {
  item?: ArrivedItem | null
  /** The movie or series, which stays the same when the item changes. */
  id?: string
  addedAt?: string
  episodeCount?: number | null
  orderKey?: string
}

/** Noon of a day in August 2026, written as the server writes it. */
export function addedOn(day: number) {
  return new Date(Date.UTC(2026, 7, day, 12)).toISOString().replace('.000Z', 'Z')
}

export function recentlyAddedMedia({
  item = movieItem(),
  id = titleOf(item),
  addedAt = '2026-08-01T00:00:00Z',
  episodeCount = null,
}: RecentlyAddedOptions = {}) {
  return {
    __typename: 'RecentlyAddedMedia' as const,
    id,
    addedAt,
    episodeCount,
    item: item && addedWith(item, addedAt),
  }
}

/** The server gives a movie or series the date of its newest media. */
function addedWith(item: ArrivedItem, addedAt: string): ArrivedItem {
  if (item.__typename === 'Season') return { ...item, series: { ...item.series, addedAt } }
  if (item.__typename === 'Episode') {
    const { season } = item
    return { ...item, season: { ...season, series: { ...season.series, addedAt } } }
  }
  if (item.__typename === 'Series') return { ...item, addedAt }
  return { ...item, movieAddedAt: addedAt }
}

function titleOf(item: ArrivedItem | null): string {
  if (item?.__typename === 'Season') return item.series.id
  if (item?.__typename === 'Episode') return item.season.series.id
  return item?.id ?? 'title'
}

function sortTitleOf(item: ArrivedItem | null): string {
  if (item?.__typename === 'Season') return item.series.titleSort
  if (item?.__typename === 'Episode') return item.season.series.titleSort
  return item?.titleSort ?? ''
}

/** An edge whose key sorts as the server's does: the newest media first, then by title and id. */
export function recentlyAddedEdge({ orderKey, ...options }: RecentlyAddedOptions = {}) {
  const node = recentlyAddedMedia(options)
  const time = String(9e15 - Date.parse(node.addedAt)).padStart(16, '0')
  const key = orderKey ?? [time, sortTitleOf(node.item), node.id].join('|')
  return {
    __typename: 'RecentlyAddedEdge' as const,
    cursor: `cursor-${key}`,
    orderKey: key,
    node,
  }
}

export function recentlyAddedShelf<TEdge extends { cursor: string } | null = never>(
  edges: TEdge[] = [],
  { hasNextPage = false }: { hasNextPage?: boolean } = {},
) {
  return {
    __typename: 'RecentlyAddedConnection' as const,
    edges,
    pageInfo: {
      __typename: 'PageInfo' as const,
      hasNextPage,
      hasPreviousPage: false,
      startCursor: edges[0]?.cursor ?? null,
      endCursor: edges.at(-1)?.cursor ?? null,
    },
  }
}

/** The page the server cuts from a whole shelf. A cursor is a position, which can outlive its media. */
export function recentlyAddedPage<TEdge extends { cursor: string }>(
  all: TEdge[],
  { first = 18, after }: { first?: number; after?: string } = {},
) {
  const rest = after ? all.filter(({ cursor }) => cursor > after) : all
  const page = recentlyAddedShelf(rest.slice(0, first), { hasNextPage: rest.length > first })
  return { ...page, pageInfo: { ...page.pageInfo, hasPreviousPage: after !== undefined } }
}

/** What the server publishes when the media of one movie or series changes, or leaves the shelf. */
export function recentlyAddedChange(
  libraryId: string,
  placement: ReturnType<typeof recentlyAddedEdge | typeof removedFromList>,
) {
  return {
    data: {
      change: {
        __typename: 'RecentlyAddedMediaChange' as const,
        libraryId,
        placement,
      },
    },
  }
}
