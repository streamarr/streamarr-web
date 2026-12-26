import { useApolloClient, useMutation } from '@apollo/client/react'
import { useRouter } from '@tanstack/react-router'
import { Alert, Button, VisuallyHidden } from '@mantine/core'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  CreatePlaybackSessionDocument,
  type Language,
  type VideoQuality,
} from '../graphql/generated/graphql'
import { languageOfTrack } from '../languages/languages'
import { DetailBackButton } from '../media/DetailBack'
import focusStyles from '../styles/focus.module.css'
import { followPlaybackChanges } from './playbackChanges'
import { BufferingRing } from './BufferingRing'
import { PlaybackData, type PlaybackDataScreen, type PlaybackDataStream } from './PlaybackData'
import { declarePlaybackCapabilities, type PlaybackPlatform } from './playbackCapabilities'
import styles from './Player.module.css'
import {
  type ChosenTrack,
  PlayerControls,
  type PickerKind,
  type PlayerTitle,
  pickerOpens,
} from './PlayerControls'
import {
  type PlayerPlayback,
  type ReplacementOutcome,
  type ResumePoint,
  startPlayerPlayback,
  type SourcePhase,
} from './playerPlayback'
import { useControlsReach } from './useControlsReach'
import { hdrChoiceFor, hdrControlFor, type PlayingRanges } from './hdrControl'
import type { DynamicRangeChoice } from './hlsVideoPreference'
import { useIdle } from './useIdle'
import { useLanguageSwitchReport } from './useLanguageSwitchReport'
import { usePlaybackFallbacks } from './usePlaybackFallbacks'
import {
  declaredLayerFormats,
  type PlayerSubtitle,
  playerSubtitles,
  type SessionSubtitles,
  type SubtitleLayer,
} from './subtitleLayer'
import { SubtitleLayerView } from './SubtitleLayerView'
import {
  type ImageSubtitleTrack,
  type PickedRendition,
  type ServedSubtitleTrack,
  type SubtitleChoice,
  type SubtitleSelection,
  subtitleSelection,
} from './subtitleSelection'
import type { StreamTracks } from './trackSources'
import { useStreamTracks } from './useStreamTracks'
import { usePlayerSubtitleMode } from './usePlayerSubtitleMode'
import type { PlayableMediaTitle } from './usePlayerTitle'
import type { ExtractedSubtitleTrack } from './subtitleExtraction'
import { useExtractedSubtitles } from './useExtractedSubtitles'
import { useVideoState } from './useVideoState'

const STARTING: SourcePhase = { at: 'starting' }

// Every pick and every Retry is a new object, so each starts a new playback session, even for the
// same quality: picking Original again after it changed to Auto starts it afresh.
interface ChoiceRequest {
  start: PlaybackStart
  quality: VideoQuality
  /** The viewer's HDR choice, which only a fixed quality takes. */
  dynamicRange?: DynamicRangeChoice
  resumeFrom?: ResumePoint
  /**
   * An HDR toggle's change of range: `asked` goes back to the range that played when the server
   * refuses it, and `refused` is that range going on, with a caution.
   */
  rangeChange?: 'asked' | 'refused'
}

// The audio language that plays from a start, which every later playback session of that start asks
// for: the server puts the client's choice before the title's override (ADR 0043), so a switch that
// is still storing, or whose store failed, stands across a quality pick, a Retry or a page restored.
interface PlayingAudio {
  start: PlaybackStart
  language: Language | undefined
}

// Where the player was asked to start: a pick holds only until the player is asked to start anew.
interface PlaybackStart {
  mediaFileId: string
  startPositionSeconds?: number
}

// The viewer's subtitle choice from a start, which every later stream session of that start turns on
// again: one that replaces a refused stream, a quality pick, a Retry or a page restored.
interface PickedSubtitles {
  start: PlaybackStart
  choice: SubtitleChoice
  /** The language code of the audio that played at the pick. */
  audioLanguage?: string
  /** The position of the extracted track picked, which the stream session may not list yet. */
  trackPosition?: number
}

const UNPICKED: SubtitleChoice = { kind: 'unpicked' }
const NO_IMAGE_TRACKS: readonly ImageSubtitleTrack[] = []
const NO_SERVED_TRACKS: readonly ServedSubtitleTrack[] = []

