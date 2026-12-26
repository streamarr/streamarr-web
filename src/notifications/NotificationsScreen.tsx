import { useApolloClient, useQuery } from '@apollo/client/react'
import { Alert, Button, Center, Loader, VisuallyHidden } from '@mantine/core'
import { Link } from '@tanstack/react-router'
import { useId, useRef, useState } from 'react'
import {
  NotificationsDocument,
  type MeQuery,
  type NotificationFieldsFragment,
} from '../graphql/generated/graphql'
import { useLiveList } from '../graphql/liveList'
import { requestFailureMessage } from '../graphql/requestErrors'
import { administersHousehold, canManageHousehold } from '../identity/householdAccess'
import { useMe } from '../identity/useMe'
import { useNow } from '../identity/useNow'
import { definedEdges } from '../media/edges'
import settingsStyles from '../styles/settings.module.css'
import { EmptyState } from '../ui/EmptyState'
import { FailurePanel, FailureRow } from '../ui/Failure'
import { useMenuCounts } from '../ui/MenuCountsProvider'
import { useFocusFallback } from '../ui/useFocusFallback'
import { useIntersectionObserver } from '../media/useIntersectionObserver'
import styles from './Notifications.module.css'
import { canReadNotifications } from './notificationAccess'
import {
  createLoadedPages,
  placedNotificationId,
  type PlacedNotification,
} from './notificationList'
import { fullTime, nextLabelChange, whenLabel } from './notificationTime'
import { ReviewElsewhere } from './ReviewElsewhere'
import { expiryOfWaiting, isOpenableRequest, waitsForDecision } from './requestState'
import { useMarkShownRead } from './useMarkShownRead'
import { useNotificationChanges } from './useNotificationChanges'
import { useOlderNotifications } from './useOlderNotifications'

type Me = MeQuery['me']

// Where the Requests of offers are decided.
const SHARE_REQUESTS = '/settings/household/pending-share-requests'

/** The Account's Notifications, newest first, each in the server's words. */
export function NotificationsScreen() {
  const heading = useRef<HTMLHeadingElement>(null)
  // A change can take away the row, or the Review, that has focus; focus then goes to the heading.
  const liveList = useFocusFallback(heading)
  return (
    <div className={`${settingsStyles.settings} ${settingsStyles.readingPage}`}>
      <div className={settingsStyles.pageHeading}>
        <h1 ref={heading} tabIndex={-1}>
          Notifications
        </h1>
      </div>
      {/* Holds every state of the list, so that focus in a row that leaves is never lost. */}
      <div ref={liveList}>
        <NotificationsForSession />
      </div>
    </div>
  )
}

/** The list, for a session that may read it. A session bound to a TV reads and follows nothing. */
function NotificationsForSession() {
  const me = useMe()

  if (me.error)
    return (
      <FailurePanel onRetry={() => me.refetch().catch(() => undefined)}>
        {requestFailureMessage(me.error, "Couldn't load notifications.")}
      </FailurePanel>
    )
  if (!me.data) return <ListLoading />
  if (!canReadNotifications(me.data.me))
    return (
      <Alert role="alert">
        Notifications are available using an account session. <Link to="/">Back to Home</Link>
      </Alert>
    )
  return <NotificationsList me={me.data.me} />
}

function ListLoading() {
  return (
    <Center h={200}>
      <Loader role="status" aria-label="Loading notifications" />
    </Center>
  )
}

function NotificationsList({ me }: Readonly<{ me: Me }>) {
  const { cache } = useApolloClient()
  const [loadedPages] = useState(createLoadedPages)
  const live = useLiveList({
    query: NotificationsDocument,
    variables: {},
    keyOf: placedNotificationId,
    apply: (data, placed: PlacedNotification) => ({
      ...data,
      notifications: loadedPages.withChange(data.notifications, placed),
    }),
  })
  // One change can touch many Notifications, such as marking them read; the list shows it once.
  useNotificationChanges((placed) => cache.batch({ update: () => placed.forEach(live.receive) }))
  // Notifications arrive and resolve elsewhere, so a visit shows only the server's answer.
  const query = useQuery(NotificationsDocument, {
    fetchPolicy: 'network-only',
    context: live.context,
  })
  // A failed read reports through the query's own error state.
  const readAgain = () => query.refetch().catch(() => undefined)
  const shown = query.error ? [] : definedEdges(query.data?.notifications.edges)
  const now = useNow((last) =>
    shown.flatMap(({ node }) => [expiryOfWaiting(node), nextLabelChange(node.latestEventAt, last)]),
  )
  const notifications = shown.map(({ node }) =>
    isOpenableRequest(node) && !waitsForDecision(node, now) ? { ...node, unread: false } : node,
  )
  const { markSent } = useMenuCounts()
  const markRead = useMarkShownRead(markSent)
  const pageInfo = query.data?.notifications.pageInfo
  const older = useOlderNotifications(pageInfo, live.context)

  if (query.loading && !query.data) return <ListLoading />
  if (query.error || !query.data) {
    return (
      <FailurePanel onRetry={readAgain}>
        {requestFailureMessage(query.error, "Couldn't load notifications.")}
      </FailurePanel>
    )
  }

  // Changes can take out every loaded row while older pages remain, so only the end of the list
  // can say there are none.
  if (shown.length === 0 && !pageInfo?.hasNextPage) {
    return (
      <EmptyState page icon="notifications">
        No notifications.
      </EmptyState>
    )
  }
  return (
    <>
      {notifications.some(({ unread }) => unread) && (
        <MarkAllRead onMark={() => markRead(notifications)} />
      )}
      {shown.length > 0 && (
        <NotificationRows
          me={me}
          notifications={notifications}
          now={now}
          onOpen={(notification) => {
            void markRead([notification])
          }}
        />
      )}
      {pageInfo?.hasNextPage &&
        (older.failure ? (
          <FailureRow className={styles.olderFailure} onRetry={older.load}>
            {requestFailureMessage(older.failure, "Couldn't load older notifications.")}
          </FailureRow>
        ) : (
          <EndOfTheList key={pageInfo.endCursor} onReached={older.load} />
        ))}
    </>
  )
}

