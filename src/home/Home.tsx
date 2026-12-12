import { Center, Loader, Text } from '@mantine/core'
import { useState } from 'react'
import { requestFailureMessage } from '../graphql/requestErrors'
import { definedEdges } from '../media/edges'
import { billboardFromContinueWatching, billboardFromRecentlyAdded } from './billboardContent'
import { BillboardHero } from './BillboardHero'
import { ContinueWatchingShelf } from './ContinueWatchingShelf'
import styles from './Home.module.css'
import { RecentlyAddedRail } from './RecentlyAddedRail'
import { useMe } from '../identity/useMe'
import { canManageServer } from '../admin/access'
import { EmptyLibraries } from '../admin/libraries/EmptyLibraries'
import { FailurePanel, FailureRow } from '../ui/Failure'
import { HomePosition, LIBRARY_LIST_ORDER } from './HomePosition'
import { useHomeReads, type Failure } from './homeReads'

interface SectionFailure extends Failure {
  title: string
  cause: string
}

function describeFailure(
  failure: Failure | undefined,
  title: string,
  fallback: string,
): SectionFailure | undefined {
  if (!failure) return
  return { ...failure, title, cause: failure.message || fallback }
}

function Row({ failure }: Readonly<{ failure: SectionFailure }>) {
  return (
    <div role="group" aria-label={failure.title}>
      <FailureRow keepRetryFocus retryPending={failure.pending} onRetry={failure.retry}>
        {failure.cause}
      </FailureRow>
    </div>
  )
}

export function Home() {
  const content = useHomeContent()
  return <HomePosition>{content}</HomePosition>
}

function useHomeContent() {
  const { libraries, listFailure, watching, watchingFailure, rails } = useHomeReads()
  const [retrying, setRetrying] = useState<SectionFailure[]>()
  const [recoveringList, setRecoveringList] = useState<SectionFailure>()
  const items = definedEdges(watching?.continueWatching.edges).map((edge) => edge.node)
  const resume = describeFailure(
    watchingFailure,
    'Continue watching',
    "Couldn't load Continue watching.",
  )
  const list = describeFailure(listFailure, 'Libraries', "Couldn't load your libraries.")
  const listRow = list && {
    ...list,
    retry: async () => {
      setRecoveringList({ ...list, pending: true })
      await list.retry()
      setRecoveringList(undefined)
    },
  }
  const sections = rails.map(({ library, items, failure }) => {
    const name = library.name ?? 'Library'
    return {
      library,
      items,
      head: definedEdges(items?.edges)[0]?.node,
      failure: describeFailure(
        failure,
        `Recently added in ${name}`,
        `Couldn't load recently added titles in ${name}.`,
      ),
    }
  })
  const recent = sections.flatMap((section) => (section.head ? [section.head] : []))
  const failures = [resume, listRow, ...sections.map((section) => section.failure)].filter(
    (f) => f !== undefined,
  )

  if (!items.length && !recent.length) {
    const pending =
      (!watching && !resume) ||
      (!libraries && !list) ||
      sections.some((section) => !section.items && !section.failure)
    if (pending && !retrying) {
      return (
        <Center h={200}>
          <Loader role="status" aria-label="Loading Home" />
        </Center>
      )
    }
    const failed = retrying ?? failures
    if (!failed.length) return <EmptyHome hasLibraries={!!libraries?.libraries.length} />
    const retry = async () => {
      setRetrying(failed)
      await Promise.all(failed.map((f) => f.retry()))
      setRetrying(undefined)
    }
    return (
      <div role="group" aria-label={failed.map((f) => f.title).join(', ')}>
        <FailurePanel keepRetryFocus onRetry={retry}>
          {failed.find((f) => f.message)?.message || "Couldn't load Home."}
        </FailurePanel>
      </div>
    )
  }

  const visibleListRow = listRow ?? recoveringList
  const newest = recent.reduce((a, b) => (a.createdOn > b.createdOn ? a : b), recent[0])
  const billboard = items[0]
    ? billboardFromContinueWatching(items[0])
    : newest && billboardFromRecentlyAdded(newest)
  return (
    <div className={styles.home}>
      {billboard && <BillboardHero content={billboard} />}
      {(resume || items.length > 0) && (
        <div data-home-order={0}>
          {resume ? <Row failure={resume} /> : <ContinueWatchingShelf items={items} />}
        </div>
      )}
      {visibleListRow && !recent.length && (
        <div data-home-order={LIBRARY_LIST_ORDER}>
          <Row failure={visibleListRow} />
        </div>
      )}
      {sections.some((section) => section.head || section.failure) && (
        <div className={styles.recentlyAdded}>
          {sections.map(
            ({ library, items, head, failure }, index) =>
              (head || failure) && (
                <div key={library.id} data-home-order={LIBRARY_LIST_ORDER + index + 1}>
                  {failure ? (
                    <Row failure={failure} />
                  ) : (
                    items && <RecentlyAddedRail library={{ ...library, items }} />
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
