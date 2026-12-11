import { useCallback, useEffect, useState } from 'react'
import type { VideoQuality } from '../graphql/generated/graphql'
import type { DynamicRangeChoice } from './hlsVideoPreference'
import type { QualityChoices } from './qualityChoices'

const NOTICE_DURATION_MS = 6_000
const SUBTITLES_NOT_LOADED =
  "The subtitle track you chose couldn't load, so its subtitles aren't showing."

type Fallback =
  | 'changed-to-auto'
  | 'converted'
  | 'dolby-vision-stripped'
  | 'audio-track-switched'
  | 'subtitle-track-switched'
  | 'hdr-not-played'
  | 'hdr-not-kept'
  | 'auto-hdr-not-kept'

const EXPLANATIONS: Record<Fallback, string> = {
  'changed-to-auto': "This video couldn't play in its original form, so Quality changed to Auto.",
  converted:
    "This video couldn't play in its original form at this quality, so a converted version is playing.",
  'dolby-vision-stripped':
    "This video couldn't play in Dolby Vision, so the HDR version is playing.",
  'audio-track-switched':
    'The audio track you chose plays in a converted version, so Quality changed to Auto.',
  'subtitle-track-switched': 'To show subtitles, Quality changed to Auto.',
  'hdr-not-played': "This video couldn't play in HDR at this quality, so it's playing in SDR.",
  'hdr-not-kept': "This video couldn't stay in HDR at this quality, so it's playing in SDR.",
  'auto-hdr-not-kept': "This video couldn't stay in HDR, so it's playing in SDR.",
}

// The range that went on after the server refused the other range the HDR toggle asked for.
const RANGE_KEPT: Record<DynamicRangeChoice, string> = {
  HDR: "This video couldn't play in SDR at this quality, so it's playing in HDR.",
  SDR: EXPLANATIONS['hdr-not-played'],
}

/** The explanation beside each playback choice whose output differed from it during the viewing. */
export type QualityMarks = ReadonlyMap<VideoQuality, string>

/** The caution on the quality control: its message, and the choice whose row the message explains. */
export interface QualityCaution {
  message: string
  choice: VideoQuality
}

/**
 * The cautions on the player's controls while what plays differs from what the viewer chose: on
 * the quality control after a format change or a refused range change, and on the audio and
 * subtitles controls after a failed switch.
 */
export interface PlaybackCautions {
  quality?: QualityCaution
  audio?: string
  subtitles?: string
}

/** A caution's message for assistive technology; each new serial is announced once. */
export interface CautionAnnouncement {
  text: string
  serial: number
}

/** What a stream tells the player once it shows its first frame. */
export type FollowPlayingChoices = (qualities: QualityChoices) => void

/** A pick in the audio picker. */
export interface AudioPick {
  /** Whether the track the viewer picked plays as the pick lands, the one that played included. */
  playing: boolean
}

export interface PlaybackFallbacks {
  /** The text over the video after the latest `showNotice`, until it disappears by itself. */
  notice: { text: string; serial: number } | null
  marks: QualityMarks
  cautions: PlaybackCautions
  /** The message of the caution that appeared or changed last, while that caution stands. */
  announcement: CautionAnnouncement | null
  /**
   * Starts following a new playback session, which takes down the quality caution of the one
   * before, and returns what to tell about each stream it shows. A session that goes on in
   * `rangeKept` after the server refused the other range cautions so on the quality control.
   */
  followPlaybackSession: (rangeKept?: DynamicRangeChoice) => FollowPlayingChoices
  /**
   * Cautions on the audio control, in the words given, that the viewer's audio switch failed,
   * unless the viewer has since picked the track that plays.
   */
  failAudioSwitch: (message: string) => void
  /** Takes down the audio control's caution once a stream plays the track it was about. */
  takeDownAudioCaution: () => void
  /** Hears the viewer pick any audio track, which takes down the audio control's caution. */
  pickAudio: (pick: AudioPick) => void
  /** Cautions on the subtitles control, in the words given, that the viewer's latest switch failed. */
  failSubtitleSwitch: (message: string) => void
  /** Takes down the failed switch's caution once a stream plays the subtitles it was about. */
  takeDownSubtitleSwitchCaution: () => void
  /** Cautions on the subtitles control that the file of the chosen track failed to load. */
  failSubtitleDelivery: () => void
  /** Takes down the failed delivery's caution once a file of the chosen subtitles loads. */
  takeDownSubtitleDeliveryCaution: () => void
  /** Cautions on the subtitles control, in the words given, that the list of tracks did not update. */
  failSubtitleAnnouncement: (message: string) => void
  /** Takes down the failed announcement's caution once an announcement or a read brings the tracks. */
  takeDownSubtitleAnnouncementCaution: () => void
  /** Hears the viewer pick any subtitles, Off included, which takes down the subtitles caution. */
  pickSubtitles: () => void
  /** Shows a text of the caller's own over the video, about what no control's caution covers. */
  showNotice: (text: string) => void
}

