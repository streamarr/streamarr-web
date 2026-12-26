import { Slider } from '@mantine/core'
import {
  type Ref,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import type { VideoQuality } from '../graphql/generated/graphql'
import { formatTimecode } from '../media/formatting'
import { Icon, type IconName } from '../ui/Icon'
import { CaretPopover, type PopoverOption, type PopoverToggle } from '../ui/CaretPopover'
import type { HdrControl } from './hdrControl'
import styles from './PlayerControls.module.css'
import { qualityChipValue, qualityLabel } from './qualityChoices'
import type { ExtractedSubtitleTrack } from './subtitleExtraction'
import type { ImageSubtitleTrack } from './subtitleSelection'
import type {
  AudioPick,
  PlaybackCautions,
  QualityCaution,
  QualityMarks,
} from './usePlaybackFallbacks'
import type { AudioOption, StreamTracks, SubtitleOption, TrackSource } from './trackSources'
import { useSpaceToPlayOrPause } from './useSpaceToPlayOrPause'
import { useStreamTracks } from './useStreamTracks'
import type { VideoState } from './useVideoState'

const SKIP_SECONDS = 10

/** The title line's text: the media title, then what of it is playing, such as an episode. */
export interface PlayerTitle {
  heading: string
  detail?: string
}

export type PickerKind = 'quality' | 'audio' | 'subtitles' | 'menu'

/**
 * The quality menu's choices, empty while no stream is attached, the choice it shows selected, the
 * explanation beside each choice whose output fell back, and the caution on the quality control.
 */
interface QualityMenu {
  offered: readonly VideoQuality[]
  selected: VideoQuality
  marks: QualityMarks
  caution?: QualityCaution
  /** The HDR toggle after the choices, while the stream that plays offers one. */
  hdr?: HdrControl
}

/**
 * What each picker offers: the stream's tracks, the playback choices the server lists, the subtitle
 * tracks that finished extracting after the stream session started, the file's image tracks, and
 * the cautions on the controls that open them.
 */
type PickerChoices = StreamTracks & {
  qualities: readonly VideoQuality[]
  extractedSubtitles?: readonly ExtractedSubtitleTrack[]
  imageSubtitles?: readonly ImageSubtitleTrack[]
  cautions?: PlaybackCautions
}

// Mantine's slider ends a drag only on touchend or mouseup. After a cancelled touch its drag stays
// open until the next touchend or mouseup anywhere, and that late end must not seek.
type Scrub = { at: 'dragging'; seconds: number; resume: boolean } | { at: 'abandoned' }

const SUBTITLES_OFF: PopoverOption<null> = { id: null, label: 'Off' }

/** A track the viewer chose in a picker, by the language code the stream tags it with. */
export type ChosenTrack =
  | {
      kind: 'audio'
      language?: string
      /** Resolves whether playback moved to the track, which a server may refuse. */
      moved: Promise<boolean>
    }
  | {
      kind: 'subtitles'
      language?: string
      forced: boolean
      /** The language of the audio that plays when the viewer picks the track. */
      audioLanguage?: string
    }
  | { kind: 'subtitles-off' }

const PLAYBACK_DATA = 'playback-data'
const PLAYER_MENU: readonly PopoverOption<typeof PLAYBACK_DATA>[] = [
  { id: PLAYBACK_DATA, label: 'Playback data' },
]

/**
 * Whether a picker opens: when it has a choice to make, as one option alone repeats its chip, or
 * when its control carries a caution, shown above its one option; never with no options. The
 * subtitles picker always offers Off beside the stream's tracks, and the player menu its items.
 */
export function pickerOpens(
  kind: PickerKind,
  {
    audio,
    subtitles,
    qualities,
    extractedSubtitles = [],
    imageSubtitles = [],
    cautions = {},
  }: PickerChoices,
): boolean {
  switch (kind) {
    case 'quality':
      return opensWith(qualityOptions(qualities).length, cautions.quality !== undefined)
    case 'audio':
      return opensWith(audio.options.length, cautions.audio !== undefined)
    case 'subtitles':
      return opensWith(
        1 + subtitles.options.length + extractedSubtitles.length + imageSubtitles.length,
        cautions.subtitles !== undefined,
      )
    case 'menu':
      return true
  }
}

function opensWith(options: number, cautioned: boolean): boolean {
  return options > 1 || (options === 1 && cautioned)
}

// A Subtitles row: a rendition by its id, an extracted or image track by its key, or Off.
type SubtitleRowId = number | string | null

// An extracted track's row takes an id that no rendition of the stream can have.
function extractedId({ position }: ExtractedSubtitleTrack): string {
  return `extracted-${position}`
}

function imageId({ position }: ImageSubtitleTrack): string {
  return `image-${position}`
}

function subtitleRows(
  renditions: readonly SubtitleOption[],
  extracted: readonly ExtractedSubtitleTrack[],
  images: readonly ImageSubtitleTrack[],
): PopoverOption<SubtitleRowId>[] {
  const extractedRows = extracted.map((track) => ({ id: extractedId(track), label: track.name }))
  const imageRows = images.map((track) => ({ id: imageId(track), label: track.name }))
  return [SUBTITLES_OFF, ...renditions, ...extractedRows, ...imageRows]
}

// A choice the server added after this client has no name here, so the menu leaves it out. The
// caution's message explains the mark of the choice it names.
function qualityOptions(
  qualities: readonly VideoQuality[],
  { marks = new Map(), caution }: Partial<QualityMenu> = {},
): PopoverOption<VideoQuality>[] {
  return qualities.flatMap((id) => {
    const label = qualityLabel(id)
    const explainedByMessage = id === caution?.choice
    return label ? [{ id, label, caution: marks.get(id), explainedByMessage }] : []
  })
}

export function PlayerControls({
  ref,
  className,
  playerRef,
  videoRef,
  videoState,
  onSeek,
  tracks,
  endedUnattached,
  quality,
  onChooseQuality,
  onToggleHdr,
  openPicker,
  onOpenPicker,
  audioCaution,
  onAudioPicked,
  onTrackChosen,
  subtitles,
  subtitlesCaution,
  onChooseSubtitles,
  playbackDataShown,
  onTogglePlaybackData,
  title,
  extractedSubtitles,
  onChooseExtractedSubtitles,
  imageSubtitles,
  markedImageSubtitles,
  onChooseImageSubtitles,
}: Readonly<{
  ref: Ref<HTMLDivElement>
  className: string
  /** The element that takes the screen in full screen, so the bar stays over the video. */
  playerRef: RefObject<HTMLElement | null>
  videoRef: RefObject<HTMLVideoElement | null>
  videoState: VideoState
  /** Moves the playhead. The controls never seek the element themselves. */
  onSeek: (seconds: number) => void
  /** The attached stream's tracks; null while no stream is attached. */
  tracks: TrackSource | null
  /** Whether playback ended without a stream attached; Play then starts it from the top. */
  endedUnattached: boolean
  quality: QualityMenu
  onChooseQuality: (choice: VideoQuality) => void
  onToggleHdr: () => void
  openPicker: PickerKind | null
  onOpenPicker: (kind: PickerKind | null) => void
  /** The caution on the audio control, while the track the viewer chose does not play. */
  audioCaution?: string
  /** Hears every pick in the audio picker, a pick of the track that plays included. */
  onAudioPicked?: (pick: AudioPick) => void
  /** Hears each audio track the viewer switches to, as the stream switches. */
  onTrackChosen?: (chosen: ChosenTrack) => void
  /** The subtitles the Subtitles picker offers, and the one it marks; null marks Off. */
  subtitles: StreamTracks['subtitles']
  /** The caution on the subtitles control, while the subtitles the viewer chose do not show. */
  subtitlesCaution?: string
  /** Hears every subtitle pick, Off included, even of the marked row; the player turns it on. */
  onChooseSubtitles: (id: number | null) => void
  playbackDataShown: boolean
  onTogglePlaybackData: () => void
  title?: PlayerTitle
  /** The Subtitles picker offers them after the stream's own; a pick hands the track over. */
  extractedSubtitles: readonly ExtractedSubtitleTrack[]
  onChooseExtractedSubtitles: (track: ExtractedSubtitleTrack) => void
  /** The Subtitles picker offers them last; a pick hands the track over. */
  imageSubtitles: readonly ImageSubtitleTrack[]
  /** The position of the image track the Subtitles picker marks in place of a rendition. */
  markedImageSubtitles: number | null
  onChooseImageSubtitles: (track: ImageSubtitleTrack) => void
}>) {
  const [scrub, setScrub] = useState<Scrub | null>(null)
  const attached = tracks !== null
  const playable = attached || endedUnattached
  const streamTracks = useStreamTracks(tracks)
  const { audio } = streamTracks
  const choices = {
    audio,
    subtitles,
    qualities: quality.offered,
    cautions: { quality: quality.caution, audio: audioCaution, subtitles: subtitlesCaution },
  }
  const markedImage = imageSubtitles.find((track) => track.position === markedImageSubtitles)
  const markedSubtitleRow = markedImage ? imageId(markedImage) : subtitles.selected
  const durationKnown = Number.isFinite(videoState.duration)
  const timecodeAt = (seconds: number) =>
    formatTimecode({ positionSeconds: seconds, durationSeconds: videoState.duration })
  const durationTimecode = durationKnown ? timecodeAt(videoState.duration) : null
  const seekable = attached && durationKnown
  const position = scrub?.at === 'dragging' ? scrub.seconds : videoState.currentTime
  useSpaceToPlayOrPause(playable, togglePaused)

  function chooseSubtitleRow(id: SubtitleRowId) {
    const extracted = extractedSubtitles.find((track) => extractedId(track) === id)
    if (extracted) {
      onChooseExtractedSubtitles(extracted)
      return
    }
    const image = imageSubtitles.find((track) => imageId(track) === id)
    if (image) {
      onChooseImageSubtitles(image)
      return
    }
    if (typeof id !== 'string') onChooseSubtitles(id)
  }

  function togglePaused() {
    const element = videoRef.current
    if (!element) {
      return
    }
    if (element.paused) {
      void element.play().catch(ignoreInterruptedPlay)
      return
    }
    element.pause()
  }

  function skip(seconds: number) {
    const element = videoRef.current
    if (!element) {
      return
    }
    onSeek(Math.min(Math.max(element.currentTime + seconds, 0), element.duration))
  }

  // Only a pointer drag pauses: the keyboard seeks in steps, and each step lands at once. The
  // slider drags only from its track container, which alone ends the scrub it starts.
  function startScrub() {
    const element = videoRef.current
    if (!element || !seekable) {
      return
    }
    setScrub({ at: 'dragging', seconds: element.currentTime, resume: !element.paused })
    element.pause()
  }

  function moveScrub(seconds: number) {
    setScrub((current) => (current?.at === 'dragging' ? { ...current, seconds } : current))
  }

  function abandonScrub() {
    const element = videoRef.current
    if (scrub?.at !== 'dragging') {
      return
    }
    setScrub({ at: 'abandoned' })
    if (!element || !attached || !scrub.resume) {
      return
    }
    void element.play().catch(ignoreInterruptedPlay)
  }

  function seek(seconds: number) {
    const element = videoRef.current
    setScrub(null)
    if (!element || !attached || scrub?.at === 'abandoned') {
      return
    }
    onSeek(seconds)
    if (scrub?.resume) {
      void element.play().catch(ignoreInterruptedPlay)
    }
  }

  return (
    <div ref={ref} className={`${styles.bar} ${className}`}>
      <Slider
        classNames={{
          root: styles.seek,
          trackContainer: styles.seekHit,
          track: styles.sliderTrack,
          bar: styles.sliderFill,
          thumb: `${styles.sliderThumb} ${styles.seekThumb}`,
        }}
        size={4}
        thumbSize={12}
        min={0}
        max={seekable ? videoState.duration : 1}
        step={1}
        value={seekable ? position : 0}
        disabled={!seekable}
        label={null}
        thumbLabel="Seek"
        thumbValueText={
          seekable ? (seconds) => `${timecodeAt(seconds)} of ${durationTimecode}` : undefined
        }
        attributes={{ trackContainer: { onPointerDown: startScrub, onTouchCancel: abandonScrub } }}
        onChange={moveScrub}
        onChangeEnd={seek}
      />
      <div className={styles.row}>
        <div className={styles.start}>
          <TitleLine
            title={title}
            timecode={durationTimecode && `${timecodeAt(position)} / ${durationTimecode}`}
          />
          <VolumeControl videoRef={videoRef} volume={videoState.volume} muted={videoState.muted} />
        </div>
        <div className={styles.transport}>
          <SkipButton
            label={`Back ${SKIP_SECONDS} seconds`}
            icon="skip-back"
            disabled={!seekable}
            onSkip={() => skip(-SKIP_SECONDS)}
          />
          <button
            type="button"
            className={`${styles.iconButton} ${styles.playPause}`}
            aria-label={videoState.paused ? 'Play' : 'Pause'}
            disabled={!playable}
            onClick={togglePaused}
          >
            <Icon
              name={videoState.paused ? 'play' : 'pause'}
              className={videoState.paused ? styles.playGlyph : undefined}
            />
          </button>
          <SkipButton
            label={`Forward ${SKIP_SECONDS} seconds`}
            icon="skip-forward"
            disabled={!seekable}
            onSkip={() => skip(SKIP_SECONDS)}
          />
        </div>
        <div className={styles.end}>
          <ChoicePicker
            name="Quality"
            icon="quality"
            options={qualityOptions(quality.offered, quality)}
            selected={quality.selected}
            value={qualityChipValue(quality.selected, videoState.videoHeight)}
            caution={quality.caution?.message}
            choosable={pickerOpens('quality', choices)}
            toggle={
              quality.hdr && {
                label: 'HDR',
                checked: quality.hdr.on,
                unavailable: quality.hdr.unavailable,
                onToggle: onToggleHdr,
              }
            }
            open={openPicker === 'quality'}
            onOpenChange={(open) => onOpenPicker(open ? 'quality' : null)}
            onChoose={onChooseQuality}
          />
          <ChoicePicker
            name="Audio"
            icon="audio-track"
            options={audioOptions(audio.options)}
            selected={audio.selected}
            caution={audioCaution}
            choosable={pickerOpens('audio', choices)}
            open={openPicker === 'audio'}
            onOpenChange={(open) => onOpenPicker(open ? 'audio' : null)}
            onChoose={(id) => {
              if (!tracks) {
                return
              }
              // A rendition can play locally before the server accepts the switch.
              const name = audio.options[id]?.renditionName
              const pending =
                name !== undefined &&
                (id !== audio.selected || tracks.isConfirmedRendition?.(name) === false)
              const moved = tracks.selectAudio(id)
              onAudioPicked?.({ playing: !pending && tracks.read().audio.selected === id })
              if (id !== audio.selected) {
                onTrackChosen?.({ kind: 'audio', language: languageOf(audio.options, id), moved })
              }
            }}
          />
          <ChoicePicker
            name="Subtitles"
            icon="subtitles"
            options={subtitleRows(subtitles.options, extractedSubtitles, imageSubtitles)}
            selected={markedSubtitleRow}
            showsActiveTrack={markedSubtitleRow !== null}
            caution={subtitlesCaution}
            choosable={pickerOpens('subtitles', {
              ...choices,
              extractedSubtitles,
              imageSubtitles,
            })}
            open={openPicker === 'subtitles'}
            onOpenChange={(open) => onOpenPicker(open ? 'subtitles' : null)}
            onChoose={chooseSubtitleRow}
          />
          <ChoicePicker
            name="Settings"
            icon="settings"
            options={PLAYER_MENU}
            selected={playbackDataShown ? PLAYBACK_DATA : null}
            value=""
            choosable
            open={openPicker === 'menu'}
            onOpenChange={(open) => onOpenPicker(open ? 'menu' : null)}
            onChoose={onTogglePlaybackData}
          />
          <FullscreenButton targetRef={playerRef} />
        </div>
      </div>
    </div>
  )
}

// A track that would end at or before the viewer's position has nothing left to play from there.
function audioOptions(options: readonly AudioOption[]): PopoverOption<number>[] {
  return options.map(({ id, label, pastMediaEnd }) => ({ id, label, dimmed: pastMediaEnd }))
}

function languageOf(
  options: readonly { id: number; language?: string }[],
  id: number,
): string | undefined {
  return options.find((option) => option.id === id)?.language
}

function TitleLine({
  title,
  timecode,
}: Readonly<{ title?: PlayerTitle; timecode: string | null }>) {
  return (
    <div className={styles.titleLine}>
      {title && <h1 className={styles.heading}>{title.heading}</h1>}
      <span className={styles.detail}>
        {title?.detail && (
          <>
            <span className={styles.detailText}>{title.detail}</span>
            <span className={styles.separator} data-pending={!timecode || undefined}>
              {' · '}
            </span>
          </>
        )}
        <span className={styles.timecode}>{timecode}</span>
      </span>
    </div>
  )
}

function VolumeControl({
  videoRef,
  volume,
  muted,
}: Readonly<{ videoRef: RefObject<HTMLVideoElement | null>; volume: number; muted: boolean }>) {
  const audible = !muted && volume > 0

  function toggleMuted() {
    const element = videoRef.current
    if (!element) {
      return
    }
    if (audible) {
      element.muted = true
      return
    }
    element.muted = false
    if (element.volume === 0) {
      element.volume = 1
    }
  }

  function changeVolume(level: number) {
    const element = videoRef.current
    if (!element) {
      return
    }
    element.volume = level
    element.muted = false
  }

  return (
    <div className={styles.volume}>
      <button
        type="button"
        className={`${styles.iconButton} ${styles.volumeToggle}`}
        aria-label={audible ? 'Mute' : 'Unmute'}
        onClick={toggleMuted}
      >
        <Icon name={audible ? 'volume' : 'muted'} size={16} />
      </button>
      <Slider
        classNames={{
          root: styles.volumeSlider,
          track: styles.sliderTrack,
          bar: styles.sliderFill,
          thumb: `${styles.sliderThumb} ${styles.volumeThumb}`,
        }}
        size={4}
        thumbSize={10}
        min={0}
        max={1}
        step={0.05}
        value={audible ? volume : 0}
        label={null}
        thumbLabel="Volume"
        thumbValueText={(level) => `${Math.round(level * 100)}%`}
        onChange={changeVolume}
      />
    </div>
  )
}

function ChoicePicker<Id extends string | number | null>({
  name,
  icon,
  options,
  selected,
  value = options.find((option) => option.id === selected)?.label,
  showsActiveTrack,
  caution,
  choosable,
  toggle,
  open,
  onOpenChange,
  onChoose,
}: Readonly<{
  name: string
  icon: IconName
  options: readonly PopoverOption<Id>[]
  selected: Id | null
  /** What the chip shows; the selected option's label unless given. */
  value?: string
  showsActiveTrack?: boolean
  /** The message of the caution the chip carries, which the picker's heading carries too. */
  caution?: string
  choosable: boolean
  toggle?: PopoverToggle
  open: boolean
  onOpenChange: (open: boolean) => void
  onChoose: (id: Id) => void
}>) {
  const chipRef = useRef<HTMLButtonElement>(null)
  const menuHeldFocus = useRef(false)
  const menuId = useId()
  const menu = choosable ? { id: menuId, open, toggle: () => onOpenChange(!open) } : undefined

  // A picker that loses its choices closes by itself, and the focus in its menu goes to the chip.
  // When the viewer closes the menu, the focus has already left it or the picker stays choosable, so
  // the focus stays where they put it.
  useLayoutEffect(() => {
    const lostFocus = menuHeldFocus.current && !choosable
    menuHeldFocus.current = false
    if (lostFocus) {
      chipRef.current?.focus()
    }
  })

  return (
    <>
      <StatusChip
        ref={chipRef}
        name={name}
        icon={icon}
        value={value}
        showsActiveTrack={showsActiveTrack}
        caution={caution}
        menu={menu}
      />
      {choosable && open && (
        <CaretPopover
          id={menuId}
          heading={name}
          anchorRef={chipRef}
          heldFocusRef={menuHeldFocus}
          options={options}
          selected={selected}
          message={caution}
          toggle={
            toggle && {
              ...toggle,
              onToggle: () => {
                toggle.onToggle()
                onOpenChange(false)
              },
            }
          }
          onChoose={(id) => {
            onChoose(id)
            onOpenChange(false)
          }}
          onDismiss={() => onOpenChange(false)}
        />
      )}
    </>
  )
}

interface ChipMenu {
  id: string
  open: boolean
  toggle: () => void
}

// A caution's symbol is only seen; its message is the chip's description, which stays out of
// sight, so the chip's name stays its name and value.
function StatusChip({
  ref,
  name,
  icon,
  value,
  showsActiveTrack = false,
  caution,
  menu,
}: Readonly<{
  ref: RefObject<HTMLButtonElement | null>
  name: string
  icon: IconName
  value?: string
  showsActiveTrack?: boolean
  caution?: string
  menu?: ChipMenu
}>) {
  const cautionId = useId()
  return (
    <>
      <button
        ref={ref}
        type="button"
        className={styles.chip}
        aria-label={value ? `${name}: ${value}` : name}
        aria-describedby={caution && cautionId}
        aria-disabled={!menu || undefined}
        aria-haspopup={menu && 'menu'}
        aria-expanded={menu?.open}
        aria-controls={menu?.open ? menu.id : undefined}
        onClick={menu?.toggle}
      >
        {showsActiveTrack && <span className={styles.activeTrack} data-testid="active-track" />}
        {caution && (
          <span className={styles.cautionBadge} data-testid="caution-badge">
            <Icon name="alert" size={14} />
          </span>
        )}
        <Icon name={icon} size={16} />
        {value && <span className={styles.chipValue}>{value}</span>}
      </button>
      {caution && (
        <span id={cautionId} hidden>
          {caution}
        </span>
      )}
    </>
  )
}

function FullscreenButton({ targetRef }: Readonly<{ targetRef: RefObject<HTMLElement | null> }>) {
  const [active, setActive] = useState(false)

  useEffect(() => {
    const syncFullscreen = () => setActive(document.fullscreenElement === targetRef.current)
    document.addEventListener('fullscreenchange', syncFullscreen)
    return () => document.removeEventListener('fullscreenchange', syncFullscreen)
  }, [targetRef])

  if (!document.fullscreenEnabled) {
    return null
  }

  function toggle() {
    if (active) {
      void document.exitFullscreen().catch(ignoreRefusedFullscreen)
      return
    }
    void targetRef.current?.requestFullscreen().catch(ignoreRefusedFullscreen)
  }

  return (
    <button
      type="button"
      className={`${styles.chip} ${styles.iconChip}`}
      aria-label={active ? 'Exit full screen' : 'Full screen'}
      onClick={toggle}
    >
      <Icon name={active ? 'exit-fullscreen' : 'fullscreen'} size={16} />
    </button>
  )
}

function SkipButton({
  label,
  icon,
  disabled,
  onSkip,
}: Readonly<{ label: string; icon: IconName; disabled: boolean; onSkip: () => void }>) {
  return (
    <button
      type="button"
      className={`${styles.iconButton} ${styles.skip}`}
      aria-label={label}
      disabled={disabled}
      onClick={onSkip}
    >
      <Icon name={icon} size={32} />
      <span className={styles.skipLabel} aria-hidden>
        {SKIP_SECONDS}
      </span>
    </button>
  )
}

function ignoreInterruptedPlay() {
  // A pause or a released stream interrupts play(); the element's own events already show it.
}

function ignoreRefusedFullscreen() {
  // The browser may refuse full screen; the page then simply stays as it is.
}