const NO_SUBTITLES: SessionSubtitles = { subtitleTracks: [], fonts: [] }
const NO_LAYER_FORMATS: SubtitleLayer['formats'] = []

// A source phase with the start whose playback reported it, so a stream attached from an earlier
// start is never taken for the current start's.
interface ReportedPhase {
  start: PlaybackStart
  phase: SourcePhase
}

function playingAudio({ audio }: StreamTracks) {
  return audio.options.find((option) => option.id === audio.selected)
}

function audioLanguageFrom(
  playing: PlayingAudio | null,
  start: PlaybackStart,
): Language | undefined {
  if (playing?.start !== start) {
    return undefined
  }
  return playing.language
}

function subtitleChoiceFrom(picked: PickedSubtitles | null, start: PlaybackStart): SubtitleChoice {
  return picked?.start === start ? picked.choice : UNPICKED
}

// The text track behind a picked rendition, which a stream session lists by the rendition's NAME.
function servedTrackPosition(
  choice: SubtitleChoice,
  tracks: readonly ServedSubtitleTrack[],
): number | null {
  if (choice.kind !== 'rendition') return null
  return tracks.find(({ name }) => name === choice.rendition.name)?.position ?? null
}

function pickedTrackPosition(
  picked: PickedSubtitles | null,
  start: PlaybackStart,
  tracks: readonly ServedSubtitleTrack[],
): number | null {
  const choice = subtitleChoiceFrom(picked, start)
  if (choice.kind === 'image') return choice.track.position
  if (choice.kind !== 'rendition') return null
  return picked?.trackPosition ?? servedTrackPosition(choice, tracks)
}

// A forced track that turns on by itself, a rendition or a burned-in image track, leaves the
// viewer's choice of Off, or of nothing yet, marked.
function showsForcedSubtitles(choice: SubtitleChoice): boolean {
  return choice.kind === 'off' || choice.kind === 'unpicked'
}

// The image track that a stream session burns in is the choice it plays, which the server may have
// made itself, and a stream session that burns in none plays no image track.
function followBurnedInTrack(
  picked: PickedSubtitles | null,
  burnedIn: ImageSubtitleTrack | undefined,
  start: PlaybackStart,
): PickedSubtitles | null {
  const choice = subtitleChoiceFrom(picked, start)
  if (!burnedIn) return choice.kind === 'image' ? null : picked
  if (choice.kind === 'image' && choice.track.position === burnedIn.position) return picked
  if (burnedIn.forced && showsForcedSubtitles(choice)) return picked
  return { start, choice: { kind: 'image', track: burnedIn } }
}

// The element can show a rendition by itself, from its own controls, and the picker marks that one.
function markedSubtitles(
  selection: SubtitleSelection,
  { subtitles }: StreamTracks,
  shownRendition: number | null,
): number | null {
  return subtitles.selected === shownRendition ? selection.marked : subtitles.selected
}

function showingOf(offered: readonly PlayerSubtitle[], id: number | null) {
  return offered.find(({ option }) => option.id === id)?.showing
}

// The rendition that shows the subtitle `id`: none for Off, and none while the layer draws it.
function shownRenditionOf(offered: readonly PlayerSubtitle[], id: number | null): number | null {
  const showing = showingOf(offered, id)
  return showing?.by === 'rendition' ? showing.rendition : null
}

// A rendition that the element shows by itself, from its own controls, takes the layer's place.
function drawnDocumentOf(
  offered: readonly PlayerSubtitle[],
  selection: SubtitleSelection,
  { subtitles }: StreamTracks,
): string | null {
  const showing = showingOf(offered, selection.shown)
  if (showing?.by !== 'layer' || subtitles.selected !== null) {
    return null
  }
  return showing.documentUrl
}

// Off again, or the rendition already marked, picked or started. Off marked by the forced rule is
// no pick yet.
function repeatsChoice(
  current: SubtitleChoice,
  picked: number | null,
  selection: SubtitleSelection,
): boolean {
  if (picked === null) {
    return current.kind === 'off'
  }
  return selection.marked === picked
}

type PickedChoice = Extract<SubtitleChoice, { kind: 'off' | 'rendition' }>

