import type { ReactNode } from 'react'
import styles from './HomeShell.module.css'

export function HomeShell({
  chrome,
  children,
}: Readonly<{
  chrome?: ReactNode
  children: ReactNode
}>) {
  return (
    <div className={styles.homeShell} data-testid="home-shell">
      {chrome}
      <main className={styles.homeContent}>{children}</main>
    </div>
  )
}
