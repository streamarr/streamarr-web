import type { ProfileShareRow } from '../identity/useShareList'
import { theProfile, TheProfile, type SettingsProfile } from './settingsProfile'
import type { Manager, WaitingInvitation } from './useProfileManagers'

/** One thing that keeps a Profile from being deleted, and who can end it. */
export interface Obstacle {
  id: string
  /** What is in the way, and who can end it when the reader can't. */
  says: string
  /** What the reader must do first; `inSharing` when the Sharing page is where they do it. */
  first?: { action: string; inSharing: boolean }
}

export function deletionObstacles({
  profile,
  ownHouseholdId,
  managers,
  invitations,
  shares,
}: {
  profile: SettingsProfile
  /** The Household that the Account is a member of. */
  ownHouseholdId: string
  managers: readonly Manager[]
  invitations: readonly WaitingInvitation[]
  shares: readonly ProfileShareRow[]
}): Obstacle[] {
  const reader = managers.find((manager) => manager.reader)?.accountId
  const others = managers.filter((manager) => !manager.reader)
  return [
    ...shares.map((share) =>
      share.status === 'ACTIVE'
        ? activeShare(share, profile, ownHouseholdId)
        : waitingRequest(share, profile),
    ),
    ...others.map(({ accountId, displayName }) => ({
      id: accountId,
      says: `${displayName} also manages ${theProfile(profile)}. ${displayName} must stop managing it first.`,
    })),
    ...invitations.map((invitation) => waitingInvitation(invitation, reader)),
  ]
}

const nameOf = ({ household }: ProfileShareRow) => household?.name ?? 'another Household'

function activeShare(
  share: ProfileShareRow,
  profile: SettingsProfile,
  ownHouseholdId: string,
): Obstacle {
  const household = nameOf(share)
  const says = `${TheProfile(profile)} is shared with ${household}.`
  // A manager ends only a share into the Household that they are a member of.
  if (share.householdId === ownHouseholdId)
    return { id: share.id, says, first: { action: 'Stop sharing it', inSharing: true } }
  return { id: share.id, says: `${says} An admin of ${household} can stop sharing it.` }
}

function waitingRequest(share: ProfileShareRow, profile: SettingsProfile): Obstacle {
  const waits = `request to share ${theProfile(profile)} with ${nameOf(share)} waits for an answer.`
  if (share.requestedByReader)
    return {
      id: share.id,
      says: `Your ${waits}`,
      first: { action: 'Cancel the request', inSharing: true },
    }
  // The server doesn't tell the Profile's managers who made it.
  return { id: share.id, says: `Someone else's ${waits} The person who made it can cancel it.` }
}

function waitingInvitation(invitation: WaitingInvitation, reader: string | undefined): Obstacle {
  const { id, inviterAccountId, inviterDisplayName: inviter, recipientEmail } = invitation
  const waits = `invitation to ${recipientEmail} waits for an answer.`
  if (inviterAccountId === reader)
    return {
      id,
      says: `Your ${waits}`,
      // Its card is in the row above.
      first: { action: 'Cancel the invitation', inSharing: false },
    }
  return { id, says: `${inviter}'s ${waits} ${inviter} can cancel it.` }
}
