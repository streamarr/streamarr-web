import type { ReactNode } from 'react'
import { initials } from '../ui/ProfileTile'
import styles from './ShareCard.module.css'
import { expiryLabel } from './shareText'

/**
 * One share as a card: the Profile it brings, the Household it goes to or the TV it links, the facts
 * that are true of it, and what the person may do about it. Grey, and blue while it is `pending`.
 */
export function ShareCard({
  name,
  mark,
  markColor,
  facts = [],
  pending = false,
  expiresAt = null,
  children,
}: Readonly<{
  name: string
  /** The glyph beside the name; the name's initials without one. */
  mark?: ReactNode
  /** The Profile's own colour, behind its initials on a grey card. */
  markColor?: string
  facts?: readonly string[]
  /** Whether the share still waits for someone's answer. */
  pending?: boolean
  /** When a pending share runs out. */
  expiresAt?: string | null
  /** The actions, or nothing when the person has none. */
  children?: ReactNode
}>) {
  return (
    <li className={pending ? `${styles.card} ${styles.pending}` : styles.card}>
      <span className={styles.subject}>
        <span
          className={markColor ? `${styles.mark} ${styles.coloured}` : styles.mark}
          style={{ background: markColor }}
          aria-hidden
        >
          {mark ?? initials(name)}
        </span>
        <span className={styles.words}>
          <span className={styles.name}>{name}</span>
          {facts.length > 0 && (
            <span className={styles.facts}>
              {facts.map((fact) => (
                <span key={fact}>{fact}</span>
              ))}
            </span>
          )}
        </span>
      </span>
      {(expiresAt || children) && (
        // The blue is the same in both themes, so its red button keeps the light theme's reds.
        <span className={styles.decision} data-color-scheme={pending ? 'light' : undefined}>
          {expiresAt && <span className={styles.expiry}>{expiryLabel(expiresAt, new Date())}</span>}
          {children}
        </span>
      )}
    </li>
  )
}
