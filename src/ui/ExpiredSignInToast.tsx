import { Button } from '@mantine/core'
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
  return (
    <div className={shown ? styles.toast : undefined} data-testid="expired-sign-in">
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
