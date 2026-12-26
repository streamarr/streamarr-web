import { useEffect, useId, useRef, useState } from 'react'
import { useAuth } from '../auth/AuthProvider'
import { isSessionRefusal, refusalMessage } from '../auth/refusals'
import { useSignOut } from '../auth/useSignOut'
import type { MeQuery } from '../graphql/generated/graphql'
import { initials, tileColor } from './ProfileTile'
import { AppearanceChoice } from './AppearanceChoice'
import { countText } from './countText'
import { Icon, type IconName } from './Icon'
import { MenuChoice } from './MenuChoice'
import { MenuHousehold } from './MenuHousehold'
import { useSwitchFocus } from './SwitchFocusProvider'
import { UnreadCount } from './UnreadCount'
import { UnreadDot } from './UnreadDot'
import { canManageServer } from '../admin/access'
import { canManageHousehold } from '../identity/householdAccess'
import type { SwitchHousehold } from '../identity/useHouseholdSwitch'
import { canReadNotifications } from '../notifications/notificationAccess'
import styles from './ProfileMenu.module.css'

type Me = MeQuery['me']
type SelectableProfile = Me['selectableProfiles']['edges'][number]['node']

const SWITCH_FAILED_MESSAGE = "Couldn't switch Profiles."

export function ProfileMenu({
  me,
  onHouseholdChosen,
  onPinRequired,
  onSignedOut,
  onUnauthenticated,
  onServerSettings,
  onProfileSettings,
  onHouseholdSettings,
  onNotifications,
  unreadNotifications = 0,
  pendingShareRequests = 0,
}: Readonly<{
  me: Me
  /** Switches to another Household; resolves to the refusal to show, or to null once it is done. */
  onHouseholdChosen: SwitchHousehold
  onPinRequired: (profileId: string) => void
  onSignedOut: () => void
  onUnauthenticated: () => void
  /** Opens the integrated settings route; only exposed for eligible account sessions. */
  onServerSettings?: () => void
  /** Opens the selected Profile's settings; offered only while a Profile is selected. */
  onProfileSettings?: () => void
  /** Opens the Household's settings; offered only to its admin, while they watch there. */
  onHouseholdSettings?: () => void
  /** Opens the Account's Notifications; offered in any account session. */
  onNotifications?: () => void
  /** How many of the Account's Notifications are unread, counted after their entry. */
  unreadNotifications?: number
  /** How many share requests wait for the Household's answer, counted after Household settings. */
  pendingShareRequests?: number
}>) {
  const { selectProfile } = useAuth()
  const signOut = useSignOut(onSignedOut)
  const [opened, setOpened] = useState(false)
  const [choosingHousehold, setChoosingHousehold] = useState(false)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const anchor = useRef<HTMLDivElement>(null)
  const chip = useRef<HTMLButtonElement>(null)
  const switchButton = useRef<HTMLButtonElement>(null)
  const panelId = useId()
  // A switch mounts the page anew, so the chip that the menu closes to is another one.
  const switchFocus = useSwitchFocus()
  useEffect(() => switchFocus?.take('profile-menu', chip.current), [switchFocus])

  useEffect(() => {
    if (!opened) {
      return
    }
    function onPointerDown(event: MouseEvent) {
      if (anchor.current && !anchor.current.contains(event.target as Node)) {
        setOpened(false)
      }
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Escape') return
      if (choosingHousehold) {
        chooseHousehold(false)
        return
      }
      close()
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [opened, choosingHousehold])

  const profiles = me.selectableProfiles.edges.map((edge) => edge.node)
  const current = profiles.find((profile) => profile.selected)
  const chipName = current?.name ?? me.displayName
  // The entries the session may use, and so the counts the menu shows.
  const householdSettings = canManageHousehold(me) ? onHouseholdSettings : undefined
  const notifications = canReadNotifications(me) ? onNotifications : undefined
  const hasCount =
    (householdSettings !== undefined && pendingShareRequests > 0) ||
    (notifications !== undefined && unreadNotifications > 0)

  // Closing from inside the panel (Escape, a choice) must not drop focus on <body>.
  function close() {
    setOpened(false)
    chip.current?.focus()
  }

  // The list of Households takes the focus as it opens, and gives it back as it closes.
  function chooseHousehold(choosing: boolean) {
    setFailure(null)
    setChoosingHousehold(choosing)
    if (!choosing) switchButton.current?.focus()
  }

  async function switchTo(profile: SelectableProfile) {
    switchFocus?.expect('profile-menu')
    if (profile.pinConfigured) {
      close()
      onPinRequired(profile.id)
      return
    }
    setBusy(true)
    setFailure(null)
    try {
      await selectProfile(profile.id)
      close()
    } catch (error) {
      switchFocus?.cancel()
      reportSwitchFailure(error)
    } finally {
      setBusy(false)
    }
  }

  async function switchHousehold(householdId: string) {
    setBusy(true)
    setFailure(null)
    switchFocus?.expect('profile-menu')
    const { refusal } = await onHouseholdChosen(householdId)
    setBusy(false)
    if (refusal === null) {
      close()
      return
    }
    switchFocus?.cancel()
    setFailure(refusal)
  }

  // REST errors bypass the Apollo error link, so a session-level 401 is routed from here.
  function reportSwitchFailure(error: unknown) {
    if (isSessionRefusal(error)) {
      close()
      onUnauthenticated()
      return
    }
    setFailure(refusalMessage(error, SWITCH_FAILED_MESSAGE))
  }

  function toggle() {
    setFailure(null)
    setChoosingHousehold(false)
    setOpened((open) => !open)
  }

  // An entry's choice closes the menu before it acts.
  function closeThen(choose: () => void) {
    return () => {
      close()
      choose()
    }
  }

  return (
    <div className={styles.profileMenuAnchor} ref={anchor}>
      <button
        ref={chip}
        type="button"
        className={opened ? `${styles.profileChip} ${styles.profileChipOpen}` : styles.profileChip}
        aria-label={`Profile menu (${chipName})${hasCount ? ', has notifications' : ''}`}
        aria-expanded={opened}
        aria-controls={opened ? panelId : undefined}
        onClick={toggle}
      >
        {initials(chipName)}
        {hasCount && <UnreadDot />}
      </button>
      {opened && (
        <span className={styles.profileMenuNotch} data-testid="profile-menu-notch" aria-hidden />
      )}
      {opened && (
        <div id={panelId} className={styles.profileMenu} data-testid="profile-menu">
          <MenuHousehold
            me={me}
            profiles={profiles.map((profile, index) => (
              <MenuChoice
                key={profile.id}
                name={profile.name}
                label={rowLabel(profile)}
                detail={profile.selected ? roleLabel(me) : null}
                color={tileColor(index)}
                current={profile.selected}
                unavailable={profile.locked}
                busy={busy}
                onChoose={() => void switchTo(profile)}
              />
            ))}
            settings={
              householdSettings && (
                <MenuEntry
                  icon="settings"
                  label={`${me.household.name} settings`}
                  count={{ value: pendingShareRequests, words: pendingShareRequestsText }}
                  onChoose={closeThen(householdSettings)}
                />
              )
            }
            choosing={choosingHousehold}
            onChoosing={chooseHousehold}
            switchButton={switchButton}
            busy={busy}
            refusal={failure}
            onHouseholdChosen={(householdId) => void switchHousehold(householdId)}
          />
          {notifications && (
            <MenuEntry
              icon="notifications"
              label="Notifications"
              count={{ value: unreadNotifications, words: (text) => `${text} unread` }}
              onChoose={closeThen(notifications)}
            />
          )}
          {me.selectedProfile && onProfileSettings && (
            <MenuEntry
              icon="settings"
              label="Profile settings"
              onChoose={closeThen(onProfileSettings)}
            />
          )}
          {canManageServer(me) && onServerSettings && (
            <MenuEntry
              icon="settings"
              label="Server settings"
              onChoose={closeThen(onServerSettings)}
            />
          )}
          <div className={styles.lastLine}>
            <AppearanceChoice />
            <MenuEntry icon="sign-out" label="Sign out" onChoose={closeThen(signOut)} />
          </div>
        </div>
      )}
    </div>
  )
}

/** A count after an entry's label, and how the entry's accessible name says it. */
interface EntryCount {
  value: number
  words: (text: string) => string
}

function MenuEntry({
  icon,
  label,
  count,
  onChoose,
}: Readonly<{ icon: IconName; label: string; count?: EntryCount; onChoose: () => void }>) {
  const text = countText(count?.value ?? 0)
  const name = text && count ? `${label}, ${count.words(text)}` : undefined
  return (
    <button type="button" className={styles.entry} aria-label={name} onClick={onChoose}>
      <Icon name={icon} size={16} />
      <span>{label}</span>
      {text && <UnreadCount text={text} />}
    </button>
  )
}

function pendingShareRequestsText(text: string): string {
  return text === '1' ? '1 pending share request' : `${text} pending share requests`
}

function rowLabel(profile: SelectableProfile) {
  if (profile.locked) return `${profile.name} (locked)`
  if (profile.pinConfigured) return `${profile.name} (PIN protected)`
  return profile.name
}

function roleLabel(me: Me): string | null {
  if (me.serverAdmin) return 'Server admin'
  if (canManageHousehold(me)) return `Admin of ${me.household.name}`
  return null
}
