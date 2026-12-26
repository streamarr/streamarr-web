import type { ProfileShareRow } from '../identity/useShareList'
import { theProfile, type SettingsProfile } from './settingsProfile'
import type { Manager, WaitingInvitation } from './managerLists'

/** A change of a Profile's managers that waits for the person's word; `id` names its row. */
export type ManagerChange =
  | { kind: 'cancel'; id: string; invitation: WaitingInvitation }
  | { kind: 'remove'; id: string; manager: Manager }
  | { kind: 'stop'; id: string }

/** What waits for an answer, which a manager who leaves takes along. */
export interface Waiting {
  invitations: readonly WaitingInvitation[]
  /** Null while the client doesn't know them. */
  requests: readonly ProfileShareRow[] | null
}

interface Question {
  title: string
  body: string[]
  confirmLabel: string
  dismissLabel?: string
}

const NAMES = new Intl.ListFormat('en')

export function questionOf(
  change: ManagerChange,
  profile: SettingsProfile,
  waiting: Waiting,
): Question {
  switch (change.kind) {
    case 'cancel':
      return {
        title: `Cancel your invitation to ${change.invitation.recipientEmail}?`,
        body: [
          `The invitation and its link stop working. To have this person manage ${theProfile(profile)} later, send a new invitation.`,
        ],
        confirmLabel: 'Cancel invitation',
        dismissLabel: 'Go back',
      }
    case 'remove': {
      const { displayName: name, accountId } = change.manager
      return {
        title: `Remove ${name} as a manager of ${theProfile(profile)}?`,
        body: [
          `${name} can no longer change the settings of ${theProfile(profile)} as a manager. To have ${name} manage it again, you must invite ${name}, and ${name} must accept.`,
          ...canceledInvitations(`${name}'s`, accountId, waiting),
          ...requestsPerhapsOf(name, profile, waiting),
        ],
        confirmLabel: 'Remove',
      }
    }
    case 'stop':
      return {
        title: `Stop managing ${theProfile(profile)}?`,
        body: [
          `You can no longer change the settings of ${theProfile(profile)} as a manager. To manage it again, a manager must invite you.`,
          ...canceledInvitations('Your', change.id, waiting),
          ...canceledRequests(profile, waiting),
        ],
        confirmLabel: 'Stop managing',
      }
  }
}

function canceledInvitations(whose: string, accountId: string, { invitations }: Waiting): string[] {
  const emails = invitations
    .filter(({ inviterAccountId }) => inviterAccountId === accountId)
    .map(({ recipientEmail }) => recipientEmail)
  if (emails.length === 0) return []
  if (emails.length === 1) return [`${whose} invitation to ${emails[0]} is canceled too.`]
  return [`${whose} invitations to ${NAMES.format(emails)} are canceled too.`]
}

function canceledRequests(profile: SettingsProfile, { requests }: Waiting): string[] {
  if (requests === null)
    return [
      `Any request of yours to share ${theProfile(profile)} that still waits is canceled too.`,
    ]
  const households = householdsOf(requests.filter(({ requestedByReader }) => requestedByReader))
  if (households.length === 0) return []
  const all = NAMES.format(households)
  if (households.length === 1)
    return [
      `Your request to share ${theProfile(profile)} with ${all} is canceled too. To ask again, you need a new share code from ${all}.`,
    ]
  return [
    `Your requests to share ${theProfile(profile)} with ${all} are canceled too. To ask again, you need a new share code from each of them.`,
  ]
}

// The server tells a Profile's managers only which requests they made themselves.
function requestsPerhapsOf(
  name: string,
  profile: SettingsProfile,
  { requests }: Waiting,
): string[] {
  if (requests === null)
    return [
      `Any request of ${name}'s to share ${theProfile(profile)} that still waits is canceled too.`,
    ]
  const households = householdsOf(requests.filter(({ requestedByReader }) => !requestedByReader))
  if (households.length === 0) return []
  const all = NAMES.format(households)
  if (households.length === 1)
    return [
      `A request to share ${theProfile(profile)} with ${all} waits. If ${name} made it, it is canceled too.`,
    ]
  return [
    `Requests to share ${theProfile(profile)} with ${all} wait. Those that ${name} made are canceled too.`,
  ]
}

function householdsOf(requests: readonly ProfileShareRow[]): string[] {
  return requests
    .filter(({ status }) => status === 'PENDING')
    .map(({ household }) => household?.name ?? 'another Household')
}

/** What the page says once the change is made; of its own end the Profile's page says it itself. */
export function doneNotice(change: ManagerChange, profile: SettingsProfile): string | null {
  if (change.kind === 'cancel')
    return `You canceled your invitation to ${change.invitation.recipientEmail}.`
  if (change.kind === 'remove')
    return `You removed ${change.manager.displayName} as a manager of ${theProfile(profile)}.`
  return null
}

/** What the page says when the row leaves by itself while the question is open. */
export function goneNotice(change: ManagerChange, profile: SettingsProfile): string {
  // A newer invitation to the same person can wait.
  if (change.kind === 'cancel')
    return `That invitation to ${change.invitation.recipientEmail} no longer waits for an answer.`
  if (change.kind === 'remove')
    return `${change.manager.displayName} no longer manages ${theProfile(profile)}.`
  return `You no longer manage ${profile.own ? 'your Profile' : profile.name}.`
}

/** What the question says when no answer comes, as the server may have made the change. */
export function unconfirmedNotice(change: ManagerChange): string {
  if (change.kind === 'cancel')
    return "Couldn't confirm that the invitation was canceled. Try again."
  if (change.kind === 'remove')
    return `Couldn't confirm that ${change.manager.displayName} was removed. Try again.`
  return "Couldn't confirm that you stopped managing the Profile. Try again."
}
