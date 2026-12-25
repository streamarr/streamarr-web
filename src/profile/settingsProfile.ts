import type { MeQuery } from '../graphql/generated/graphql'

/** The Profile that the pages of Profile settings are about. */
export interface SettingsProfile {
  id: string
  name: string
  /** Whether it is the reader's own Personal Profile. */
  own: boolean
  /** Whether the session watches as it. */
  watched: boolean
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

/** The Profile that the session watches as, or the reader's own while it watches as none. */
export function watchedProfile(me: MeQuery['me']): SettingsProfile | null {
  const own = me.selectableProfiles.edges.map(({ node }) => node).find(({ personal }) => personal)
  const watched = me.selectedProfile
  const profile = watched ?? own
  if (!profile) return null
  return {
    id: profile.id,
    name: profile.name,
    own: profile.id === own?.id,
    watched: profile.id === watched?.id,
  }
}