// What a forced rendition stores follows the audio that plays, so a forced pick again under other
// audio than the earlier pick is no repeat.
function forcedUnderOtherAudio(
  picked: PickedChoice,
  earlier: PickedSubtitles | null,
  { start, audioLanguage }: { start: PlaybackStart; audioLanguage: string | undefined },
): boolean {
  return (
    picked.kind === 'rendition' &&
    picked.rendition.forced &&
    earlier?.start === start &&
    languageOfTrack(earlier.audioLanguage) !== languageOfTrack(audioLanguage)
  )
}

function pickedChoiceOf(id: number | null, { subtitles }: StreamTracks): PickedChoice | undefined {
  if (id === null) {
    return { kind: 'off' }
  }
  const rendition = subtitles.options.find((option) => option.id === id)
  return rendition && { kind: 'rendition', rendition }
}

function picksAgain(current: SubtitleChoice, picked: PickedRendition): boolean {
  return (
    current.kind === 'rendition' &&
    current.rendition.name === picked.name &&
    current.rendition.language === picked.language &&
    current.rendition.forced === picked.forced
  )
}

function chosenSubtitles(picked: PickedChoice, audioLanguage: string | undefined): ChosenTrack {
  if (picked.kind === 'off') {
    return { kind: 'subtitles-off' }
  }
  const { language, forced } = picked.rendition
  return { kind: 'subtitles', language, forced, audioLanguage }
}

function startingChoice(start: PlaybackStart): ChoiceRequest {
  return { start, quality: 'AUTO' }
}

// Any range is better than no video, so when the server refuses the range the toggle asked for, the
// range that played before goes on in the same quality, where the refused playback would resume.
function rangeThatPlayed(asked: ChoiceRequest, resumeFrom: ResumePoint): ChoiceRequest {
  return {
    ...asked,
    dynamicRange: asked.dynamicRange === 'SDR' ? 'HDR' : 'SDR',
    resumeFrom,
    rangeChange: 'refused',
  }
}

function playingRanges(phase: Extract<SourcePhase, { at: 'attached' }>): PlayingRanges {
  return {
    choice: phase.qualities.playing,
    source: phase.sourceRange,
    output: phase.qualities.videoRange,
    declaresHdr: phase.declaresHdr,
  }
}

