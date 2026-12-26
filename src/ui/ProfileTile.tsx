import { Icon } from './Icon'
import styles from './ProfileTile.module.css'

export function ProfileTile({
  name,
  kid = false,
  pinProtected = false,
  locked = false,
  paletteIndex = 0,
  busy = false,
  onSelect,
}: Readonly<{
  name: string
  kid?: boolean
  /** Selecting detours through the PIN gate. */
  pinProtected?: boolean
  /** Visible, not selectable, until a PIN is set. */
  locked?: boolean
  paletteIndex?: number
  busy?: boolean
  onSelect: () => void
}>) {
  return (
    <button
      type="button"
      className={styles.profileTile}
      disabled={locked || busy}
      aria-label={tileLabel(name, locked, pinProtected)}
      onClick={onSelect}
    >
      <span className={styles.profileTileAvatar} style={{ background: tileColor(paletteIndex) }}>
        {initials(name)}
        {(locked || pinProtected) && (
          <span className={styles.profileTileLock}>
            <Icon name="lock" size={14} />
          </span>
        )}
      </span>
      <span className={styles.profileTileName}>{name}</span>
      {kid && <span className={styles.profileTileKind}>Kids</span>}
    </button>
  )
}

function tileLabel(name: string, locked: boolean, pinProtected: boolean) {
  if (locked) return `${name} (locked)`
  if (pinProtected) return `${name} (PIN protected)`
  return name
}

export function PinGateAvatar({
  name,
  paletteIndex = 0,
}: Readonly<{ name: string; paletteIndex?: number }>) {
  return (
    <span className={styles.pinGateAvatar} style={{ background: tileColor(paletteIndex) }}>
      {initials(name)}
    </span>
  )
}

/**
 * A Profile's mark beside its name in a list row; the name beside it says who it is. Its colour
 * is the Profile's own, so the Profile keeps it in whichever row and list it appears.
 */
export function RowAvatar({
  profile,
}: Readonly<{ profile: Readonly<{ id: string; name: string }> }>) {
  return (
    <span className={styles.rowAvatar} style={{ background: profileColor(profile.id) }} aria-hidden>
      {initials(profile.name)}
    </span>
  )
}

export function initials(name: string) {
  const parts = name.trim().split(/\s+/).filter(Boolean)
  const first = parts[0]?.[0] ?? '?'
  const last = parts.length > 1 ? (parts.at(-1)?.[0] ?? '') : (parts[0]?.[1] ?? '')
  return (first + last).toUpperCase()
}

// Token-layer hues grounded toward black, cycled by position so a Household's tiles differ.
const TILE_COLORS = [
  'var(--color-blue-deep)',
  'color-mix(in srgb, var(--color-brand-purple) 45%, #060608)',
  'color-mix(in srgb, var(--color-mint) 30%, #060608)',
  'color-mix(in srgb, var(--color-brand-blue) 45%, #060608)',
]

/** The colour of the palette that a Profile's id picks, the same wherever the Profile is shown. */
export function profileColor(profileId: string) {
  let picked = 0
  for (const character of profileId) {
    picked = (picked * 31 + (character.codePointAt(0) ?? 0)) % TILE_COLORS.length
  }
  return tileColor(picked)
}

export function tileColor(index: number) {
  return TILE_COLORS[((index % TILE_COLORS.length) + TILE_COLORS.length) % TILE_COLORS.length]
}
