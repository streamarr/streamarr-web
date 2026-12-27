import styles from './UnreadCount.module.css'

/**
 * The count in a circle after a Profile menu entry's label, as `countText` reads it. The entry's
 * accessible name carries the count in words, so the number is hidden from assistive technology.
 */
export function UnreadCount({ text }: Readonly<{ text: string }>) {
  return (
    <span className={text.length > 2 ? `${styles.count} ${styles.long}` : styles.count} aria-hidden>
      {text}
    </span>
  )
}
