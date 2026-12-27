import { Button } from '@mantine/core'
import { useLayoutEffect, useRef } from 'react'
import styles from './ExpiredSignInToast.module.css'
import { Icon } from './Icon'

/**
 * Says over any page that the sign-in expired. It has no close button, because nothing on the page
 * works until the person signs in. Keep it mounted while hidden: a screen reader hears only words
 * that arrive in a live region that is there already.
 */
export function ExpiredSignInToast({
  shown,
  onSignInAgain,
}: Readonly<{ shown: boolean; onSignInAgain: () => void }>) {
  const toast = useRef<HTMLDivElement>(null)
  // The stylesheet turns the height into the room that every page leaves at its end.
  useLayoutEffect(() => {
    if (!shown || !toast.current) return undefined
    const { style } = document.documentElement
    const observer = new ResizeObserver(([{ borderBoxSize }]) => {
      style.setProperty('--toast-height', `${borderBoxSize[0].blockSize}px`)
    })
    observer.observe(toast.current)
    return () => {
      observer.disconnect()
      style.removeProperty('--toast-height')
    }
  }, [shown])

  return (
    <div ref={toast} className={shown ? styles.toast : undefined} data-testid="expired-sign-in">
      {shown && <Icon name="lock" size={20} className={styles.lock} />}
      <p aria-live="polite" className={styles.sentence}>
        {shown && 'Your sign-in expired, so this page has stopped updating.'}
      </p>
      {shown && (
        <Button className={styles.action} onClick={onSignInAgain}>
          Sign in again
        </Button>
      )}
    </div>
  )
}
