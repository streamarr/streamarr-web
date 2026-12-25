/** The Profile that a page of Profile settings is about, as its sentences name it. */
export interface SettingsProfile {
  id: string
  name: string
  /** Whether it is the reader's own Personal Profile. */
  own: boolean
}

/** "your Profile", or "Robin's Profile". */
export function theProfile({ name, own }: Pick<SettingsProfile, 'name' | 'own'>): string {
  return own ? 'your Profile' : `${name}'s Profile`
}

/** The same words at the start of a sentence. */
export function TheProfile(profile: Pick<SettingsProfile, 'name' | 'own'>): string {
  return profile.own ? 'Your Profile' : theProfile(profile)
}
