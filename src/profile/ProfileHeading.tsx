import type { ReactNode, Ref } from 'react'
import settingsStyles from '../styles/settings.module.css'
import { ProfileAvatar, ProfileFacts } from './ProfileIdentity'
import type { SettingsProfile } from './settingsProfile'
import styles from './ProfileIdentity.module.css'

/**
 * A page's heading, which says whose settings it holds: "Your languages", "Robin's languages". A page
 * that gives no words of its own is headed by the Profile's name.
 */
export function ProfileHeading({
  profile,
  headingRef,
  children,
}: Readonly<{
  profile: SettingsProfile
  /** Receives the heading, which can then take focus from script. */
  headingRef?: Ref<HTMLHeadingElement>
  children?: ReactNode
}>) {
  return (
    <div className={`${settingsStyles.pageHeading} ${styles.heading}`}>
      <ProfileAvatar profile={profile} large />
      <div className={styles.words}>
        <h1 ref={headingRef} tabIndex={headingRef ? -1 : undefined}>
          {children ?? profile.name}
        </h1>
        {/* A page's own words say "your" already. */}
        {(!profile.own || !children) && <ProfileFacts profile={profile} />}
      </div>
    </div>
  )
}
