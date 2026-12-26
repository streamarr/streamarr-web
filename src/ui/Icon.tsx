import {
  ArrowLeft,
  ArrowRight,
  AudioLines,
  Bell,
  Captions,
  Check,
  ChevronDown,
  ChevronUp,
  ChevronLeft,
  ChevronRight,
  Clock,
  CircleCheck,
  CircleStop,
  Clapperboard,
  DoorOpen,
  Eye,
  EyeOff,
  Folder,
  Gauge,
  Inbox,
  KeyRound,
  Languages,
  LockKeyhole,
  LogOut,
  Maximize,
  Minimize,
  Monitor,
  Moon,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  RotateCw,
  ScanLine,
  Settings,
  Share2,
  SlidersHorizontal,
  Sun,
  TriangleAlert,
  TvMinimal,
  UserRound,
  UsersRound,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react'

// Import only the approved glyphs; never bundle Lucide's dynamic icon registry. The package's
// license notice is served from public/licenses/, as THIRD_PARTY_NOTICES.md records.
const icons = {
  movie: Clapperboard,
  series: TvMinimal,
  folder: Folder,
  plus: Plus,
  'arrow-right': ArrowRight,
  'arrow-left': ArrowLeft,
  'chevron-right': ChevronRight,
  'chevron-left': ChevronLeft,
  'chevron-down': ChevronDown,
  'chevron-up': ChevronUp,
  check: Check,
  'watched-action': CircleCheck,
  play: Play,
  pause: Pause,
  'skip-back': RotateCcw,
  'skip-forward': RotateCw,
  volume: Volume2,
  muted: VolumeX,
  quality: SlidersHorizontal,
  'audio-track': AudioLines,
  subtitles: Captions,
  fullscreen: Maximize,
  'exit-fullscreen': Minimize,
  lock: LockKeyhole,
  'sign-out': LogOut,
  'show-password': Eye,
  'hide-password': EyeOff,
  alert: TriangleAlert,
  scan: ScanLine,
  refresh: RefreshCw,
  stop: CircleStop,
  settings: Settings,
  encoding: Gauge,
  languages: Languages,
  sharing: Share2,
  'profile-details': UserRound,
  people: UsersRound,
  'share-requests': Inbox,
  'share-code': KeyRound,
  visitors: DoorOpen,
  close: X,
  'ends-at': Clock,
  notifications: Bell,
  'appearance-system': Monitor,
  'appearance-light': Sun,
  'appearance-dark': Moon,
} as const

/** Approved semantic names from streamarr-ux's ICONOGRAPHY.md. */
export type IconName = keyof typeof icons

const FILLED = new Set<IconName>(['play', 'pause'])

/** Shared icon geometry; colors come from the surrounding control's currentColor. */
export interface IconProps {
  /** Meaning, not an arbitrary upstream icon name. The same meaning shares one glyph. */
  name: IconName
  /** Square CSS-pixel size: 20 for controls, 14/16 for compact marks, 32/40 for empty states. */
  size?: 14 | 16 | 20 | 24 | 32 | 40
  /** Optional standalone image label. Omit when adjacent text or the parent control names it. */
  label?: string
  /** Layout/color styling only; do not override geometry, stroke, or apply transforms. */
  className?: string
}

/** A Lucide glyph in the approved geometry: decorative unless `label` makes it an image. */
export function Icon({ name, size = 20, label, className }: Readonly<IconProps>) {
  const Glyph = icons[name]
  return (
    <Glyph
      size={size}
      strokeWidth={1.75}
      nonScalingStroke
      fill={FILLED.has(name) ? 'currentColor' : 'none'}
      className={className}
      style={{ width: size, height: size, flexShrink: 0 }}
      aria-hidden={label ? undefined : true}
      aria-label={label}
      role={label ? 'img' : undefined}
      focusable="false"
    />
  )
}
