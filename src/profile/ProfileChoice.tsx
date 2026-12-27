import {
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from 'react'
import { Icon } from '../ui/Icon'
import { useFocusFallback } from '../ui/useFocusFallback'
import { ProfileAvatar, ProfileFacts, profileLabel } from './ProfileIdentity'
import type { SettingsProfile } from './settingsProfile'
import styles from './ProfileChoice.module.css'

/**
 * Names the Profile that the settings are about, and opens in place to choose another one: the box
 * grows, and the menu's sections move down. The chosen Profile stays on top and isn't repeated.
 */
export function ProfileChoice({
  profiles,
  chosen,
  onChoose,
}: Readonly<{
  /** The reader's own Profile first, then the others by name. */
  profiles: readonly SettingsProfile[]
  chosen: SettingsProfile
  onChoose: (profile: SettingsProfile) => void
}>) {
  const [opened, setOpened] = useState(false)
  const control = useRef<HTMLButtonElement>(null)
  const listId = useId()
  const others = profiles.filter(({ id }) => id !== chosen.id)

  // Focus is back on the control before the list goes, so it never falls to the page's body.
  function close() {
    control.current?.focus()
    setOpened(false)
  }

  if (others.length === 0) {
    return <OnlyProfile profile={chosen} listWasOpen={opened} onListGone={() => setOpened(false)} />
  }

  return (
    <div className={`${styles.choice} ${styles.box}`}>
      <button
        ref={control}
        type="button"
        className={styles.row}
        aria-label={`${profileLabel(chosen)}, choose another Profile`}
        aria-expanded={opened}
        aria-controls={opened ? listId : undefined}
        onClick={() => setOpened(!opened)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') setOpened(false)
          if (event.key !== 'ArrowDown' || opened) return
          event.preventDefault()
          setOpened(true)
        }}
      >
        <ProfileWords profile={chosen} />
        <Icon name={opened ? 'chevron-up' : 'chevron-down'} size={16} />
      </button>
      {opened && (
        <OtherProfiles
          id={listId}
          profiles={others}
          control={control}
          onChoose={(profile) => {
            close()
            onChoose(profile)
          }}
          onClose={close}
        />
      )}
    </div>
  )
}

/** The box without a choice. It takes the focus of a list whose last Profile just left. */
function OnlyProfile({
  profile,
  listWasOpen,
  onListGone,
}: Readonly<{ profile: SettingsProfile; listWasOpen: boolean; onListGone: () => void }>) {
  const box = useRef<HTMLDivElement>(null)
  const closeList = useEffectEvent(() => {
    if (!listWasOpen) return
    if (document.activeElement === document.body) box.current?.focus()
    onListGone()
  })
  useEffect(() => closeList(), [])
  return (
    <div
      ref={box}
      tabIndex={-1}
      className={`${styles.choice} ${styles.only}`}
      data-testid="only-profile"
    >
      <ProfileAvatar profile={profile} />
      <span className={styles.name}>{profile.name}</span>
    </div>
  )
}

/** Where each key moves focus to, from the row that has it, in a list of `count` rows. */
const MOVES = new Map<string, (from: number, count: number) => number>([
  ['ArrowDown', (from, count) => (from + 1) % count],
  ['ArrowUp', (from, count) => (from - 1 + count) % count],
  ['Home', () => 0],
  ['End', (_from, count) => count - 1],
])

/** Has the list scroll after six rows. It ends within the seventh, which shows that there are more. */
function endAfterSix(list: HTMLElement | null | undefined) {
  if (!list) return
  const seventh = [...list.querySelectorAll('li')].at(6)
  list.style.maxHeight = seventh ? `${seventh.offsetTop + seventh.offsetHeight / 2}px` : ''
}

function OtherProfiles({
  id,
  profiles,
  control,
  onChoose,
  onClose,
}: Readonly<{
  id: string
  profiles: readonly SettingsProfile[]
  /** Takes focus when a read of the list takes away the row that has it. */
  control: RefObject<HTMLElement | null>
  onChoose: (profile: SettingsProfile) => void
  onClose: () => void
}>) {
  const list = useFocusFallback(control)
  const first = useRef<HTMLButtonElement>(null)
  useEffect(() => first.current?.focus(), [])
  // A row is as tall as its words need, so the height is measured whenever the rows change.
  useLayoutEffect(() => endAfterSix(first.current?.closest('ul')), [profiles])

  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.key === 'Escape') {
      onClose()
      return
    }
    const move = MOVES.get(event.key)
    if (!move) return
    event.preventDefault()
    const rows = [...(event.currentTarget.closest('ul')?.querySelectorAll('button') ?? [])]
    rows[move(rows.indexOf(event.currentTarget), rows.length)].focus()
  }

  return (
    <ul ref={list} id={id} aria-label="Profiles" className={styles.others}>
      {profiles.map((profile, index) => (
        <li key={profile.id} className={profile.own ? styles.own : undefined}>
          <button
            ref={index === 0 ? first : undefined}
            type="button"
            className={styles.row}
            aria-label={profileLabel(profile)}
            onClick={() => onChoose(profile)}
            onKeyDown={onKeyDown}
          >
            <ProfileWords profile={profile} />
          </button>
        </li>
      ))}
    </ul>
  )
}

function ProfileWords({ profile }: Readonly<{ profile: SettingsProfile }>) {
  return (
    <>
      <ProfileAvatar profile={profile} />
      <span className={styles.words}>
        <span className={styles.name}>{profile.name}</span>
        <ProfileFacts profile={profile} />
      </span>
    </>
  )
}
