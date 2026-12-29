import type {
  ManagerInvitationChangedSubscription,
  ProfileManagerChangedSubscription,
  ProfileManagersQuery,
} from '../graphql/generated/graphql'
import { createOrderedListUpdater } from '../media/edges'

export type Manager = ProfileManagersQuery['profileManagers']['edges'][number]['node']
export type WaitingInvitation =
  ProfileManagersQuery['pendingManagerInvitationsForProfile']['edges'][number]['node']

type ManagerPlacement = NonNullable<
  NonNullable<ProfileManagerChangedSubscription['profileManagerChanged']>['placement']
>
type InvitationPlacement = NonNullable<
  NonNullable<ManagerInvitationChangedSubscription['managerInvitationChanged']>['placement']
>

/** What a change does to one of the two lists: an item at its place there, or its removal. */
export type PlacedPerson =
  | { list: 'managers'; placement: ManagerPlacement }
  | { list: 'invitations'; placement: InvitationPlacement }

/** The key a change applies by: a later place of the same manager or invitation replaces it. */
export function placedPersonKey({ list, placement }: PlacedPerson): string {
  switch (placement.__typename) {
    case 'RemovedFromList':
      return `${list} ${placement.nodeId}`
    case 'ProfileManagerEdge':
      return `${list} ${placement.node.accountId}`
    case 'ManagerInvitationEdge':
      return `${list} ${placement.node.id}`
  }
}

/** Applies the changes of a Profile's managers and of its invitations to the answer with both lists. */
export function createManagerListsUpdater() {
  // A manager has no id apart from its Account's.
  const updateManagers = createOrderedListUpdater(({ accountId }: Manager) => accountId)
  const updateInvitations = createOrderedListUpdater(({ id }: WaitingInvitation) => id)

  return (data: ProfileManagersQuery, change: PlacedPerson): ProfileManagersQuery => {
    if (change.list === 'managers') {
      const managers = data.profileManagers
      const edges = updateManagers(managers, change.placement)
      return { ...data, profileManagers: { ...managers, edges } }
    }
    const invitations = data.pendingManagerInvitationsForProfile
    const edges = updateInvitations(invitations, change.placement)
    return { ...data, pendingManagerInvitationsForProfile: { ...invitations, edges } }
  }
}
