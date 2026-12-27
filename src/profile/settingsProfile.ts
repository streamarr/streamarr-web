import type { MeQuery } from '../graphql/generated/graphql'
import type { ManagedProfiles } from './useManagedProfiles'

/** The Profile that the pages of Profile settings are about. */
export interface SettingsProfile {
  id: string
  name: string
  /** Whether it is the reader's own Personal Profile. */
  own: boolean
  /** Whether the session watches as it. */
  watched: boolean
  /** Whether the Account manages it, or null until an answer says so. */
  managed: boolean | null
  /**
   * The name of the Household that it belongs to, when that is another one than the reader's own.
   * Only its managers may know.
   */
  belongsTo: string | null
  /** The Household that it belongs to, while the client knows. */
  householdId: string | null
  /** Whether it is the Personal Profile of an Account, the reader's own or someone else's. */
  personal: boolean
  restricted: boolean
  /**
   * The name of the Household that the session watches in, when that one locks the Profile until it
   * has a PIN.
   */
  lockedIn: string | null
}

type Named = Pick<SettingsProfile, 'name' | 'own'>

/** "your", or "Robin's". */
export function whose({ name, own }: Named): string {
  return own ? 'your' : `${name}'s`
}

/** The same word at the start of a sentence. */
export function Whose(profile: Named): string {
  return profile.own ? 'Your' : whose(profile)
}

/** "your Profile", or "Robin's Profile". */
export function theProfile(profile: Named): string {
  return `${whose(profile)} Profile`
}

/** The same words at the start of a sentence. */
export function TheProfile(profile: Named): string {
  return `${Whose(profile)} Profile`
}

/**
 * The Profiles whose settings the person can open: those that the Account manages, and the one that
 * the session watches as. The reader's own comes first, and the others follow by name.
 */
export function settingsProfiles(
  me: MeQuery['me'],
  managed: ManagedProfiles['profiles'],
): SettingsProfile[] {
  // Where the answer doesn't say which one is the reader's own, every Profile goes by its name.
  const selectable = me.selectableProfiles.edges.map(({ node }) => node)
  const own = selectable.find(({ personal }) => personal)
  const watched = me.selectedProfile
  // Until the list is read, nothing but the session's own answer says who there is to choose from.
  const known = managed ?? (own && !watched ? [own] : [])
  const profiles = new Map([watched, ...known].flatMap((each) => (each ? [[each.id, each]] : [])))
  return [...profiles.values()]
    .map(({ id, name }) => {
      const administered = managed?.find((each) => each.id === id)
      const household = administered?.household
      return {
        id,
        name,
        own: id === own?.id,
        watched: id === watched?.id,
        managed: managed && administered !== undefined,
        belongsTo: household && household.id !== me.household.id ? household.name : null,
        householdId: household?.id ?? null,
        personal: id === own?.id || (administered?.personalProfile ?? false),
        restricted: administered?.restricted ?? false,
        lockedIn: selectable.some((each) => each.id === id && each.locked)
          ? me.contextHousehold.name
          : null,
      }
    })
    .sort(ownFirstThenByName)
}

// Of two Profiles with one name, the one in the reader's own Household comes first.
function ownFirstThenByName(a: SettingsProfile, b: SettingsProfile): number {
  return (
    Number(b.own) - Number(a.own) ||
    a.name.localeCompare(b.name) ||
    (a.belongsTo ?? '').localeCompare(b.belongsTo ?? '')
  )
}

/** Whether the Account may do anything about where a Profile is shared; null until that is known. */
export function hasSharing({ managed, own }: SettingsProfile): boolean | null {
  // The list only confirms that the Account manages its own Profile, unless that is supervised.
  return managed ?? (own ? true : null)
}

/** Whether the Account may ask another Household to take a Profile; null until that is known. */
export function mayShare({ managed, own, personal, restricted }: SettingsProfile): boolean | null {
  // Someone else's unrestricted Personal Profile is shared only by its own Account.
  return managed && (own || !personal || restricted)
}