function MarkAllRead({ onMark }: Readonly<{ onMark: () => Promise<string | null> }>) {
  const [refusal, setRefusal] = useState<string | null>(null)
  const refusalId = useId()
  const mark = () => {
    setRefusal(null)
    void onMark().then(setRefusal)
  }
  return (
    <div className={styles.listActions}>
      <Button variant="default" aria-describedby={refusal ? refusalId : undefined} onClick={mark}>
        Mark all as read
      </Button>
      {refusal && (
        <p id={refusalId} className={styles.refusal} role="alert">
          {refusal}
        </p>
      )}
    </div>
  )
}

/**
 * Where the loaded list ends, which asks for the next older page as it comes near the view. Each
 * end is a new element, so an end that is already in view when a page arrives asks again.
 */
function EndOfTheList({ onReached }: Readonly<{ onReached: () => void }>) {
  const end = useIntersectionObserver(
    (entries) => {
      if (entries.some((entry) => entry.isIntersecting)) onReached()
    },
    { rootMargin: '0px 0px 50% 0px' },
  )
  return <div ref={end} className={styles.end} data-testid="older-notifications" aria-hidden />
}

function NotificationRows({
  me,
  notifications,
  now,
  onOpen,
}: Readonly<{
  me: Me
  notifications: NotificationFieldsFragment[]
  now: Date
  onOpen: (notification: NotificationFieldsFragment) => void
}>) {
  return (
    <ul className={`${settingsStyles.formPanel} ${styles.rows}`} aria-label="Notifications">
      {notifications.map((notification) => (
        <NotificationRow
          key={notification.id}
          me={me}
          notification={notification}
          now={now}
          onOpen={() => onOpen(notification)}
        />
      ))}
    </ul>
  )
}

function NotificationRow({
  me,
  notification,
  now,
  onOpen,
}: Readonly<{
  me: Me
  notification: NotificationFieldsFragment
  now: Date
  onOpen: () => void
}>) {
  const lineId = useId()
  return (
    <li className={styles.row}>
      {/* A shape, so that unread is not told by colour alone. */}
      {notification.unread ? (
        <span className={styles.unreadMark} data-testid="unread-mark" aria-hidden />
      ) : (
        <span className={styles.markSpace} aria-hidden />
      )}
      <div className={styles.text} data-testid="notification-text">
        {notification.unread && <VisuallyHidden>Unread</VisuallyHidden>}
        {/* The server's line is plain text, so React writes it as text, never as markup. */}
        <p id={lineId} className={styles.line}>
          {notification.message}
        </p>
        <WhenItHappened at={notification.latestEventAt} now={now} />
      </div>
      <RequestAction
        me={me}
        notification={notification}
        now={now}
        lineId={lineId}
        onOpen={onOpen}
      />
    </li>
  )
}

/**
 * A Request's one action while it waits: Review, where it is decided. The decision is made there, so
 * the person sees what anyone who went there directly sees. Once it is over, its line says how it ended.
 */
function RequestAction({
  me,
  notification,
  now,
  lineId,
  onOpen,
}: Readonly<{
  me: Me
  notification: NotificationFieldsFragment
  now: Date
  lineId: string
  onOpen: () => void
}>) {
  if (!isOpenableRequest(notification) || !waitsForDecision(notification, now)) return null
  if (notification.__typename === 'ProfileManagerInvitationReceivedNotification')
    return (
      <Button
        renderRoot={(props) => (
          <Link
            {...props}
            to="/manager-invitation"
            search={{ invitation: notification.invitationId }}
          />
        )}
        onClick={onOpen}
        variant="default"
        className={styles.action}
        aria-describedby={lineId}
      >
        Review
      </Button>
    )
  if (administersHousehold(me) && !canManageHousehold(me))
    return <ReviewElsewhere me={me} page={SHARE_REQUESTS} lineId={lineId} onOpen={onOpen} />
  return (
    <Button
      component={Link}
      to={SHARE_REQUESTS}
      onClick={onOpen}
      variant="default"
      className={styles.action}
      aria-describedby={lineId}
    >
      Review
    </Button>
  )
}

/** How long ago for the eye, and the whole time for a screen reader. */
function WhenItHappened({ at, now }: Readonly<{ at: string; now: Date }>) {
  return (
    <time className={styles.time} dateTime={at}>
      <span aria-hidden>{whenLabel(at, now)}</span>
      <VisuallyHidden>{fullTime(at)}</VisuallyHidden>
    </time>
  )
}
