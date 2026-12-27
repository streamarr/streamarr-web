import { waitFor } from '@testing-library/react'
import { expect } from 'vitest'
import type {
  NotificationEdgeFieldsFragment,
  NotificationsChangedSubscription,
  NotificationsQuery,
} from '../graphql/generated/graphql'
import type { serveGraphqlSocket } from './graphqlSocket'

export type NotificationFixture = NonNullable<NotificationEdgeFieldsFragment['node']>
type ShareRequestNode = Extract<
  NotificationFixture,
  { __typename: 'ProfileShareRequestedNotification' }
>
type InvitationNode = Extract<
  NotificationFixture,
  { __typename: 'ProfileManagerInvitationReceivedNotification' }
>
type NewsNode = Extract<NotificationFixture, { __typename: 'ProfileShareAnsweredNotification' }>

const HOUR = 60 * 60 * 1000

/** A moment `hours` before now, as the server writes one. */
export function hoursAgo(hours: number): string {
  return new Date(Date.now() - hours * HOUR).toISOString()
}

/** A share request for Alex to the reader's Household that waits for a decision, unread. */
export function shareRequestNotification(
  overrides: Partial<ShareRequestNode> = {},
): ShareRequestNode {
  return {
    __typename: 'ProfileShareRequestedNotification',
    id: 'share-request-for-alex',
    message: 'Review the request to share the Profile “Alex” with your Household.',
    latestEventAt: hoursAgo(1),
    unread: true,
    expiresAt: new Date(Date.now() + 7 * 24 * HOUR).toISOString(),
    resolution: null,
    ...overrides,
  }
}

/** An invitation to manage Robin's Profile that waits for the reader's answer, unread. */
export function invitationNotification(overrides: Partial<InvitationNode> = {}): InvitationNode {
  return {
    __typename: 'ProfileManagerInvitationReceivedNotification',
    id: 'to-manage-robin',
    message: 'You are invited to manage the Profile “Robin”.',
    latestEventAt: hoursAgo(1),
    unread: true,
    expiresAt: new Date(Date.now() + 7 * 24 * HOUR).toISOString(),
    resolution: null,
    invitationId: 'invitation-to-alex',
    ...overrides,
  }
}

/** News that Cabin accepted the share request for Leo, read. */
export function answerNotification(overrides: Partial<NewsNode> = {}): NewsNode {
  return {
    __typename: 'ProfileShareAnsweredNotification',
    id: 'answer-for-leo',
    message: 'The Profile “Leo” is now shared with “Cabin”.',
    latestEventAt: hoursAgo(2),
    unread: false,
    ...overrides,
  }
}

type Edge = NotificationEdgeFieldsFragment & { __typename: 'NotificationEdge' }

/**
 * The edge of `node` at position `at` of the list: its cursor and order key follow the position,
 * so that a list built from edges at rising positions is newest first.
 */
export function notificationEdge(node: NotificationFixture | null, at: number): Edge {
  const position = String(at).padStart(3, '0')
  return {
    __typename: 'NotificationEdge',
    cursor: `cursor-${position}`,
    orderKey: `key-${position}`,
    node,
  }
}

/** A page of the list: `nodes` from position `from`, newest first. */
export function notificationsPage(
  nodes: (NotificationFixture | null)[],
  { from = 1, hasNextPage = false }: { from?: number; hasNextPage?: boolean } = {},
): NotificationsQuery {
  const edges = nodes.map((node, index) => notificationEdge(node, from + index))
  return {
    notifications: {
      __typename: 'NotificationConnection',
      edges,
      pageInfo: {
        __typename: 'PageInfo',
        hasNextPage,
        endCursor: edges.at(-1)?.cursor ?? null,
      },
    },
  } as NotificationsQuery
}

type Change = NonNullable<NotificationsChangedSubscription['notificationsChanged']>

/** A change that touched the Notification at each placement, with the unread count after it. */
export function notificationsChanged(
  notifications: Change['notifications'],
  unreadNotificationCount: number | null = null,
) {
  return {
    data: {
      notificationsChanged: {
        __typename: 'NotificationsChange',
        notifications,
        unreadNotificationCount,
      },
    },
  }
}

/**
 * Waits until the session follows changes to the Account's Notifications, as the Profile menu's
 * count does on every page of an account session, so that a change published next reaches it.
 */
export async function followingNotificationChanges(socket: ReturnType<typeof serveGraphqlSocket>) {
  await waitFor(() => expect(socket.isLive('NotificationsChanged')).toBe(true))
}
