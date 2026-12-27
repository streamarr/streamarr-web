import { useId, type ReactNode, type Ref } from 'react'
import settingsStyles from '../styles/settings.module.css'
import styles from './ProfileDetails.module.css'

/** One setting of a Profile: what it is called, what it is now, and the actions that change it. */
export function ProfileSetting({
  label,
  actions,
  below,
  rowRef,
  children,
}: Readonly<{
  label: string
  actions?: ReactNode
  /** What takes the row's whole width, under its words and actions. */
  below?: ReactNode
  rowRef?: Ref<HTMLElement>
  children: ReactNode
}>) {
  const labelId = useId()
  return (
    <section
      ref={rowRef}
      className={`${settingsStyles.settingRow} ${styles.setting}`}
      aria-labelledby={labelId}
    >
      <div className={styles.words}>
        <h2 id={labelId} className={styles.label}>
          {label}
        </h2>
        {children}
      </div>
      {actions && <div className={styles.actions}>{actions}</div>}
      {below && <div className={styles.below}>{below}</div>}
    </section>
  )
}
