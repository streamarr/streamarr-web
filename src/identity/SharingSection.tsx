import { Alert } from '@mantine/core'
import { useId, type ReactNode, type Ref } from 'react'
import settingsStyles from '../styles/settings.module.css'
import styles from './Sharing.module.css'

/**
 * One section of the page, in a panel of its own unless the page puts its sections `inPanel`: its
 * title names the region, and a refusal shows under the title.
 */
export function SharingSection({
  title,
  failure,
  heading,
  inPanel = false,
  children,
}: Readonly<{
  title: string
  failure: string | null
  /** Receives the title, which can then take focus from script but stays out of the Tab order. */
  heading?: Ref<HTMLHeadingElement>
  /** Whether the page already draws one panel around its sections, which a hairline then divides. */
  inPanel?: boolean
  children: ReactNode
}>) {
  const titleId = useId()
  const frame = inPanel ? settingsStyles.settingRow : settingsStyles.formPanel
  return (
    <section className={`${frame} ${styles.section}`} aria-labelledby={titleId}>
      <h2
        ref={heading}
        id={titleId}
        className={styles.sectionTitle}
        tabIndex={heading ? -1 : undefined}
      >
        {title}
      </h2>
      {failure && (
        <Alert color="red" role="alert">
          {failure}
        </Alert>
      )}
      {children}
    </section>
  )
}
