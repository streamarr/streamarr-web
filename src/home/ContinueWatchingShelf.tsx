import { Link } from '@tanstack/react-router'
import type { ContinueWatchingItemFieldsFragment as ContinueWatchingItem } from '../graphql/generated/graphql'
import { ContentShelf } from '../media/ContentShelf'
import { formatTimeLeft } from '../media/formatting'
import { pickImageVariant, type PickedImage } from '../media/images'
import { StillCard } from '../media/StillCard'
import type { WatchedBadgeProps } from '../media/WatchedBadge'
import type { MediaTitleSearch } from '../streaming/usePlayerTitle'
import styles from './ContinueWatchingShelf.module.css'
import { watchStateOf } from '../media/selectedProfileWatchState'

export function ContinueWatchingShelf({ items }: Readonly<{ items: ContinueWatchingItem[] }>) {
  if (items.length === 0) {
    return null
  }

  return (
    <ContentShelf title="Continue watching">
      {items.map((item) => {
        const summary = summarize(item)
        const card = (
          <StillCard
            title={summary.title}
            subtitle={summary.subtitle}
            image={summary.image}
            blurHash={summary.blurHash}
            badge={summary.badge}
          />
        )
        return summary.ctaFileId ? (
          <Link
            key={item.id}
            data-home-card=""
            to="/play/$mediaFileId"
            params={{ mediaFileId: summary.ctaFileId }}
            search={{
              ...summary.ctaMediaTitle,
              position: summary.ctaPositionSeconds ?? undefined,
            }}
            className={styles.card}
          >
            {card}
          </Link>
        ) : (
          <div key={item.id} className={styles.card}>
            {card}
          </div>
        )
      })}
    </ContentShelf>
  )
}

function summarize(item: ContinueWatchingItem): {
  title: string
  subtitle: string
  image: PickedImage | null
  blurHash: string | null
  badge: WatchedBadgeProps | undefined
  ctaFileId: string | null
  ctaMediaTitle: MediaTitleSearch
  ctaPositionSeconds: number | null
} {
  const progress = watchStateOf(item)?.watchProgress
  // Another page can leave a progress in the cache that has only its share or only its times.
  const timeLeft = progress?.durationSeconds ? formatTimeLeft(progress) : ''
  // The bar along the still pairs with the time left in its line (principle 6.3).
  const badge: WatchedBadgeProps | undefined =
    progress?.percentComplete != null
      ? { status: 'in-progress', percentComplete: progress.percentComplete }
      : undefined
  const ctaPositionSeconds = progress?.positionSeconds || null

  if (item.__typename === 'Movie') {
    const backdrop = item.images[0] ?? null
    return {
      title: item.title ?? 'Untitled',
      subtitle: timeLeft,
      image: pickImageVariant(backdrop, 'MEDIUM'),
      blurHash: backdrop?.blurHash ?? null,
      badge,
      ctaFileId: item.files.find((file) => file !== null)?.id ?? null,
      ctaMediaTitle: { movie: item.id },
      ctaPositionSeconds,
    }
  }

  const still = item.images[0] ?? null
  return {
    title: item.season.series.title ?? 'Untitled',
    subtitle: `S${item.season.seasonNumber} E${item.episodeNumber} · ${item.title ?? ''} · ${timeLeft}`,
    image: pickImageVariant(still, 'MEDIUM'),
    blurHash: still?.blurHash ?? null,
    badge,
    ctaFileId: item.files.find((file) => file !== null)?.id ?? null,
    ctaMediaTitle: { episode: item.id },
    ctaPositionSeconds,
  }
}
