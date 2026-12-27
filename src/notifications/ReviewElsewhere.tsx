import type { MeQuery } from '../graphql/generated/graphql'
import { SwitchHomeButton } from '../identity/SwitchHomeButton'
import { useSwitchHome } from '../identity/useSwitchHome'
import styles from './Notifications.module.css'

/**
 * Review for an admin who watches in another Household: it switches to theirs, then opens `page`.
 * `onOpen` runs once the switch is made, so a refused one leaves the Notification unread.
 */
export function ReviewElsewhere({
  me,
  page,
  lineId,
  onOpen,
}: Readonly<{ me: MeQuery['me']; page: string; lineId: string; onOpen: () => void }>) {
  const { open, switching, refusal } = useSwitchHome(me)
  return (
    <>
      <SwitchHomeButton
        variant="default"
        className={`${styles.action} ${styles.reviewElsewhere}`}
        aria-describedby={lineId}
        switching={switching}
        onClick={() =>
          void open(page).then((switched) => {
            if (switched) onOpen()
          })
        }
      >
        Review in {me.household.name}
      </SwitchHomeButton>
      {refusal && (
        <p className={styles.reviewRefusal} role="alert">
          {refusal}
        </p>
      )}
    </>
  )
}
