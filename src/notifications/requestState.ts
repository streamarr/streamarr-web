import type { NotificationFieldsFragment } from '../graphql/generated/graphql'

/** The kinds of Request that this client opens. */
type OpenableRequest = Extract<
  NotificationFieldsFragment,
  {
    __typename: 'ProfileShareRequestedNotification' | 'ProfileManagerInvitationReceivedNotification'
  }
>

/** Whether this client opens the Request `notification`: about a share request or an invitation. */
export function isOpenableRequest(
  notification: NotificationFieldsFragment,
): notification is OpenableRequest {
  return (
    notification.__typename === 'ProfileShareRequestedNotification' ||
    notification.__typename === 'ProfileManagerInvitationReceivedNotification'
  )
}

/**
 * Whether a Request still waits for a decision at `now`. One past its expiry waits no more from
 * then on, as the server reads it, before the server's change says so.
 */
export function waitsForDecision(request: OpenableRequest, now: Date): boolean {
  return request.resolution === null && !hasExpired(request.expiresAt, now)
}

/** The moment a waiting Request expires, when it has one. */
export function expiryOfWaiting(notification: NotificationFieldsFragment): string | null {
  if (!isOpenableRequest(notification) || notification.resolution !== null) return null
  return notification.expiresAt
}

function hasExpired(expiresAt: string | null, now: Date): boolean {
  return expiresAt !== null && Date.parse(expiresAt) <= now.getTime()
}
