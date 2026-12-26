import { useId, type Ref } from 'react'
import { Icon } from './Icon'
import { initials } from './ProfileTile'
import styles from './MenuChoice.module.css'

/** A Profile or a Household in the Profile menu: the current one, or one to switch to. */
export function MenuChoice({
  ref,
  name,
  label = name,
  detail,
  color,
  current,
  unavailable = false,
  busy,
  onChoose,
}: Readonly<{
  ref?: Ref<HTMLButtonElement>
  name: string
  /** The accessible name, where it says more than the name. */
  label?: string
  detail?: string | null
  /** The colour behind the initials; without one they stand on grey. */
  color?: string
  current: boolean
  unavailable?: boolean
  /** Whether a switch is underway. The button that started it keeps its focus. */
  busy: boolean
  onChoose: () => void
}>) {
  const detailId = useId()
  return (
    <button
      ref={ref}
      type="button"
      className={current ? `${styles.choice} ${styles.current}` : styles.choice}
      aria-label={label}
      aria-describedby={detail ? detailId : undefined}
      aria-current={current}
      aria-disabled={busy}
      disabled={current || unavailable}
      onClick={busy ? undefined : onChoose}
    >
      <span
        className={`${styles.initials} ${color ? styles.onColor : styles.onGrey}`}
        style={{ background: color }}
        aria-hidden
      >
        {initials(name)}
      </span>
      <span className={styles.words}>
        <span className={styles.name}>{name}</span>
        {detail && (
          <span id={detailId} className={styles.detail}>
            {detail}
          </span>
        )}
      </span>
      {current && <Icon name="check" size={16} className={styles.check} />}
    </button>
  )
}
