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
  /** Whether the Account manages it, or null until the list of managed Profiles is read. */
  managed: boolean | null
  /**
   * The name of the Household that it belongs to, when that is another one than the reader's own.
   * Only its managers may know.
   */
  belongsTo: string | null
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
  const own = me.selectableProfiles.edges.map(({ node }) => node).find(({ personal }) => personal)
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
