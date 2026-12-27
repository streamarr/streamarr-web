import type { ComponentPropsWithRef } from 'react'
import styles from './DestructiveButton.module.css'

/**
 * Contained destructive action using the shared semantic error colors. The caller must obtain
 * explicit confirmation before performing the operation; the ref supports returning focus after it.
 * `inverted` swaps the fill and the words, for a button on the brand blue.
 */
export function DestructiveButton({
  className = '',
  type = 'button',
  inverted = false,
  ...props
}: Readonly<ComponentPropsWithRef<'button'> & { inverted?: boolean }>) {
  return (
    <button
      {...props}
      type={type}
      className={`${styles.button} ${inverted ? styles.inverted : ''} ${className}`}
    />
  )
}