// What failed about the subtitles: each failure's caution stands until that failure is over.
type SubtitlesFailure = 'switch' | 'delivery' | 'announcement'

interface SubtitlesCaution {
  failure: SubtitlesFailure
  message: string
}

interface ViewingCautions {
  viewing: object
  marks: QualityMarks
  cautions: PlaybackCautions
  announcement: CautionAnnouncement | null
  pickedAudioPlays: boolean
  /** The subtitles failures that stand, the latest last, whose message the caution shows. */
  subtitles: readonly SubtitlesCaution[]
}

function startViewing(viewing: object): ViewingCautions {
  return {
    viewing,
    marks: new Map(),
    cautions: {},
    announcement: null,
    pickedAudioPlays: false,
    subtitles: [],
  }
}

// Every change but the Dolby Vision copy and the lost HDR plays a converted version, including a
// change the server adds after this client. A choice that showed HDR during the playback session
// could not stay in HDR; one that never did could not play in it.
function fallbackOf(
  { requested, playing, formatChange }: QualityChoices,
  shownHdr: boolean,
): Fallback | undefined {
  switch (formatChange) {
    case null:
      return undefined
    case 'DOLBY_VISION_STRIPPED':
      return 'dolby-vision-stripped'
    case 'AUDIO_TRACK_SWITCHED':
      return 'audio-track-switched'
    case 'SUBTITLE_TRACK_SWITCHED':
      return 'subtitle-track-switched'
    case 'HDR_NOT_KEPT':
      return hdrFallback(playing, shownHdr)
    default:
      return playing === requested ? 'converted' : 'changed-to-auto'
  }
}

function hdrFallback(playing: VideoQuality, shownHdr: boolean): Fallback {
  if (playing === 'AUTO') {
    return 'auto-hdr-not-kept'
  }
  return shownHdr ? 'hdr-not-kept' : 'hdr-not-played'
}

// The requested choice keeps a mark while its output differs, and loses it once it plays the
// output it asked for. Each change replaces the explanation the choice had.
function markFallback(
  marks: QualityMarks,
  requested: VideoQuality,
  explanation: string | undefined,
): QualityMarks {
  const next = new Map(marks)
  if (!explanation) {
    next.delete(requested)
    return next
  }
  next.set(requested, explanation)
  return next
}

// A caution that appears, or whose message changes, is announced; one that stays as it is is not.
function withCautions(state: ViewingCautions, cautions: PlaybackCautions): ViewingCautions {
  const appeared = [
    [state.cautions.quality?.message, cautions.quality?.message],
    [state.cautions.audio, cautions.audio],
    [state.cautions.subtitles, cautions.subtitles],
  ].findLast(([before, after]) => after !== undefined && after !== before)?.[1]
  if (!appeared) {
    return { ...state, cautions }
  }
  const serial = (state.announcement?.serial ?? 0) + 1
  return { ...state, cautions, announcement: { text: appeared, serial } }
}

interface ShownOutput {
  requested: VideoQuality
  /** Why the output differs from the requested choice, when a format change says. */
  explanation: string | undefined
  /** The caution of a refused range change, which the requested choice plays on after. */
  refusal: string | undefined
}

// The output that a stream shows sets the quality caution and the requested choice's mark. A format
// change explains what plays before a refused range change does, and the refusal marks no row.
function afterOutputShown(
  state: ViewingCautions,
  { requested, explanation, refusal }: ShownOutput,
): ViewingCautions {
  const message = explanation ?? refusal
  let quality: QualityCaution | undefined
  if (message) {
    quality = { message, choice: requested }
  }
  return {
    ...withCautions(state, { ...state.cautions, quality }),
    marks: markFallback(state.marks, requested, explanation),
  }
}

// The refusal answers a pick of another track. The server answers it after a while, so the viewer
// may since have picked the track that plays, which leaves nothing to caution about.
function afterAudioSwitchFailed(state: ViewingCautions, message: string): ViewingCautions {
  if (state.pickedAudioPlays) {
    return state
  }
  return withCautions(state, { ...state.cautions, audio: message })
}

// The subtitles control carries the caution of the failure that came last among those that stand.
function withSubtitlesFailures(
  state: ViewingCautions,
  subtitles: readonly SubtitlesCaution[],
): ViewingCautions {
  return {
    ...withCautions(state, { ...state.cautions, subtitles: subtitles.at(-1)?.message }),
    subtitles,
  }
}

function afterSubtitlesFailed(state: ViewingCautions, failed: SubtitlesCaution): ViewingCautions {
  const others = state.subtitles.filter(({ failure }) => failure !== failed.failure)
  return withSubtitlesFailures(state, [...others, failed])
}

