import type { NotificationFieldsFragment } from '../graphql/generated/graphql'

type OfferRequest = Extract<
  NotificationFieldsFragment,
  { __typename: 'ProfileShareOfferedNotification' }
>

/** Whether `notification` is a Request of an offer, the one kind of Request this client opens. */
export function isOfferRequest(
  notification: NotificationFieldsFragment,
): notification is OfferRequest {
  return notification.__typename === 'ProfileShareOfferedNotification'
}

/**
 * Whether the Request of an offer still waits for a decision at `now`. An offer past its expiry
 * waits no more from then on, as the server reads it, before the server's change says so.
 */
export function waitsForDecision(request: OfferRequest, now: Date): boolean {
  return request.resolution === null && !hasExpired(request.expiresAt, now)
}

/** The moment a waiting Request of an offer expires, when it has one. */
export function expiryOfWaiting(notification: NotificationFieldsFragment): string | null {
  if (!isOfferRequest(notification) || notification.resolution !== null) return null
  return notification.expiresAt
}

function hasExpired(expiresAt: string | null, now: Date): boolean {
  return expiresAt !== null && Date.parse(expiresAt) <= now.getTime()
}
