import { Icon } from '../ui/Icon'
import { initials, profileColor } from '../ui/ProfileTile'
import type { SettingsProfile } from './settingsProfile'
import styles from './ProfileIdentity.module.css'

export function ProfileAvatar({
  profile,
  large = false,
}: Readonly<{ profile: SettingsProfile; large?: boolean }>) {
  return (
    <span
      className={large ? `${styles.avatar} ${styles.large}` : styles.avatar}
      style={{ background: profileColor(profile.id) }}
      aria-hidden
    >
      {initials(profile.name)}
    </span>
  )
}

const WATCHING = 'Watching now'

/** What tells a Profile apart beside its name: nothing, when the name is enough. */
function factsOf({ own, watched, belongsTo }: SettingsProfile): string[] {
  if (own) return ['Your Profile']
  return [...(watched ? [WATCHING] : []), ...(belongsTo ? [`Belongs to ${belongsTo}`] : [])]
}

/** A Profile's name and what tells it apart, as a control that stands for it is named. */
export function profileLabel(profile: SettingsProfile): string {
  return [profile.name, ...factsOf(profile)].join(', ')
}

/** The quiet lines under a Profile's name that tell it apart. */
export function ProfileFacts({ profile }: Readonly<{ profile: SettingsProfile }>) {
  const facts = factsOf(profile)
  if (facts.length === 0) return null
  return (
    <span className={profile.own ? `${styles.facts} ${styles.own}` : styles.facts}>
      {facts.map((fact) => (
        <span key={fact}>
          {fact === WATCHING && <Icon name="play" size={14} />}
          {fact}
        </span>
      ))}
    </span>
  )
}
