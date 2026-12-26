import { act, waitFor } from '@testing-library/react'
import { expect } from 'vitest'
import type {
  ManagerInvitationChangedSubscription,
  ProfileManagerChangedSubscription,
} from '../graphql/generated/graphql'
import type { serveGraphqlSocket } from './graphqlSocket'
import type { TestProfile } from './settingsProfiles'

type ManagerPlacement = NonNullable<
  ProfileManagerChangedSubscription['profileManagerChanged']
>['placement']
type InvitationPlacement = NonNullable<
  ManagerInvitationChangedSubscription['managerInvitationChanged']
>['placement']

/** A change that the server could not read: its place is null, with an error. */
const unread = (field: string) => [{ message: 'boom', path: [field, 'placement'] }]

/**
 * Sends the changes of one Profile's managers and invitations to a page that follows them, each on
 * its own subscription. A null place comes as one that the server could not read.
 */
export function managerChangesOf(
  socket: ReturnType<typeof serveGraphqlSocket>,
  { id: profileId }: TestProfile,
) {
  const publish = (operation: string, field: string, placement: object | null) =>
    act(() =>
      socket.publish(
        operation,
        {
          data: { [field]: { profileId, placement } },
          ...(placement === null && { errors: unread(field) }),
        },
        { profileId },
      ),
    )
  const isFollowed = () =>
    socket.isLive('ProfileManagerChanged', { profileId }) &&
    socket.isLive('ManagerInvitationChanged', { profileId })

  return {
    isFollowed,
    followed: () => waitFor(() => expect(isFollowed()).toBe(true)),
    manager: (placement: ManagerPlacement) =>
      publish('ProfileManagerChanged', 'profileManagerChanged', placement),
    invitation: (placement: InvitationPlacement) =>
      publish('ManagerInvitationChanged', 'managerInvitationChanged', placement),
  }
}
