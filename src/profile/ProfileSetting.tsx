import { useId, type ReactNode } from 'react'
import settingsStyles from '../styles/settings.module.css'
import styles from './ProfileDetails.module.css'

/** One setting of a Profile: what it is called, and what it is now. */
export function ProfileSetting({
  label,
  children,
}: Readonly<{
  label: string
  children: ReactNode
}>) {
  const labelId = useId()
  return (
    <section className={`${settingsStyles.settingRow} ${styles.setting}`} aria-labelledby={labelId}>
      <div className={styles.words}>
        <h2 id={labelId} className={styles.label}>
          {label}
        </h2>
        {children}
      </div>
    </section>
  )
}
