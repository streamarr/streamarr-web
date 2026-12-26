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

/** The quiet line under a Profile's name that tells it apart, or nothing when its name is enough. */
export function ProfileLine({ profile }: Readonly<{ profile: SettingsProfile }>) {
  if (profile.own) return <span className={`${styles.line} ${styles.own}`}>Your Profile</span>
  if (!profile.watched) return null
  return (
    <span className={styles.line}>
      <span className={styles.watching}>
        <Icon name="play" size={14} />
        Watching now
      </span>
    </span>
  )
}