export function Player({
  mediaFileId,
  startPositionSeconds,
  title,
  mediaTitle,
  playbackPlatform,
  subtitleLayer,
}: Readonly<{
  mediaFileId: string
  startPositionSeconds?: number
  title?: PlayerTitle
  /** The episode or movie playing, which keeps the viewer's audio and subtitle switches. */
  mediaTitle?: PlayableMediaTitle
  /** Binds the browser facts the capability declaration is built from to the playing element. */
  playbackPlatform: (video: HTMLVideoElement) => PlaybackPlatform
  /** Draws the subtitles in the formats it lists; without one, each shows as its WebVTT rendition. */
  subtitleLayer?: SubtitleLayer
}>) {
  const playerRef = useRef<HTMLElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const controlsRef = useRef<HTMLDivElement>(null)
  const backRef = useRef<HTMLDivElement>(null)
  const playbackRef = useRef<PlayerPlayback>(null)
  const [createPlaybackSession] = useMutation(CreatePlaybackSessionDocument, {
    fetchPolicy: 'no-cache',
  })
  const client = useApolloClient()
  const { subscriptions } = useRouter().options.context
  const [reported, setReported] = useState<ReportedPhase | null>(null)
  const [choice, setChoice] = useState(() => startingChoice({ mediaFileId, startPositionSeconds }))
  // Another media title, or a new start position, starts in Auto from that start.
  if (
    choice.start.mediaFileId !== mediaFileId ||
    choice.start.startPositionSeconds !== startPositionSeconds
  ) {
    setChoice(startingChoice({ mediaFileId, startPositionSeconds }))
  }
  const sourcePhase = reported?.start === choice.start ? reported.phase : STARTING
  // The choice whose playback has shown a frame, which Retry no longer resumes where it was picked.
  const playedChoice = useRef<ChoiceRequest>(null)
  // The start whose playback ended with no stream attached: the viewer goes on only from the top.
  const endedStart = useRef<PlaybackStart>(null)
  const {
    marks,
    cautions,
    announcement,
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
  } = usePlaybackFallbacks(choice.start)
  const [picker, setPicker] = useState<PickerKind | null>(null)
  // The screen as the browser reported it when the viewer opened playback data; null while closed.
  const [playbackDataScreen, setPlaybackDataScreen] = useState<PlaybackDataScreen | null>(null)
  const tracks = sourcePhase.at === 'attached' ? sourcePhase.tracks : null
  const qualities = sourcePhase.at === 'attached' ? sourcePhase.qualities : null
  const startingSubtitles =
    sourcePhase.at === 'attached' ? sourcePhase.startingSubtitleRendition : null
  const imageTracks =
    sourcePhase.at === 'attached' ? sourcePhase.imageSubtitleTracks : NO_IMAGE_TRACKS
  const ranges = sourcePhase.at === 'attached' ? playingRanges(sourcePhase) : null
  const quality = {
    offered: qualities?.offered ?? [],
    selected: qualities?.playing ?? choice.quality,
    marks,
    caution: cautions.quality,
    hdr: ranges ? hdrControlFor(ranges) : undefined,
  }
  const streamTracks = useStreamTracks(tracks)
  const sessionSubtitles = sourcePhase.at === 'attached' ? sourcePhase.subtitles : NO_SUBTITLES
  const offeredSubtitles = playerSubtitles({
    renditions: streamTracks.subtitles.options,
    tracks: sessionSubtitles.subtitleTracks,
    layerFormats: subtitleLayer?.formats ?? NO_LAYER_FORMATS,
  })
  // The stream's tracks with every subtitle the player offers, which keep the renditions' ids.
  const offeredTracks: StreamTracks = {
    audio: streamTracks.audio,
    subtitles: {
      options: offeredSubtitles.map(({ option }) => option),
      selected: streamTracks.subtitles.selected,
    },
  }
  const playingAudioLanguage = useRef<PlayingAudio>(null)
  useEffect(() => {
    const playing = playingAudio(streamTracks)
    if (playing) {
      playingAudioLanguage.current = {
        start: choice.start,
        language: languageOfTrack(playing.language),
      }
    }
  }, [streamTracks, choice.start])
  const reportTrackChosen = useLanguageSwitchReport(mediaTitle)
  const subtitleMode = usePlayerSubtitleMode(mediaTitle)
  const [pickedSubtitles, setPickedSubtitles] = useState<PickedSubtitles | null>(null)
  // A playback session started in this one's place draws the picked image track from its start.
  const latestPickedSubtitles = useRef<PickedSubtitles>(null)
  useEffect(() => {
    latestPickedSubtitles.current = pickedSubtitles
  }, [pickedSubtitles])
  // The pick that the stream session plays, to which a refused switch returns the choice.
  const playedPick = useRef<PickedSubtitles>(null)
  // The failed subtitle switch whose caution stands in this viewing, which a later playback session
  // takes down once it plays the switch's track.
  const failedSubtitleSwitch = useRef<{ start: PlaybackStart; trackPosition: number | null }>(null)
  const burnedInTrack = useRef<ImageSubtitleTrack>(undefined)
  const servedTracks = useRef<readonly ServedSubtitleTrack[]>(NO_SERVED_TRACKS)
  const imageSwitchesUnderWay = useRef(0)
  // The image track that the latest subtitles pick asked a switch to.
  const latestImageSwitch = useRef<number>(null)
  const subtitlesFor = (viewerChoice: SubtitleChoice) =>
    subtitleSelection({
      renditions: offeredTracks.subtitles.options,
      mode: subtitleMode,
      audioLanguage: playingAudio(streamTracks)?.language,
      choice: viewerChoice,
      startingRendition: startingSubtitles,
    })
  const subtitleChoice = subtitleChoiceFrom(pickedSubtitles, choice.start)
  const subtitles = subtitlesFor(subtitleChoice)
  const shownRendition = shownRenditionOf(offeredSubtitles, subtitles.shown)
  const drawnDocument = drawnDocumentOf(offeredSubtitles, subtitles, streamTracks)
  // The document that the layer last read, and the read of the drawn document that a pick asked for.
  const loadedDocument = useRef<string>(null)
  const [documentAttempt, setDocumentAttempt] = useState(0)
  // The layer reads the document again whenever it starts drawing it, so an earlier load is past.
  useEffect(() => {
    loadedDocument.current = null
  }, [drawnDocument])
  // Before paint: hls.js reports the switch at once, so the picker never marks the rendition it ends.
  useLayoutEffect(() => {
    tracks?.selectSubtitles(shownRendition)
  }, [tracks, shownRendition])
  const videoState = useVideoState(videoRef)
  const extracted = useExtractedSubtitles({
    streamSessionId: sourcePhase.at === 'attached' ? sourcePhase.streamSessionId : null,
    choice: subtitleChoice,
    playback: playbackRef,
    onAnnouncementFailed: failSubtitleAnnouncement,
    onTracksRead: takeDownSubtitleAnnouncementCaution,
  })
  const openPicker =
    picker !== null &&
    pickerOpens(picker, {
      ...offeredTracks,
      qualities: quality.offered,
      extractedSubtitles: extracted.tracks,
      imageSubtitles: imageTracks,
      cautions,
    })
      ? picker
      : null
  // A picker that loses its choices, or its stream with them, closes rather than reopen later.
  if (picker !== openPicker) {
    setPicker(null)
  }
  // Playback data sits above the controls and takes taps, so the controls stay while it shows.
  const controlsHeld =
    videoState.paused ||
    sourcePhase.at === 'failed' ||
    openPicker !== null ||
    playbackDataScreen !== null
  const idle = useIdle(controlsHeld, [controlsRef, backRef])
  const controlsReach = useControlsReach({
    playerRef,
    controlsRef,
    watching: playbackDataScreen !== null,
  })

  useEffect(() => {
    const video = videoRef.current
    if (!video) {
      return undefined
    }
    // The menu follows what an attached stream session burns in, unless a newer pick is on its way.
    const reportSourcePhase = (phase: SourcePhase) => {
      setReported({ start: choice.start, phase })
      if (phase.at === 'ended') endedStart.current = choice.start
      if (phase.at !== 'attached') return
      servedTracks.current = phase.subtitles.subtitleTracks
      burnedInTrack.current = phase.imageSubtitleTracks.find(
        ({ position }) => position === phase.burnedInSubtitleTrackPosition,
      )
      const played = playedPick.current
      const followed = followBurnedInTrack(played, burnedInTrack.current, choice.start)
      playedPick.current = followed
      setPickedSubtitles((current) => (current === played ? followed : current))
    }
    reportSourcePhase(STARTING)
    const followOutput = followPlaybackSession(
      choice.rangeChange === 'refused' ? choice.dynamicRange : undefined,
    )

    const playback = startPlayerPlayback({
      video,
      client,
      declareCapabilities: async () => ({
        ...(await declarePlaybackCapabilities(playbackPlatform(video))),
        subtitleLayerFormats: declaredLayerFormats(subtitleLayer),
      }),
      createPlaybackSession: ({ capabilities, startPositionSeconds }) => {
        playedPick.current = latestPickedSubtitles.current
        const playbackSessionId = crypto.randomUUID()
        return createPlaybackSession({
          context: { playbackSessionId },
          variables: {
            input: {
              playbackSessionId,
              mediaFileId,
              capabilities,
              startPositionSeconds,
              subtitleTrackPosition:
                pickedTrackPosition(playedPick.current, choice.start, servedTracks.current) ??
                undefined,
              options: {
                quality: choice.quality,
                dynamicRange: choice.dynamicRange,
                audioLanguage: audioLanguageFrom(playingAudioLanguage.current, choice.start),
              },
            },
          },
        })
      },
      startPositionSeconds,
      dynamicRange: choice.dynamicRange ?? 'HDR',
      resumeFrom: choice.resumeFrom,
      onSourcePhase: reportSourcePhase,
      onOutputShown: (qualities) => {
        playedChoice.current = choice
        followOutput(qualities)
      },
      onAudioSwitchFailed: failAudioSwitch,
      onFailedAudioSwitchPlays: takeDownAudioCaution,
      onSubtitleSwitchFailed: ({ message, trackPosition }) => {
        failedSubtitleSwitch.current = { start: choice.start, trackPosition }
        failSubtitleSwitch(message)
      },
      onFailedSubtitleSwitchPlays: () => {
        failedSubtitleSwitch.current = null
        takeDownSubtitleSwitchCaution()
      },
      failedSubtitleSwitch: () => {
        const failed = failedSubtitleSwitch.current
        return failed?.start === choice.start ? failed : null
      },
      onSubtitleRenditionFailed: failSubtitleDelivery,
      onSubtitleRenditionLoaded: takeDownSubtitleDeliveryCaution,
      followChanges: (listener) =>
        followPlaybackChanges({
          ...listener,
          client,
          subscriptions,
          window,
          document,
          followSubtitleExtraction: extracted.follow,
        }),
      onRefused:
        choice.rangeChange === 'asked'
          ? (resumeFrom) => setChoice(rangeThatPlayed(choice, resumeFrom))
          : undefined,
    })
    playbackRef.current = playback
    return playback.stop
  }, [
    mediaFileId,
    startPositionSeconds,
    createPlaybackSession,
    client,
    playbackPlatform,
    choice,
    followPlaybackSession,
    failAudioSwitch,
    takeDownAudioCaution,
    failSubtitleSwitch,
    takeDownSubtitleSwitchCaution,
    failSubtitleDelivery,
    takeDownSubtitleDeliveryCaution,
    subscriptions,
    extracted.follow,
    subtitleLayer,
  ])

  function chooseQuality(picked: VideoQuality) {
    const playback = playbackRef.current
    if (!playback || picked === quality.selected) {
      return
    }
    setChoice({
      start: choice.start,
      quality: picked,
      dynamicRange: hdrChoiceFor(picked, ranges),
      resumeFrom: playback.resumePoint(),
    })
  }

  // The toggle asks for the other range in the fixed quality that plays.
  function toggleHdr() {
    const playback = playbackRef.current
    const { hdr } = quality
    if (!playback || !hdr || hdr.unavailable) {
      return
    }
    setChoice({
      start: choice.start,
      quality: quality.selected,
      dynamicRange: hdr.on ? 'SDR' : 'HDR',
      resumeFrom: playback.resumePoint(),
      rangeChange: 'asked',
    })
  }

  // A pick applies at once, a repeat too, since the element may have left it from its own controls.
  // Every pick becomes the viewer's choice for the start; only a new one is stored.
  function chooseSubtitles(id: number | null) {
    const picked = pickedChoiceOf(id, offeredTracks)
    if (!picked) {
      return
    }
    pickAnySubtitles()
    latestImageSwitch.current = null
    readTheDrawnDocumentAgainUnlessLoaded()
    const audioLanguage = playingAudio(streamTracks)?.language
    tracks?.selectSubtitles(shownRenditionOf(offeredSubtitles, subtitlesFor(picked).shown))
    playbackRef.current?.withdrawSubtitleSwitches()
    const pick = { start: choice.start, choice: picked, audioLanguage }
    setPickedSubtitles(pick)
    playWithoutAnImageTrack(pick, id)
    if (
      repeatsChoice(subtitleChoice, id, subtitles) &&
      !forcedUnderOtherAudio(picked, pickedSubtitles, { start: choice.start, audioLanguage })
    ) {
      return
    }
    reportTrackChosen(chosenSubtitles(picked, audioLanguage))
  }

  // Any subtitles pick answers the failed switch, so no later playback session takes its caution on.
  function pickAnySubtitles() {
    failedSubtitleSwitch.current = null
    pickSubtitles()
  }

  // A pick reads the drawn document again after it failed, or while it is still loading, so a
  // failure of the read before the pick is no longer the viewer's. A loaded document draws on.
  function readTheDrawnDocumentAgainUnlessLoaded() {
    if (drawnDocument === null || loadedDocument.current === drawnDocument) return
    setDocumentAttempt((attempt) => attempt + 1)
  }

  function documentLoaded(documentUrl: string) {
    loadedDocument.current = documentUrl
    takeDownSubtitleDeliveryCaution()
  }

  // The pick is the viewer's choice at once, so whichever stream session lists it shows it. As with
  // a rendition, a forced track picked again under other audio is stored again.
  function chooseExtractedSubtitles(track: ExtractedSubtitleTrack) {
    pickAnySubtitles()
    latestImageSwitch.current = null
    const { name, language, forced } = track
    const picked: PickedChoice = {
      kind: 'rendition',
      rendition: { name, label: name, language, forced },
    }
    const audioLanguage = playingAudio(streamTracks)?.language
    const pick = {
      start: choice.start,
      choice: picked,
      audioLanguage,
      trackPosition: track.position,
    }
    setPickedSubtitles(pick)
    void extracted.choose(track)?.then((outcome) => settleExtractedPick(pick, outcome))
    if (
      picksAgain(subtitleChoice, picked.rendition) &&
      !forcedUnderOtherAudio(picked, pickedSubtitles, { start: choice.start, audioLanguage })
    ) {
      return
    }
    reportTrackChosen({ kind: 'subtitles', language, forced, audioLanguage })
  }

  function chooseImageSubtitles(track: ImageSubtitleTrack) {
    pickAnySubtitles()
    if (subtitleChoice.kind === 'image' && subtitleChoice.track.position === track.position) {
      // The image track that plays answers an earlier switch's failure. A repeat of the latest
      // switch's pick keeps that switch, whose stream may still fail before its first frame.
      if (latestImageSwitch.current !== track.position) {
        playbackRef.current?.withdrawSubtitleSwitches()
      }
      return
    }
    const audioLanguage = playingAudio(streamTracks)?.language
    const pick = { start: choice.start, choice: { kind: 'image', track } as const, audioLanguage }
    setPickedSubtitles(pick)
    replaceTheStreamSessionFor(pick, track.position)
    latestImageSwitch.current = track.position
    const { language, forced } = track
    reportTrackChosen({ kind: 'subtitles', language: language ?? undefined, forced, audioLanguage })
  }

  // The stream session plays a rendition or Off itself, unless it draws an image track or a switch
  // to one is on its way: only a new stream session stops drawing it. Off asks the server whenever
  // the file holds an image track, since the server may burn in its forced one.
  function playWithoutAnImageTrack(pick: PickedSubtitles, id: number | null) {
    const drawsAnImageTrack =
      subtitleChoice.kind === 'image' ||
      playedPick.current?.choice.kind === 'image' ||
      burnedInTrack.current !== undefined ||
      imageSwitchesUnderWay.current > 0
    const mayBurnInAForcedTrack = pick.choice.kind === 'off' && imageTracks.length > 0
    // The subtitle layer can offer a text track before the audio playlist arrives.
    const position = servedTrackPosition(pick.choice, servedTracks.current)
    const layerPick = offeredSubtitles.some(
      ({ option, showing }) => option.id === id && showing.by === 'layer',
    )
    const keepTextOnAudioChange =
      position !== null &&
      (streamTracks.audio.options.length > 1 || layerPick) &&
      imageTracks.some((track) => track.forced)
    if (!drawsAnImageTrack && !mayBurnInAForcedTrack && !keepTextOnAudioChange) {
      playedPick.current = pick
      return
    }
    replaceTheStreamSessionFor(pick, position)
  }

  // Only a new stream session draws an image track into the video, or stops drawing one. The
  // stream session that plays on after a refusal plays its pick, which becomes the choice again.
  function replaceTheStreamSessionFor(pick: PickedSubtitles, subtitleTrackPosition: number | null) {
    const switching = playbackRef.current?.switchSubtitleTrack({ subtitleTrackPosition })
    if (!switching) return
    const toAnImageTrack = pick.choice.kind === 'image'
    if (toAnImageTrack) imageSwitchesUnderWay.current += 1
    void switching.then((outcome) => {
      if (toAnImageTrack) imageSwitchesUnderWay.current -= 1
      recordPlayed(pick, outcome)
      if (outcome !== 'refused') return
      returnToThePlayedPick(pick)
    })
  }

  function recordPlayed(pick: PickedSubtitles, outcome: ReplacementOutcome) {
    if (outcome !== 'moved' && outcome !== 'kept') return
    const played = followBurnedInTrack(pick, burnedInTrack.current, pick.start)
    playedPick.current = played
    setPickedSubtitles((current) => (current === pick ? played : current))
  }

  // A refused extracted track stays the pick for the next stream session that lists it, unless the
  // stream session draws an image track, which only a new stream session stops drawing.
  function settleExtractedPick(pick: PickedSubtitles, outcome: ReplacementOutcome) {
    recordPlayed(pick, outcome)
    if (outcome !== 'refused' || playedPick.current?.choice.kind !== 'image') return
    returnToThePlayedPick(pick)
  }

  function returnToThePlayedPick(refused: PickedSubtitles) {
    const played = playedPick.current
    setPickedSubtitles((current) => (current === refused ? played : current))
  }

  function seek(seconds: number) {
    playbackRef.current?.seek(seconds)
  }

  const describedStream: PlaybackDataStream | null =
    sourcePhase.at === 'attached'
      ? {
          playbackSessionId: sourcePhase.playbackSessionId,
          streamSessionId: sourcePhase.streamSessionId,
          videoRange: sourcePhase.videoRange,
          requestedChoice: sourcePhase.qualities.requested,
          playingChoice: sourcePhase.qualities.playing,
          sourceContainer: sourcePhase.sourceContainer,
          streamStats: sourcePhase.streamStats,
        }
      : null

  const closePlaybackData = useCallback(() => setPlaybackDataScreen(null), [])

  function togglePlaybackData() {
    const video = videoRef.current
    if (playbackDataScreen || !video) {
      setPlaybackDataScreen(null)
      return
    }
    const { screen, displaysHighDynamicRange, userAgent } = playbackPlatform(video)
    setPlaybackDataScreen({ screen, displaysHighDynamicRange, userAgent })
  }

  // A choice that never played is asked for again from where its playback would resume, playing or
  // paused as the viewer last asked. Once it played, its resume point is long past, so Retry starts
  // where playback first started, or from the top once the viewer started again there.
  function retry() {
    const failed = playbackRef.current?.resumePoint()
    if (playedChoice.current !== choice) {
      setChoice({ ...choice, resumeFrom: failed })
      return
    }
    const { start, quality, dynamicRange } = choice
    const fromTheTop =
      failed && endedStart.current === start ? { ...failed, position: 0 } : undefined
    setChoice({ start, quality, dynamicRange, resumeFrom: fromTheTop })
  }

  return (
    <section
      ref={playerRef}
      aria-label="Player"
      data-color-scheme="dark"
      className={`${styles.player} ${focusStyles.focusRing}`}
      data-idle={idle || undefined}
    >
      <video ref={videoRef} data-testid="player-video" className={styles.video} playsInline />
      <SubtitleLayerView
        videoRef={videoRef}
        layer={subtitleLayer}
        documentUrl={drawnDocument}
        fonts={sessionSubtitles.fonts}
        attempt={documentAttempt}
        onDocumentLoaded={documentLoaded}
        onDocumentFailed={failSubtitleDelivery}
      />
      {videoState.buffering && <BufferingRing />}
      {sourcePhase.at === 'failed' && (
        <Alert className={styles.failure} color="red" role="alert">
          {sourcePhase.message}
          <Button display="block" mt="sm" onClick={retry}>
            Retry playback
          </Button>
        </Alert>
      )}
      <div className={styles.topStart}>
        <div ref={backRef} className={`${styles.back} ${styles.chrome}`}>
          <DetailBackButton />
        </div>
      </div>
      {/* Stays in the page while empty, so each caution's message is announced once, politely. */}
      <VisuallyHidden>
        <output data-testid="caution-announcement">
          {announcement && <span key={announcement.serial}>{announcement.text}</span>}
        </output>
      </VisuallyHidden>
      {playbackDataScreen && (
        <PlaybackData
          videoRef={videoRef}
          stream={describedStream}
          screen={playbackDataScreen}
          controlsReach={controlsReach}
          closesOnEscape={openPicker === null}
          onClose={closePlaybackData}
        />
      )}
      <PlayerControls
        ref={controlsRef}
        className={styles.chrome}
        playerRef={playerRef}
        videoRef={videoRef}
        videoState={videoState}
        onSeek={seek}
        tracks={tracks}
        endedUnattached={sourcePhase.at === 'ended'}
        quality={quality}
        onChooseQuality={chooseQuality}
        onToggleHdr={toggleHdr}
        openPicker={openPicker}
        onOpenPicker={setPicker}
        audioCaution={cautions.audio}
        onAudioPicked={pickAudio}
        onTrackChosen={reportTrackChosen}
        subtitles={{
          options: offeredTracks.subtitles.options,
          selected: markedSubtitles(subtitles, offeredTracks, shownRendition),
        }}
        subtitlesCaution={cautions.subtitles}
        onChooseSubtitles={chooseSubtitles}
        playbackDataShown={playbackDataScreen !== null}
        onTogglePlaybackData={togglePlaybackData}
        title={title}
        extractedSubtitles={extracted.tracks}
        onChooseExtractedSubtitles={chooseExtractedSubtitles}
        imageSubtitles={imageTracks}
        markedImageSubtitles={
          subtitleChoice.kind === 'image' ? subtitleChoice.track.position : null
        }
        onChooseImageSubtitles={chooseImageSubtitles}
      />
    </section>
  )
}
