import { rem, Text, type TextProps } from '@mantine/core'
import type { ComponentPropsWithoutRef, CSSProperties, ReactNode } from 'react'
import { Lockup } from './Lockup'
import styles from './AuthShell.module.css'

export function AuthShell({
  width = 400,
  children,
}: Readonly<{ width?: number; children: ReactNode }>) {
  return (
    <div className={styles.authShell} style={{ '--column-width': rem(width) } as CSSProperties}>
      <div className={styles.authShellBloom} />
      <div className={styles.authShellColumn}>
        <Lockup className={styles.wordmark} />
        {children}
      </div>
    </div>
  )
}

// A plain h1 on purpose: Mantine's Title zeroes the margin the ceremonies' rhythm relies on.
export function AuthTitle({
  className,
  children,
  ...props
}: Readonly<ComponentPropsWithoutRef<'h1'>>) {
  return (
    <h1 {...props} className={joinClasses(styles.authTitle, className)}>
      {children}
    </h1>
  )
}

export function AuthLede({ className, ...props }: TextProps & { children?: ReactNode }) {
  return <Text {...props} className={joinClasses(styles.authLede, className)} />
}

function joinClasses(...names: (string | undefined)[]) {
  return names.filter(Boolean).join(' ')
}
