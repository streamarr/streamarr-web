import { Center, Loader, Text } from '@mantine/core'
import { requestFailureMessage } from '../graphql/requestErrors'
import { definedEdges } from '../media/edges'
import { billboardFromContinueWatching, billboardFromRecentlyAdded } from './billboardContent'
import { BillboardHero } from './BillboardHero'
import { ContinueWatchingShelf } from './ContinueWatchingShelf'
import styles from './Home.module.css'
import { addedLater, arrivedMedia } from './recentlyAdded'
import { RecentlyAddedRail } from './RecentlyAddedRail'
import { useMe } from '../identity/useMe'
import { canManageServer } from '../admin/access'
import { EmptyLibraries } from '../admin/libraries/EmptyLibraries'
import { FailurePanel, FailureRow } from '../ui/Failure'
import { HomePosition, LIBRARY_LIST_ORDER } from './HomePosition'
import { useHomeRecovery, type SectionFailure } from './homeRecovery'

interface Failure extends SectionFailure {
  title: string
  fallback: string
}

function Row({
  failure,
  retry,
}: Readonly<{ failure: Failure; retry: (keys: string[]) => Promise<unknown> }>) {
  return (
    <fieldset className={styles.failureGroup} aria-label={failure.title}>
      <FailureRow retryPending={failure.pending} onRetry={() => retry([failure.key])}>
        {failure.message || failure.fallback}
      </FailureRow>
    </fieldset>
  )
}

export function Home() {
  const content = useHomeContent()
  return <HomePosition>{content}</HomePosition>
}

function useHomeContent() {
  const { data, retry, failure } = useHomeRecovery()
  const items = definedEdges(data?.continueWatching?.edges).map((edge) => edge.node)
  const resume =
    data?.continueWatching === null
      ? {
          ...failure('continueWatching'),
          title: 'Continue watching',
          fallback: "Couldn't load Continue watching.",
        }
      : undefined
  const list =
    data?.libraries === null
      ? {
          ...failure('libraries'),
          title: 'Libraries',
          fallback: "Couldn't load your libraries.",
        }
      : undefined
  const sections = (data?.libraries ?? [])
    .filter((lib) => lib.type === 'MOVIE' || lib.type === 'SERIES')
    .map((library) => {
      const name = library.name ?? 'Library'
      return {
        library,
        media: arrivedMedia(library.recentlyAdded),
        failed:
          library.recentlyAdded === null
            ? {
                ...failure(library.id),
                title: `Recently added in ${name}`,
                fallback: `Couldn't load recently added titles in ${name}.`,
              }
            : undefined,
      }
    })
  const recent = sections.flatMap((section) => section.media.slice(0, 1))
  const failures = [resume, list, ...sections.map((section) => section.failed)].filter(
    (f) => f !== undefined,
  )

  if (!items.length && !recent.length) {
    const missing =
      data?.continueWatching === undefined ||
      data.libraries === undefined ||
      sections.some((s) => s.library.recentlyAdded === undefined)
    if (missing) {
      return (
        <Center h={200}>
          <Loader role="status" aria-label="Loading Home" />
        </Center>
      )
    }
    if (!failures.length) return <EmptyHome hasLibraries={!!data.libraries?.length} />
    return (
      <fieldset
        className={styles.failureGroup}
        aria-label={failures.map((f) => f.title).join(', ')}
      >
        <FailurePanel
          retryPending={failures.some((f) => f.pending)}
          onRetry={() => retry(failures.map((f) => f.key))}
        >
          {failures.find((f) => f.message)?.message || "Couldn't load Home."}
        </FailurePanel>
      </fieldset>
    )
  }

  const newest = recent.reduce((a, b) => (addedLater(b, a) ? b : a), recent[0])
  const billboard = items[0]
    ? billboardFromContinueWatching(items[0])
    : newest && billboardFromRecentlyAdded(newest)
  return (
    <div className={styles.home}>
      {billboard && <BillboardHero content={billboard} />}
      {(resume || items.length > 0) && (
        <div data-home-order={0}>
          {resume ? (
            <Row failure={resume} retry={retry} />
          ) : (
            <ContinueWatchingShelf items={items} />
          )}
        </div>
      )}
      {list && (
        <div data-home-order={LIBRARY_LIST_ORDER}>
          <Row failure={list} retry={retry} />
        </div>
      )}
      {sections.some((section) => section.media.length > 0 || section.failed) && (
        <div className={styles.recentlyAdded}>
          {sections.map(
            ({ library, media, failed }, index) =>
              (media.length > 0 || failed) && (
                <div
                  key={library.id}
                  data-home-library={library.id}
                  data-home-order={LIBRARY_LIST_ORDER + index + 1}
                >
                  {failed ? (
                    <Row failure={failed} retry={retry} />
                  ) : (
                    <RecentlyAddedRail library={library} media={media} />
                  )}
                </div>
              ),
          )}
        </div>
      )}
    </div>
  )
}

// Which guidance fits an empty server depends on who is asking, so it waits for the account.
function EmptyHome({ hasLibraries }: Readonly<{ hasLibraries: boolean }>) {
  const { data, loading, error, refetch } = useMe()

  if (hasLibraries) {
    return (
      <Center h={200}>
        <Text c="dimmed">Nothing to watch yet.</Text>
      </Center>
    )
  }

  if (data) {
    return <EmptyLibraries canCreate={canManageServer(data.me)} />
  }

  if (loading) {
    return (
      <Center h={200}>
        <Loader role="status" aria-label="Loading your account" />
      </Center>
    )
  }

  return (
    <FailureRow onRetry={refetch}>
      {requestFailureMessage(error, "Couldn't load your account.")}
    </FailureRow>
  )
}
