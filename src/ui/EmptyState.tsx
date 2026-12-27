import type { ReactNode } from 'react'
import styles from './EmptyState.module.css'
import { Icon, type IconName } from './Icon'

/**
 * A list with nothing in it: the glyph of what it would list over one sentence, in the middle of its
 * section, or of a panel of its own when the `page` holds nothing else. Never for a failed read.
 */
export function EmptyState({
  icon,
  page = false,
  children,
}: Readonly<{ icon: IconName; page?: boolean; children: ReactNode }>) {
  return (
    <div className={page ? `${styles.empty} ${styles.page}` : styles.empty}>
      <Icon name={icon} size={32} />
      <p>{children}</p>
    </div>
  )
}