// A failure that is over takes down only its own caution, and leaves the state as it was otherwise.
function afterSubtitlesFailureOver(
  state: ViewingCautions,
  over: SubtitlesFailure,
): ViewingCautions {
  if (!state.subtitles.some(({ failure }) => failure === over)) {
    return state
  }
  return withSubtitlesFailures(
    state,
    state.subtitles.filter(({ failure }) => failure !== over),
  )
}

function standingAnnouncement({
  announcement,
  cautions,
}: ViewingCautions): CautionAnnouncement | null {
  const standing = [cautions.quality?.message, cautions.audio, cautions.subtitles]
  return announcement && standing.includes(announcement.text) ? announcement : null
}

/**
 * The cautions on the player's controls, and the marks they leave in the quality menu, during a
 * viewing. Pass a new `viewing` object once the viewer leaves the media title: it starts without
 * cautions or marks.
 */
export function usePlaybackFallbacks(viewing: object): PlaybackFallbacks {
  const [state, setState] = useState(() => startViewing(viewing))
  const current = state.viewing === viewing ? state : startViewing(viewing)
  const [notice, setNotice] = useState<PlaybackFallbacks['notice']>(null)

  const showNotice = useCallback((text: string) => {
    setNotice((shown) => ({ text, serial: (shown?.serial ?? 0) + 1 }))
  }, [])

  useEffect(() => {
    if (!notice) {
      return undefined
    }
    const timer = setTimeout(() => setNotice(null), NOTICE_DURATION_MS)
    return () => clearTimeout(timer)
  }, [notice])

  const update = useCallback(
    (change: (state: ViewingCautions) => ViewingCautions) =>
      setState((latest) => change(latest.viewing === viewing ? latest : startViewing(viewing))),
    [viewing],
  )

  const followPlaybackSession = useCallback(
    (rangeKept?: DynamicRangeChoice) => {
      setNotice(null)
      update((latest) => withCautions(latest, { ...latest.cautions, quality: undefined }))
      let shownHdr = false
      return (qualities: QualityChoices) => {
        const fallback = fallbackOf(qualities, shownHdr)
        shownHdr ||= qualities.videoRange !== 'SDR'
        update((latest) =>
          afterOutputShown(latest, {
            requested: qualities.requested,
            explanation: fallback && EXPLANATIONS[fallback],
            refusal: rangeKept && RANGE_KEPT[rangeKept],
          }),
        )
      }
    },
    [update],
  )

  const failAudioSwitch = useCallback(
    (message: string) => update((state) => afterAudioSwitchFailed(state, message)),
    [update],
  )

  const takeDownAudioCaution = useCallback(
    () => update((state) => withCautions(state, { ...state.cautions, audio: undefined })),
    [update],
  )

  const pickAudio = useCallback(
    ({ playing }: AudioPick) =>
      update((latest) => ({
        ...withCautions(latest, { ...latest.cautions, audio: undefined }),
        pickedAudioPlays: playing,
      })),
    [update],
  )

  const failSubtitleSwitch = useCallback(
    (message: string) =>
      update((state) => afterSubtitlesFailed(state, { failure: 'switch', message })),
    [update],
  )

  const takeDownSubtitleSwitchCaution = useCallback(
    () => update((state) => afterSubtitlesFailureOver(state, 'switch')),
    [update],
  )

  const failSubtitleDelivery = useCallback(
    () =>
      update((state) =>
        afterSubtitlesFailed(state, { failure: 'delivery', message: SUBTITLES_NOT_LOADED }),
      ),
    [update],
  )

  const takeDownSubtitleDeliveryCaution = useCallback(
    () => update((state) => afterSubtitlesFailureOver(state, 'delivery')),
    [update],
  )

  const failSubtitleAnnouncement = useCallback(
    (message: string) =>
      update((state) => afterSubtitlesFailed(state, { failure: 'announcement', message })),
    [update],
  )

  const takeDownSubtitleAnnouncementCaution = useCallback(
    () => update((state) => afterSubtitlesFailureOver(state, 'announcement')),
    [update],
  )

  const pickSubtitles = useCallback(
    () =>
      update((state) => (state.subtitles.length > 0 ? withSubtitlesFailures(state, []) : state)),
    [update],
  )

  return {
    notice,
    marks: current.marks,
    cautions: current.cautions,
    announcement: standingAnnouncement(current),
    followPlaybackSession,
    failAudioSwitch,
    takeDownAudioCaution,
    pickAudio,
    failSubtitleSwitch,
    takeDownSubtitleSwitchCaution,
    failSubtitleDelivery,
    takeDownSubtitleDeliveryCaution,
    failSubtitleAnnouncement,
    takeDownSubtitleAnnouncementCaution,
    pickSubtitles,
    showNotice,
  }
}
