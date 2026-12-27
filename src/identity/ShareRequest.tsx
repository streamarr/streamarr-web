import type { ReactNode } from 'react'
import { initials } from '../ui/ProfileTile'
import styles from './ShareRequest.module.css'
import { expiryLabel } from './shareText'

/**
 * A pending share request as a card: whose Profile it brings, or which Household it goes to, the
 * facts that are true of it and the time left. `children` are what the person may do about it.
 */
export function ShareRequest({
  name,
  facts,
  expiresAt,
  children,
}: Readonly<{
  name: string
  facts: readonly string[]
  expiresAt: string | null
  children: ReactNode
}>) {
  return (
    <li className={styles.request}>
      <span className={styles.subject}>
        <span className={styles.mark} aria-hidden>
          {initials(name)}
        </span>
        <span className={styles.words}>
          <span className={styles.name}>{name}</span>
          <span className={styles.facts}>
            {facts.map((fact) => (
              <span key={fact}>{fact}</span>
            ))}
          </span>
        </span>
      </span>
      {/* The card is the same blue in both themes, so its red button keeps the light theme's reds. */}
      <span className={styles.decision} data-color-scheme="light">
        {expiresAt && <span className={styles.expiry}>{expiryLabel(expiresAt, new Date())}</span>}
        {children}
      </span>
    </li>
  )
}
