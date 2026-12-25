import { useEffect, useRef, type ReactNode, type RefObject } from 'react'
import type { MeQuery } from '../graphql/generated/graphql'
import { Icon } from './Icon'
import { MenuChoice } from './MenuChoice'
import styles from './MenuHousehold.module.css'

type Me = Pick<MeQuery['me'], 'contextHousehold' | 'usableHouseholds' | 'deviceBound'>
type UsableHousehold = Me['usableHouseholds']['edges'][number]['node']

/**
 * What belongs to the Household that the person is watching in: its name, `profiles` and
 * `settings`. While they choose another Household, the list of them takes the place of both.
 */
export function MenuHousehold({
  me,
  profiles,
  settings,
  choosing,
  onChoosing,
  switchButton,
  busy,
  refusal,
  onHouseholdChosen,
}: Readonly<{
  me: Me
  profiles: ReactNode
  settings: ReactNode
  choosing: boolean
  onChoosing: (choosing: boolean) => void
  /** The button that opens the list, which takes the focus back when the list closes. */
  switchButton: RefObject<HTMLButtonElement | null>
  busy: boolean
  /** Why the last switch, of a Profile or of the Household, was refused. */
  refusal: string | null
  onHouseholdChosen: (householdId: string) => void
}>) {
  const here = me.contextHousehold
  const households = me.usableHouseholds.edges.map((edge) => edge.node)
  // The server refuses every switch in the session of a linked device.
  const hasOthers = !me.deviceBound && households.some(({ household }) => household.id !== here.id)
  const listed = choosing && hasOthers

  return (
    <fieldset
      className={styles.panel}
      aria-label={listed ? 'Switch Household' : `Household: ${here.name}`}
    >
      <div className={styles.bar}>
        <span className={styles.title}>{listed ? 'Switch Household' : here.name}</span>
        {hasOthers && (
          <button
            ref={switchButton}
            type="button"
            className={styles.switch}
            aria-label={listed ? undefined : 'Switch Household'}
            onClick={() => onChoosing(!choosing)}
          >
            {listed ? 'Cancel' : 'Switch'}
            {!listed && <Icon name="chevron-down" size={16} />}
          </button>
        )}
      </div>
      {listed ? (
        <Households
          households={households}
          hereId={here.id}
          busy={busy}
          onChoose={onHouseholdChosen}
        />
      ) : (
        profiles
      )}
      {refusal && (
        <p className={styles.refusal} role="alert">
          {refusal}
        </p>
      )}
      {!listed && settings}
    </fieldset>
  )
}

/** The Households that the person may watch in. The first that they can choose takes the focus. */
function Households({
  households,
  hereId,
  busy,
  onChoose,
}: Readonly<{
  households: UsableHousehold[]
  hereId: string
  busy: boolean
  onChoose: (householdId: string) => void
}>) {
  const first = useRef<HTMLButtonElement>(null)
  useEffect(() => first.current?.focus(), [])
  const firstOther = households.find(({ household }) => household.id !== hereId)

  return households.map((usable) => (
    <MenuChoice
      key={usable.household.id}
      ref={usable === firstOther ? first : undefined}
      name={usable.household.name}
      detail={usable.membership ? 'Your Household' : "You're a visitor"}
      current={usable.household.id === hereId}
      busy={busy}
      onChoose={() => onChoose(usable.household.id)}
    />
  ))
}
