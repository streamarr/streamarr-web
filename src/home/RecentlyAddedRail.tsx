import { Link } from '@tanstack/react-router'
import { PosterCard } from '../media/PosterCard'
import { watchStateOf } from '../media/selectedProfileWatchState'
import { StickySectionContainer } from '../media/StickySectionContainer'
import { summarizeArrival, type ArrivedMedia } from './recentlyAdded'
import styles from './RecentlyAddedRail.module.css'

export function RecentlyAddedRail({
  library,
  media,
}: Readonly<{ library: { id: string; name: string | null }; media: readonly ArrivedMedia[] }>) {
  return (
    <StickySectionContainer
      title={`Recently added in ${library.name ?? 'Library'}`}
      action={
        <Link
          to="/library/$libraryId"
          params={{ libraryId: library.id }}
          search={{ by: 'ADDED', direction: 'DESC' }}
          className={styles.seeAll}
        >
          See all
        </Link>
      }
    >
      <div className={styles.grid}>
        {media.map((item) => (
          <ArrivalLink key={item.id} media={item} />
        ))}
      </div>
    </StickySectionContainer>
  )
}

function ArrivalLink({ media }: Readonly<{ media: ArrivedMedia }>) {
  const { target } = media
  const { title, meta, detail, poster, blurHash, badge } = summarizeArrival(media)
  const link = {
    'data-home-card': '',
    className: styles.cardLink,
    children: (
      <PosterCard
        title={title}
        meta={meta}
        detail={detail}
        image={poster}
        blurHash={blurHash}
        badge={badge}
      />
    ),
  }
  if (target.__typename === 'Movie')
    return <Link {...link} to="/movie/$movieId" params={{ movieId: target.id }} />
  if (target.__typename === 'Series')
    return <Link {...link} to="/series/$seriesId" params={{ seriesId: target.id }} />
  if (target.__typename === 'Season')
    return <Link {...link} to="/season/$seasonId" params={{ seasonId: target.id }} />
  // An episode has no page of its own: it plays, or its season opens when no file is available.
  const fileId = target.files.find((file) => file !== null)?.id
  if (!fileId)
    return <Link {...link} to="/season/$seasonId" params={{ seasonId: target.season.id }} />
  return (
    <Link
      {...link}
      to="/play/$mediaFileId"
      params={{ mediaFileId: fileId }}
      search={{
        episode: target.id,
        position: watchStateOf(target)?.watchProgress?.positionSeconds || undefined,
      }}
    />
  )
}
