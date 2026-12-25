import type { ApolloClient, ObservableQuery } from '@apollo/client'
import Hls, {
  LoaderContextType,
  PlaylistLevelType,
  type ErrorData,
  type Level,
  type MediaPlaylist,
  type VideoSelectionOption,
} from 'hls.js'
import {
  type ClientCapabilityDeclarationInput,
  type CreatePlaybackSessionMutation,
  DestroyPlaybackSessionDocument,
  PlaybackSessionDocument,
  type PlaybackSessionFieldsFragment,
  type PlaybackFormatFailure,
  ReportPlaybackFormatFailureDocument,
  ReportStreamSessionTimelineDocument,
  type ReportStreamSessionTimelineMutationVariables,
  SwitchPlaybackAudioTrackDocument,
  type SwitchPlaybackAudioTrackInput,
  SwitchPlaybackSubtitleTrackDocument,
  type SwitchPlaybackSubtitleTrackInput,
  type SourceContainer,
  type VideoRange,
} from '../graphql/generated/graphql'
import { hasErrorCode, requestFailureMessage } from '../graphql/requestErrors'
import { type UserErrorLike, userErrorMessage, userErrorMessageOr } from '../graphql/userErrors'
import { discardWatchedState } from '../media/watchedState'
import { stepDownFromASlowFirstSegment } from './firstSegmentStepDown'
import { hlsPlaybackConfig, loadsSubtitles } from './hlsPlaybackConfig'
import { type DynamicRangeChoice, declaresHdr, hlsVideoPreference } from './hlsVideoPreference'
import { DECLARATION_REFUSAL_TYPENAMES } from './playbackCapabilities'
import { isPlaybackUpdate, type PlaybackListener } from './playbackChanges'
import {
  createRetryPeriod,
  failsDuringRestart,
  RETRY_PERIOD_MS,
  type RetryPeriod,
} from './retryPeriod'
import type { QualityChoices } from './qualityChoices'
import type { SessionSubtitles } from './subtitleLayer'
import type { ImageSubtitleTrack, StartingRendition } from './subtitleSelection'
import {
  createTrackSwitchCaution,
  type TrackSwitch,
  type TrackSwitchCaution,
} from './trackSwitchCaution'
import {
  type FileAudioTrack,
  hlsTrackSource,
  type ListedAudioTrack,
  listedAudioTrackSource,
  nativeTrackSource,
  type RenditionPick,
  renditionOfFileAudioTrack,
  replacementAudioTrackSource,
  type StartingAudioTrack,
  type TrackSource,
} from './trackSources'

// Progress is only worth a round trip once the playhead has moved this far since the last report.
const TIMELINE_REPORT_INTERVAL_SECONDS = 10
const TIMELINE_CLEANUP_TIMEOUT_MS = 10_000
const PLAYBACK_START_TIMEOUT_MS = 30_000
// The server's default target segment duration, for a player that keeps the playlist to itself.
const DEFAULT_SEGMENT_SECONDS = 6
// By the server's defaults, a stall it can still end ends within about 32 s and one segment's
// transfer. hls.js abandons a slow segment request and may ask another variant, restarting the
// server's count, so no request lives to hear the server give up; the player keeps its own limit.
const STALL_LIMIT_MS = 45_000
// The server's code for a timeline report about a stream session that it does not hold.
const STREAM_SESSION_MISSING = 'SESSION_NOT_FOUND'

const PLAYBACK_FAILURE_MESSAGE = "Playback couldn't start. Try again."
const FAILED_ATTEMPT_FALLBACK_MESSAGE = "This video can't be played right now. Try again later."
const AUDIO_SWITCH_LOST = "The server didn't answer, so the audio didn't change."
const SUBTITLE_SWITCH_LOST = "The server didn't answer, so the subtitles didn't change."

type PlaybackState = ReportStreamSessionTimelineMutationVariables['state']
type PlaybackSessionPayload = CreatePlaybackSessionMutation['createPlaybackSession']

export type SourcePhase =
  | { at: 'starting' }
  | { at: 'ended' }
  | {
      at: 'attached'
      tracks: TrackSource
      qualities: QualityChoices
      videoRange: VideoRange
      /** The source's dynamic range, or null while no decision names it. */
      sourceRange: VideoRange | null
      /** Whether the declaration lists an HDR range that the player can show. */
      declaresHdr: boolean
      /** The container of a directly played file; null for HLS. */
      sourceContainer: SourceContainer | null
      /** The full subtitle rendition the stream session starts with; null when it starts none. */
      startingSubtitleRendition: StartingRendition | null
      /** The file's image subtitle tracks, which never become renditions. */
      imageSubtitleTracks: readonly ImageSubtitleTrack[]
      /** The position of the image track that the stream session burns in; null for none. */
      burnedInSubtitleTrackPosition: number | null
      playbackSessionId: string
      streamSessionId: string
      subtitles: SessionSubtitles
      /** Reads what the player reports of the attached stream now. */
      streamStats: () => StreamStats
    }
  | { at: 'failed'; message: string }

/** What the player library reports of the stream that plays. A figure it does not report is absent. */
export interface SourceStats {
  variant?: VariantStats
  /** The player library's estimate of the connection's bandwidth, in bits per second. */
  bandwidthEstimate?: number
  /** The playing variant's video codec string, such as avc1.64001f. */
  videoCodec?: string
  /**
   * Whether the playing variant names a Dolby Vision codec, in CODECS or SUPPLEMENTAL-CODECS;
   * absent while no variant plays.
   */
  dolbyVision?: boolean
  audioCodec?: string
  audioChannels?: number
}

/** The variant that plays, and its place among the stream's variants, largest bitrate first. */
export interface VariantStats {
  height: number
  /** In bits per second. */
  bitrate: number
  /** 1 for the variant with the largest bitrate. */
  step: number
  steps: number
}

/** What the player reports of the stream that plays. */
export interface StreamStats extends SourceStats {
  /** How often playback stalled for media since the playback session started. */
  stalls: number
}

/** Where playback picks up on a new stream: the playhead, and whether it plays on from there. */
export interface ResumePoint {
  position: number
  playing: boolean
}

export interface PlayerPlayback {
  /** Leaves playback: reports the final position and releases the playback session. */
  stop: () => void
  /** Where a playback session started in this one's place should resume. */
  resumePoint: () => ResumePoint
  /**
   * Moves the playhead for the viewer. A running stall limit starts again at once, and the
   * element's seeking event starts the seek's own limit.
   */
  seek: (seconds: number) => void
  /**
   * Replaces the stream session that plays with one that plays a subtitle track, from where the
   * viewer watches. Settles once playback moved to another stream session or played on.
   */
  switchSubtitleTrack: (request: SubtitleTrackSwitch) => Promise<ReplacementOutcome>
  /** Drops the subtitle switches that still wait for a replacement under way. */
  withdrawSubtitleSwitches: () => void
}

/**
 * The subtitle track a switch asks for by its position, null for none, and the stream session whose
 * list offered it. A switch that names no stream session replaces the one that plays when it starts.
 */
export interface SubtitleTrackSwitch {
  streamSessionId?: string
  subtitleTrackPosition: number | null
}

/**
 * Whether a replacement moved playback to another stream session, kept the one that plays, left it
 * playing because the server refused the replacement or the request failed, or never asked.
 */
export type ReplacementOutcome = 'moved' | 'kept' | 'refused' | 'dropped'

type AudioSelection = SwitchPlaybackAudioTrackInput['selection']
type RenditionSelection = Extract<AudioSelection, { renditionName: string }>

// A switch that replaces the stream session, which the server has not answered yet, and the
// failures of the source it replaces that wait for the answer. A stall that outlasted its limit
// counts only while it lasts.
interface PendingReplacement {
  audio: AudioSelection | null
  lostRendition?: 'confirmed'
  recovery?: PlaybackStatusCheck
  formatFailure: PlaybackFormatFailure | null
  failed: boolean
  stalled: boolean
}

// A refusal carries the playback session only when the server replaced the stream session anyway.
// A missing playback session is one that a restarted server instance has not started again.
type ReplacementAnswer =
  | { kind: 'started'; playback: PlaybackSessionFieldsFragment }
  | { kind: 'kept'; playback?: PlaybackSessionFieldsFragment }
  | { kind: 'refused'; message: string; playback?: PlaybackSessionFieldsFragment }
  | { kind: 'lost'; error: unknown }
  | { kind: 'missing'; message: string }

// What a replacement asks the server for, and who hears a refusal. Only an audio track switch
// names an audio track.
interface ReplacementRequest {
  audio: AudioSelection | null
  send: (replaced: ReplacedStreamSession) => Promise<ReplacementAnswer>
  onRefused: (message: string) => void
}

/** A track switch to send, and the caution that hears whether it failed. */
interface TrackSwitchRequest<Track> {
  caution: TrackSwitchCaution<Track>
  trackSwitch: TrackSwitch<Track>
  /** The caution's words for a lost answer that carries no sentence of the server's. */
  lostWords: string
  send: (replaced: ReplacedStreamSession) => Promise<ReplacementAnswer>
}

/** The stream session to replace, and the playback session that holds it. */
interface ReplacedStreamSession {
  playbackSessionId: string
  streamSessionId: string
}

/** What a switch mutation answers: the playback session, or why the server refused the switch. */
interface ReplacementPayload {
  playbackSession?: PlaybackSessionFieldsFragment | null
  userErrors: readonly UserErrorLike[]
}

// A stall's limit, and the status read once the stall outlasts it. A retry period that runs
// governs the stall in place of the limit.
interface Stall {
  timer?: ReturnType<typeof setTimeout>
  controller: AbortController
}

type StallLimitExpiry = (ended: Stall, id: string) => void | Promise<void>

interface PlaybackStatusCheck {
  controller: AbortController
  generation: number
  fatal: boolean
  /** The stream cannot play on: the server answered HTTP 404, or never within the retry period. */
  needsNewSession?: boolean
  reconciled?: boolean
  handover?: { from: string; audio?: AudioSelection | null }
  reading?: Set<() => void>
  settled: Promise<void>
  attached?: { id: string; playback: PlaybackSessionFieldsFragment; plays: Promise<boolean> }
}

function attemptStreamId(attempt: PlaybackSessionFieldsFragment['currentFormatAttempt']) {
  return 'streamSession' in attempt ? attempt.streamSession.id : attempt.streamSessionId
}

/** What the player asks of a new playback session; no start position starts at the beginning. */
interface PlaybackSessionRequest {
  capabilities: ClientCapabilityDeclarationInput
  startPositionSeconds?: number
}

interface PlayerPlaybackOptions {
  video: HTMLVideoElement
  client: ApolloClient
  declareCapabilities: () => Promise<ClientCapabilityDeclarationInput>
  createPlaybackSession: (
    request: PlaybackSessionRequest,
  ) => Promise<{ data?: CreatePlaybackSessionMutation | null }>
  startPositionSeconds?: number
  /**
   * The viewer's HDR choice, which hls.js's video preference follows. hls.js keeps the range it
   * started on, so a changed choice is a new playback.
   */
  dynamicRange: DynamicRangeChoice
  /** Takes the place of the start position when this playback replaces one the viewer was watching. */
  resumeFrom?: ResumePoint
  onSourcePhase: (phase: SourcePhase) => void
  /** Called once each attached stream shows its first frame, with the choices that stream plays. */
  onOutputShown: (qualities: QualityChoices) => void
  /** Hears why the viewer's latest audio pick does not play, in the server's words if any. */
  onAudioSwitchFailed: (message: string) => void
  /** Hears that a stream plays the track of the failed audio switch after all. */
  onFailedAudioSwitchPlays: () => void
  /**
   * Hears why the subtitles of the latest subtitle switch do not show, in the server's words if
   * any, with the position of the track it asked for; null for none.
   */
  onSubtitleSwitchFailed: (failed: { message: string; trackPosition: number | null }) => void
  /** Hears that a stream plays the subtitles of the failed subtitle switch after all. */
  onFailedSubtitleSwitchPlays: () => void
  /** The failed subtitle switch whose caution stands, as each playback session starts; or null. */
  failedSubtitleSwitch: () => { trackPosition: number | null } | null
  /** Hears that the chosen subtitle rendition cannot load, which leaves playback going without it. */
  onSubtitleRenditionFailed: () => void
  /** Hears that a segment of the chosen subtitle rendition loaded. */
  onSubtitleRenditionLoaded: () => void
  followChanges: (listener: PlaybackListener) => () => void
  /**
   * Takes over when the server refuses to start the playback session before any stream showed a
   * frame, with where a playback that replaces it should resume; playback then shows no failure.
   * Otherwise the refusal fails playback with the server's words, as after a replay or a restore.
   */
  onRefused?: (resumeFrom: ResumePoint) => void
}

interface SessionPlayback extends PlayerPlayback {
  leavePage: () => ResumePoint | undefined
}

const pendingCleanups = new WeakMap<ApolloClient, () => Promise<void>>()

// React never unmounts a page the browser unloads or keeps in its back-forward cache, so the page
// lifecycle, not the Player effect, has to end the session when the viewer leaves the page.
export function startPlayerPlayback(options: PlayerPlaybackOptions): PlayerPlayback {
  let { onRefused } = options
  const sessionOptions = (resumeFrom = options.resumeFrom, startedAgain = false) => ({
    ...options,
    resumeFrom,
    startedAgain,
    onRefused,
    onOutputShown: (qualities: QualityChoices) => {
      onRefused = undefined
      options.onOutputShown(qualities)
    },
    onReplay: replay,
  })
  let playback = startSessionPlayback(sessionOptions())
  let left: ResumePoint | undefined
  function replay(resumeFrom: ResumePoint, startedAgain?: boolean) {
    playback.stop()
    options.onSourcePhase({ at: 'starting' })
    playback = startSessionPlayback(sessionOptions(resumeFrom, startedAgain))
  }
  const onPageHide = () => {
    left = playback.leavePage()
  }
  // Only a page restored from the back-forward cache shows again after it was hidden.
  const onPageShow = () => {
    if (!left) {
      return
    }
    const resumeFrom = left
    left = undefined
    options.onSourcePhase({ at: 'starting' })
    playback = startSessionPlayback(sessionOptions(resumeFrom))
  }
  window.addEventListener('pagehide', onPageHide)
  window.addEventListener('pageshow', onPageShow)
  return {
    stop: () => {
      window.removeEventListener('pagehide', onPageHide)
      window.removeEventListener('pageshow', onPageShow)
      playback.stop()
    },
    resumePoint: () => playback.resumePoint(),
    seek: (seconds) => playback.seek(seconds),
    switchSubtitleTrack: (request) => playback.switchSubtitleTrack(request),
    withdrawSubtitleSwitches: () => playback.withdrawSubtitleSwitches(),
  }
}

function startSessionPlayback({
  video,
  client,
  declareCapabilities,
  createPlaybackSession,
  startPositionSeconds,
  onSourcePhase,
  onOutputShown,
  onAudioSwitchFailed,
  onFailedAudioSwitchPlays,
  onSubtitleSwitchFailed,
  onFailedSubtitleSwitchPlays,
  failedSubtitleSwitch,
  onSubtitleRenditionFailed,
  onSubtitleRenditionLoaded,
  followChanges,
  onRefused,
  resumeFrom,
  onReplay,
  startedAgain,
  dynamicRange,
}: PlayerPlaybackOptions & {
  onReplay: (resumeFrom: ResumePoint, startedAgain?: boolean) => void
  /** This playback session replaced one whose stream could not play on. */
  startedAgain: boolean
}): SessionPlayback {
  let source: StreamSource | null = null
  let declaration: ClientCapabilityDeclarationInput = {
    video: [],
    audio: [],
    selectsAudioTrackInDirectPlay: false,
  }
  let cancelled = false
  let pendingReplacement: PendingReplacement | undefined
  let replacementUnderWay: {
    ready: Promise<void>
    fileGeneration?: number
  } = { ready: Promise.resolve() }
  let subtitleSwitchGeneration = 0
  let latestAudioPick: AudioSelection | undefined
  let lastConfirmedAudioGeneration = -1
  let stopWaitingForMovement: (() => void) | undefined
  const queuedAudio = new Set<AudioSelection>()
  let renditions:
    | {
        tracks: TrackSource
        confirmed?: string
        movement?: Promise<boolean>
        restoring?: boolean
        pending: Map<string, RenditionSelection>
      }
    | undefined
  let sessionId: string | null = null
  let playbackSessionId: string | null = null
  let stopFollowing: (() => void) | undefined
  let changes = 0
  const replacedStreams = new Set<string>()
  let preparing: string | undefined
  let sourceGeneration = 0
  let reportingFormat = false
  let statusCheck: PlaybackStatusCheck | undefined
  let startAt = resumeFrom?.position ?? startPositionSeconds
  let resume: ResumePoint | undefined = resumeFrom && { ...resumeFrom }
  let lastReportedPosition = startAt ?? 0
  let lastKnownPosition: number | null = null
  let unacknowledgedEndPosition: number | null = null
  // Where the attached stream's media really ends, when its copy ran short of the advertised end.
  let realEnd: number | null = null
  let endedAtRealEnd = false
  // Where the playhead stopped when playback ended; a viewer's seek after the end moves it away.
  let endedPosition = 0
  // hls.js stops loading after a fatal error, which a stream with a known real end may survive.
  let sourceStopped = false
  let firstFrameShown = false
  let anyFrameShown = false
  // A restarted server instance lacks the playback session until a stream request starts it again.
  let missedPlaybackSession = false
  let missedReport: { id: string; send: (sessionId: string) => Promise<void> } | undefined
  const deliveryWaiters = new Set<(sendAgain: boolean) => void>()
  let firstFrameOfSource: Promise<void> = Promise.resolve()
  let firstFrameDeadline: StartupDeadline | undefined
  let releaseFirstFrameWaiters: (() => void) | null = null
  // A browser can finish a seek before it fires the seek's queued waiting event, so a seek that
  // finished without the media to play on waits until playback resumes.
  let seekUnresumed = false
  // A seek between its seeking and seeked events runs while no media comes, so the stall limit
  // fails it like any stall. hls.js and the browser's own controls seek without the player, so the
  // element's events are the only signal for their seeks.
  let seekUnderwayTo: number | null = null
  // hls.js stops loading after a fatal error, so a failure that ended playback leaves the stream
  // to attach again before it can play.
  let attachedPlayback: PlaybackSessionFieldsFragment | null = null
  // The audio track that a direct-played file played when it failed, for the HLS that follows.
  let fileAudioTrackToKeep: FileAudioTrack | null = null
  const audioCaution = createTrackSwitchCaution<AudioSelection>({
    switched: 'AUDIO',
    streamPlays: attachedStreamPlays,
    delivers: (track) =>
      track.position !== undefined && deliversAudioTrack(attachedPlayback, track.position),
    onFailed: ({ words }) => onAudioSwitchFailed(words),
    onFailedPlays: onFailedAudioSwitchPlays,
  })
  // A subtitle switch asks for a track by its position, or for none. Its caution outlasts the
  // playback session, and a stream of the next one that plays the track takes it down.
  const cautionedSubtitleSwitch = failedSubtitleSwitch()
  const subtitleCaution = createTrackSwitchCaution<number | null>({
    switched: 'SUBTITLE',
    streamPlays: attachedStreamPlays,
    delivers: (position) => deliversSubtitles(attachedPlayback, position),
    cautionedEarlier: cautionedSubtitleSwitch && { track: cautionedSubtitleSwitch.trackPosition },
    onFailed: ({ track, words }) =>
      onSubtitleSwitchFailed({ message: words, trackPosition: track }),
    onFailedPlays: onFailedSubtitleSwitchPlays,
  })
  let stall: Stall | undefined
  let stalls = 0
  let retryPeriod: RetryPeriod | undefined
  let timelineReports = Promise.resolve()
  const reportCancellation = new AbortController()
  const statusCancellation = new AbortController()
  let previousCleanup = pendingCleanups.get(client)
  let cleanupInFlight: Promise<void> | undefined
  let destroyOnLeavingPage: Promise<void> | undefined
  let destroyingOnLeavingPage = false

  async function destroySession(id: string, { keepalive = false } = {}) {
    const controller = new AbortController()
    const deadline = setTimeout(() => controller.abort(), PLAYBACK_START_TIMEOUT_MS)
    const result = await client
      .mutate({
        mutation: DestroyPlaybackSessionDocument,
        variables: { input: { playbackSessionId: id } },
        context: { playbackSessionId: id, fetchOptions: { signal: controller.signal, keepalive } },
      })
      .finally(() => clearTimeout(deadline))
    const payload = result.data?.destroyPlaybackSession
    if (payload?.playbackSessionId !== id || payload.userErrors.length > 0) {
      throw new Error('Playback session destruction was not acknowledged')
    }
  }

  function report(state: PlaybackState, positionSeconds: number) {
    enqueueReport((id) =>
      sendReport({ sessionId: id, positionSeconds: Math.floor(positionSeconds), state }),
    )
  }

  // Reads the position only when its turn in the queue comes. An acknowledged STOPPED clears each
  // position it sent, so leaving repeats only a failed STOPPED, even after a replay.
  function reportStopped(readStoppedAt: () => number | null) {
    enqueueReport(async (id) => {
      const stoppedAt = readStoppedAt()
      if (stoppedAt === null) {
        return
      }
      await sendReport({
        sessionId: id,
        positionSeconds: Math.floor(stoppedAt),
        state: 'STOPPED',
      })
      if (unacknowledgedEndPosition === stoppedAt) {
        unacknowledgedEndPosition = null
      }
      if (lastKnownPosition === stoppedAt) {
        lastKnownPosition = null
      }
    })
  }

  // A report queued after a missed one tells the server more, so only the latest is sent again.
  function enqueueReport(send: (sessionId: string) => Promise<void>) {
    if (!sessionId) {
      return
    }
    const id = sessionId
    missedReport = undefined
    const queued: Promise<void> = inTurn(id, send).catch((error: unknown) => {
      // Any other missed report costs nothing the next one doesn't restore.
      if (!hasErrorCode(error, STREAM_SESSION_MISSING)) return
      missedPlaybackSession = true
      if (timelineReports === queued) missedReport = { id, send }
    })
    timelineReports = queued
  }

  // The server accepts arrival order, including reports that precede the final STOPPED.
  function inTurn(id: string, send: (sessionId: string) => Promise<void>): Promise<void> {
    return timelineReports.then(async () => {
      if (reportCancellation.signal.aborted || id !== sessionId) {
        return
      }
      await send(id)
    })
  }

  async function sendReport(variables: ReportStreamSessionTimelineMutationVariables) {
    await client.mutate({
      mutation: ReportStreamSessionTimelineDocument,
      variables,
      context: {
        playbackSessionId: playbackSessionId ?? undefined,
        fetchOptions: { signal: reportCancellation.signal },
      },
      update: (cache, { data }) => {
        if (data?.reportStreamSessionTimeline) discardWatchedState(cache)
      },
      onQueryUpdated: refetchWatchedQuery,
    })
  }

  // A resume carries the viewer's own play or pause, so the start never decides it for them.
  let playRequested = resumeFrom !== undefined
  // A browser reports the rewind of a load in a later task, so the reloaded metadata ends the wait.
  let awaitingReloadedMetadata = false
  // Chromium pauses a playing element as its load fails, and reports the pause after the failure;
  // the play or pause the element reported last still holds what the viewer chose.
  let pauseOfTheFailureDue = false
  // The viewer can have played the element before this playback had a stream for it. The element then
  // plays the stream once it comes, and reports no second play.
  let playingAsReported = !video.paused
  function trackTimeline() {
    return attachTimeline(video, {
      // Seeking before metadata is loaded is unreliable across browsers; the event is the safe point.
      onLoadedMetadata: (element) => {
        awaitingReloadedMetadata = false
        if (resume) {
          const previous = resume
          resume = undefined
          element.currentTime = previous.position
          if (previous.playing) void element.play().catch(ignoreRefusedStart)
          return
        }
        if (startAt) {
          element.currentTime = startAt
        }
        // Before metadata, only the viewer can ask to play. Their choice stands, even a later Pause.
        if (playRequested) {
          return
        }
        // Asked only after the seek, so the first frame to play is at the start position.
        void element.play().catch(ignoreRefusedStart)
      },
      onPlay: (element) => {
        playingAsReported = true
        if (resume) resume.playing = true
        playRequested = true
        if (!endedAtRealEnd) return
        // As the element does after its own end, playing where playback ended starts from the top.
        if (element.currentTime === endedPosition) element.currentTime = 0
        if (!source) {
          onReplay({ position: element.currentTime, playing: true })
          return
        }

        // A failure can be what ended playback, and hls.js stops loading after one.
        restartStoppedSource()
      },
      // The pause that ends playback reports its events after the end; the end stays the last word.
      onTimeUpdate: (element) => {
        if (endedAtRealEnd || awaitingReloadedMetadata) return
        lastKnownPosition = element.currentTime
        if (realEnd !== null && element.currentTime >= realEnd) {
          endAtRealEnd()
          return
        }
        if (
          Math.abs(element.currentTime - lastReportedPosition) < TIMELINE_REPORT_INTERVAL_SECONDS
        ) {
          return
        }
        lastReportedPosition = element.currentTime
        report('PLAYING', element.currentTime)
      },
      onPause: (element) => {
        clearStallLimit()
        if (pauseOfTheFailureDue) {
          pauseOfTheFailureDue = false
          return
        }
        playingAsReported = false
        if (endedAtRealEnd) return
        if (resume) resume.playing = false
        // Until metadata restores a resume point or the start, the element's position is not the
        // viewer's.
        lastKnownPosition =
          resume || awaitingReloadedMetadata ? resumePoint().position : element.currentTime
        report('PAUSED', lastKnownPosition)
      },
      // A seek starts a new wait for media, which a browser need not announce with a waiting event
      // when the seek leaves a stall.
      onSeeking: (element) => {
        clearStallLimit()
        if (!element.paused) startStallLimit()
        seekUnresumed = true
        seekUnderwayTo = element.currentTime
      },
      onSeeked: (element) => {
        seekUnderwayTo = null
        if (element.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) return
        clearStallLimit()
        seekUnresumed = false
      },
      onPlaying: () => {
        clearStallLimit()
        seekUnresumed = false
      },
      // A seek before the real end waits for its own data, which can still come.
      onWaiting: (element) => {
        // The browser queues the event, so the media can have come by the time it fires.
        if (element.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) return
        const stalled = firstFrameShown && !stall && !seekUnresumed
        if (!seekingBeforeRealEnd() && tryEndAtRealEnd()) return
        // Neither the first frame's wait nor a seek's wait is a stall, even a seek made while
        // paused that waits only once playback resumes.
        if (stalled) stalls++
        startStallLimit()
        if (stalled && realEnd === null && stall) void askForRealEnd(stall.controller.signal)
        if (sourceStopped) restartStoppedSource()
      },
      // An element that also ends where playback ended at the real end has nothing new to report.
      onEnded: (element) => {
        if (!endedAtRealEnd) reportEnd(element.currentTime)
      },
    })
  }

  function reportEnd(endedAt: number) {
    lastKnownPosition = endedAt
    unacknowledgedEndPosition = endedAt
    // A replay can move the playhead while an earlier report holds the queue.
    reportStopped(() => endedAt)
  }

  // The last segment of a short copy can hold less media than its advertised length, so the
  // element may stall up to one segment before the real end. Before its first frame, the element
  // waits for the media it starts with, which can still come.
  function withinASegmentOfRealEnd(): boolean {
    if (realEnd === null) return false
    if (video.currentTime >= realEnd) return true
    const segmentSeconds = source?.segmentSeconds() ?? DEFAULT_SEGMENT_SECONDS
    return firstFrameShown && video.currentTime >= realEnd - segmentSeconds
  }

  // Ends playback as at the end of the media title. Callers end it only while it has not ended.
  function endAtRealEnd() {
    if (realEnd === null) {
      return
    }
    endedAtRealEnd = true
    // Playback that ends before it starts has no start left to make, so only the viewer plays it.
    resume = undefined
    playRequested = true
    playingAsReported = false
    releaseDeliveryWaiters(false)
    // Playback that ended has started; only attaching the stream again starts it anew.
    startupDeadline.end()
    stopWaitingForTheFirstFrame()
    stopStatusCheck()
    video.pause()
    endedPosition = video.currentTime
    reportEnd(realEnd)
  }

  function restartStoppedSource() {
    resume = { position: video.currentTime, playing: !video.paused }
    detachSource()
    startupDeadline.end()
    startupDeadline = createStartupDeadline(expireStartup)
    adoptPlayback(attachedPlayback)
  }

  // Before metadata the element has no position of its own, and the stream's start still stands.
  function reloadWhereTheViewerWas(reload: () => void) {
    if (video.readyState >= HTMLMediaElement.HAVE_METADATA) resume = resumePoint()
    // Loading the stream again pauses the element, whose reported play alone holds a Play pressed
    // before metadata.
    const playsOn = !resume && playingAsReported
    // Loading the stream again rewinds the element; the timeline must not record the rewind.
    awaitingReloadedMetadata = true
    reload()
    if (playsOn) void video.play().catch(ignoreRefusedStart)
  }

  function expectThePauseOfTheFailure(): () => void {
    pauseOfTheFailureDue = playingAsReported && video.paused
    return () => (pauseOfTheFailureDue = false)
  }

  // A seek's wait for media before the real end is no stall, but media past it never comes.
  function seekingBeforeRealEnd(): boolean {
    return (video.seeking || seekUnresumed) && realEnd !== null && video.currentTime < realEnd
  }

  // Nothing past the real end can arrive, so a stall or a failure close to it is the end. A
  // failure after the end, even once the viewer has sought back, belongs to the ended playback.
  function tryEndAtRealEnd(): boolean {
    if (endedAtRealEnd) {
      return true
    }
    if (!withinASegmentOfRealEnd()) {
      return false
    }
    endAtRealEnd()
    return true
  }

  // The server holds a segment request past a short copy's real end instead of refusing it, so a
  // stall asks once whether the stream still attached when the answer comes ends there.
  async function askForRealEnd(signal: AbortSignal) {
    if (!playbackSessionId) return
    try {
      const playback = await readPlaybackSession(playbackSessionId, signal)
      if (signal.aborted) return
      if (playback === null) missedPlaybackSession = true
      const seconds = mediaEndOf(attachedStreamIn(playback))
      if (typeof seconds === 'number') learnRealEnd(seconds)
    } catch {
      // A stall that learns nothing waits as before; the stream's own errors still surface.
    }
  }

  // The server named the real end only after the playhead may have reached it and stalled there.
  function learnRealEnd(seconds: number) {
    // The server holds the first segment of a start past the real end, so no frame ever shows. Attaching
    // the stream again, now that its end is known, ends playback without loading it. A known end moves
    // the resume point to the top, so the stream detaches first.
    if (!firstFrameShown && resumePoint().position >= seconds) {
      detachSource()
      realEnd = seconds
      adoptPlayback(attachedPlayback)
      return
    }
    realEnd = seconds
    if (seekingBeforeRealEnd()) {
      return
    }
    if (video.currentTime >= seconds || video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) {
      tryEndAtRealEnd()
    }
  }
  let timeline = trackTimeline()

  // Only the end of the stall, a pause, a seek or a detached stream stops the limit; a later
  // waiting event of the same stall leaves it running, and a seek starts it again.
  function startStallLimit(onLimit: StallLimitExpiry = endStall) {
    if (stall || !playbackSessionId) return
    const started: Stall = { controller: new AbortController() }
    stall = started
    if (!retryPeriod?.active()) limitStall(started, playbackSessionId, onLimit)
  }

  function limitStall(limited: Stall, id: string, onLimit: StallLimitExpiry = endStall) {
    limited.timer = setTimeout(() => void onLimit(limited, id), STALL_LIMIT_MS)
  }

  // A new identity drops the answer of a limit's read already on its way.
  function holdStallLimit() {
    if (!stall) return
    clearTimeout(stall.timer)
    stall = { controller: stall.controller }
  }

  // Media that ends a retry period leaves a stall that still waits with the ordinary limit.
  function resumeStallLimit() {
    if (!stall || stall.timer !== undefined || !playbackSessionId) return
    limitStall(stall, playbackSessionId)
  }

  // The seeking event fires from a queued task that starts the seek's own limit, and an earlier
  // stall's status read can answer before it runs, so a running limit starts again here. A browser
  // that ignores the seek fires no event, and the stall keeps a limit.
  function seek(seconds: number) {
    video.currentTime = seconds
    if (!stall) return
    clearStallLimit()
    startStallLimit()
  }

  // Also abandons the status read of a stall that outlasted the limit, and forgets that it did
  // while a replacement waits: the element played, paused or seeked since.
  function clearStallLimit() {
    if (pendingReplacement) pendingReplacement.stalled = false
    if (!stall) return
    clearTimeout(stall.timer)
    stall.controller.abort()
    stall = undefined
  }

  // A stall that outlasts the limit gets one final read for a missed real end or replacement.
  // The deadline aborts only this read: a held stall keeps its controller for the next one.
  async function endStall(ended: Stall, id: string) {
    const deadline = new AbortController()
    const timer = setTimeout(() => deadline.abort(), PLAYBACK_START_TIMEOUT_MS)
    const signal = AbortSignal.any([ended.controller.signal, deadline.signal])
    const status = await readPlaybackSession(id, signal).then(
      (playback) => ({ read: true as const, playback }),
      () => ({ read: false as const }),
    )
    clearTimeout(timer)
    if (stall !== ended) return
    ended.controller.abort()
    stall = undefined
    if (!stallStillLasts()) return
    if (!status.read) {
      failStalledStream()
      return
    }
    if (status.playback === undefined) return startStallLimit(expireUnconfirmedStall)
    if (status.playback === null) return startAgain()
    const attachedStream = attachedStreamIn(status.playback)
    if (!attachedStream) return receivePlayback(status.playback, 'query')
    const seconds = mediaEndOf(attachedStream)
    if (typeof seconds === 'number') learnRealEnd(seconds)
    if (!endedAtRealEnd) failStalledStream()
  }

  function expireUnconfirmedStall() {
    stall = undefined
    if (stallStillLasts()) failStalledStream()
  }

  // The media element can resume, pause or seek before it fires the event that stops the limit.
  // A seek that hls.js or the browser started, whose event has not fired yet, starts its own
  // limit when the event fires.
  function stallStillLasts(): boolean {
    return !(
      video.paused ||
      (video.seeking && video.currentTime !== seekUnderwayTo) ||
      video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA
    )
  }

  function failStalledStream() {
    if (pendingReplacement) {
      pendingReplacement.stalled = true
      return
    }
    stopStatusCheck()
    detachSource()
    showFailure(FAILED_ATTEMPT_FALLBACK_MESSAGE)
  }

  function expireStartup() {
    // A stream that needs a new playback session gets one, even while its status read waits.
    if (statusCheck?.needsNewSession) return startAgain()
    endPlayback()
    detachSource()
    const message =
      reportingFormat && !preparing
        ? PLAYBACK_FAILURE_MESSAGE
        : 'Playback is taking too long to start. Try again.'
    failPlayback(message)
    requestCleanup()
  }
  // The subscribe frame is not a registration receipt. Reserve the last second of the
  // original deadline for one read if the readiness change never reached us.
  function checkMissingReadiness() {
    if (statusCheck?.reconciled) return
    if (!preparing && !reportingFormat && !statusCheck?.fatal) return
    if (statusCheck) statusCheck.reconciled = true
    void revalidatePlayback().catch(() => {})
  }

  let startupDeadline = createStartupDeadline(expireStartup, checkMissingReadiness)
  const startup = Promise.resolve()
    .then(async () => {
      if (startedAgain) attemptPreviousCleanup()
      await previousCleanup?.()
      previousCleanup = undefined
      if (cancelled) {
        return
      }
      // Leaving abandons the probes, so the next player's start never waits out their deadline.
      const capabilities = await unlessAborted(declareCapabilities(), statusCancellation.signal)
      if (cancelled || !capabilities) {
        return
      }
      declaration = capabilities
      // The server requires a video entry, so a browser that decodes no video cannot play here.
      if (capabilities.video.length === 0) {
        showFailure(PLAYBACK_FAILURE_MESSAGE)
        return
      }
      // The UI deadline must not discard a late session ID that still needs destruction.
      let result = await createPlaybackSession({
        capabilities,
        startPositionSeconds: startAt === 0 ? undefined : startAt,
      })
      // Watch progress belongs to the title, so a longer cut's progress can pass this file's end.
      if (!cancelled && refusedTheStartPosition(result.data?.createPlaybackSession)) {
        startFromTheBeginning()
        result = await createPlaybackSession({ capabilities })
      }
      const payload = result.data?.createPlaybackSession
      const initialPlayback = payload?.playbackSession
      playbackSessionId = initialPlayback?.id ?? null
      if (cancelled) {
        return
      }
      if (!initialPlayback) {
        answerRefusal(payload)
        return
      }
      followPlaybackSession(initialPlayback.id)
      receivePlayback(initialPlayback, 'mutation')
    })
    .catch(() => {
      if (!cancelled) {
        showFailure(PLAYBACK_FAILURE_MESSAGE)
      }
    })

  // Recovery from a stream that could not play on must not depend on the server instance that
  // failed it, so the old playback session's cleanup is only attempted.
  function attemptPreviousCleanup() {
    void previousCleanup?.().catch(() => undefined)
    previousCleanup = undefined
  }

  // Following anew subscribes again and then reads the status once.
  function followPlaybackSession(id: string) {
    stopFollowing?.()
    stopFollowing = followChanges({
      playbackSessionId: id,
      onChange: (playback) => receivePlayback(playback, 'subscription'),
      read: revalidatePlayback,
      onClosed: closePlayback,
    })
  }

  // A delivery after a missed playback session shows that a stream request started it again, which
  // the subscription made while it was missing never hears about.
  function hearDelivery() {
    startupDeadline.rearm()
    // Media that arrives shows the stream plays on, whatever the status read still on its way says.
    if (statusCheck?.needsNewSession) stopStatusCheck()
    if (!missedPlaybackSession || !playbackSessionId) return
    missedPlaybackSession = false
    followPlaybackSession(playbackSessionId)
    const report = missedReport
    missedReport = undefined
    // A report sent again that misses too is lost like any other failed report.
    if (report?.id === sessionId) {
      timelineReports = inTurn(report.id, report.send).catch(() => undefined)
    }
    releaseDeliveryWaiters(true)
  }

  // Resolves whether to ask again: after a delivery, or once a stream that may deliver nothing more
  // has had the retry period. A source that fails, or playback that ends, settles it with false.
  function sendAgainOnceTheStreamDelivers(): Promise<boolean> {
    if (endedAtRealEnd || pendingReplacement?.failed) return Promise.resolve(false)
    missedPlaybackSession = true
    return new Promise((resolve) => {
      const settle = (sendAgain: boolean) => {
        clearTimeout(deadline)
        deliveryWaiters.delete(settle)
        resolve(sendAgain)
      }
      const deadline = setTimeout(() => settle(true), RETRY_PERIOD_MS)
      deliveryWaiters.add(settle)
    })
  }

  function releaseDeliveryWaiters(sendAgain: boolean) {
    for (const settle of deliveryWaiters) settle(sendAgain)
  }

  async function revalidatePlayback() {
    if (!playbackSessionId || cancelled) return
    const before = changes
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), PLAYBACK_START_TIMEOUT_MS)
    try {
      const signal = AbortSignal.any([statusCancellation.signal, controller.signal])
      const playback = await readPlaybackSession(playbackSessionId, signal)
      if (!signal.aborted) receivePlayback(playback, 'query', before)
    } finally {
      clearTimeout(timer)
    }
  }

  // While the reply was in flight, a change may already have named this attempt as pending.
  function confirmsPreparation(playback: PlaybackSessionFieldsFragment | null | undefined) {
    return preparing && playback?.id === playbackSessionId && attachedStreamIn(playback, preparing)
  }

  // A restarted server instance lacks the playback session until a stream request starts it again,
  // which hls.js retries for. Only a stream that is gone or given up on starts a new one.
  function missPlayback() {
    const check = statusCheck
    if (check?.fatal || check?.needsNewSession) return startAgain()
    if (!source) return closePlayback()
    stopStatusCheck()
    missedPlaybackSession = true
  }

  // A playback session started again whose stream fails before any frame would fail the same way.
  function startAgain() {
    if (!startedAgain || anyFrameShown) return onReplay(resumePoint(), true)
    stopStatusCheck()
    failSource()
  }

  function closePlayback(error?: unknown) {
    if (cancelled) return
    detachSource()
    showFailure(requestFailureMessage(error, PLAYBACK_FAILURE_MESSAGE))
  }

  function settlesFormatReport(attempt: PlaybackSessionFieldsFragment['currentFormatAttempt']) {
    if (
      !reportingFormat ||
      preparing ||
      !attachedStreamIn(attachedPlayback, attemptStreamId(attempt))
    )
      return false
    if (attempt.__typename === 'FailedPlaybackFormatAttempt') return true
    return (
      attempt.__typename === 'ReadyPlaybackFormatAttempt' &&
      typeof mediaEndOf(attempt.streamSession) === 'number'
    )
  }

  function superseded(playback: PlaybackSessionFieldsFragment, id: string) {
    if (replacedStreams.has(id) && !settlesFormatReport(playback.currentFormatAttempt)) return true
    // A refused switch never got a decision. Its delayed pending change predates the return.
    return attachedPlayback && playback.decisions.length < attachedPlayback.decisions.length
  }

  function receivePlayback(
    playback: PlaybackSessionFieldsFragment | null | undefined,
    from: 'subscription' | 'query' | 'mutation',
    before = changes,
  ) {
    if (cancelled) return
    if (changes !== before && !confirmsPreparation(playback)) return
    if (playback === null) return missPlayback()
    if (!isPlaybackUpdate(playback, playbackSessionId)) return
    const attempt = playback.currentFormatAttempt
    const id = attemptStreamId(attempt)
    const checkHistory = from === 'subscription' || (from === 'query' && reportingFormat)
    if (checkHistory && superseded(playback, id)) return
    const stream = attachedStreamIn(playback)
    if (stream) return hearAttachedStream(playback, stream)
    if (attempt.__typename === 'FailedPlaybackFormatAttempt') return failAttempt(playback)
    const pending = attempt.__typename === 'PendingPlaybackFormatAttempt'
    if (pending && (id === sessionId || id === preparing)) return
    rememberReplacedStreams(playback, id)
    changes++
    if (source && sessionId) startReplacement(sessionId)
    if (pending) {
      preparing = id
      return
    }
    attachReadyPlayback(playback)
  }

  function attachReadyPlayback(playback: PlaybackSessionFieldsFragment) {
    const check = statusCheck
    const handover = check?.handover
    const audio = handover?.audio
    preparing = undefined
    reportingFormat = false
    if (audio?.position !== undefined && deliversAudioTrack(playback, audio.position))
      fileAudioTrackToKeep = null
    adoptPlayback(playback)
    if (check && audio && sessionId && source) {
      check.attached = {
        id: sessionId,
        playback,
        plays: replacementAudioPlays(audio, handover.from),
      }
    }
    if (check === statusCheck) stopStatusCheck()
  }

  // Pending attempts can share a history. Only a decision or a ready return supersedes one.
  function rememberReplacedStreams(playback: PlaybackSessionFieldsFragment, id: string) {
    for (const decision of playback.decisions) replacedStreams.add(decision.streamSessionId)
    if (preparing && playback.currentFormatAttempt.__typename === 'ReadyPlaybackFormatAttempt')
      replacedStreams.add(preparing)
    replacedStreams.delete(id)
  }

  function failAttempt(playback: PlaybackSessionFieldsFragment) {
    if (source) detachSource()
    adoptPlayback(playback)
  }

  function startReplacement(from: string) {
    const check = statusCheck ?? startStatusCheck(false)
    check.handover = { from, audio: pendingReplacement?.audio }
    if (pendingReplacement) pendingReplacement.recovery = check
    beginHandover()
    check.generation = sourceGeneration
  }

  function hearAttachedStream(
    playback: PlaybackSessionFieldsFragment | null,
    stream: StreamSession,
  ) {
    const check = statusCheck
    const pending = pendingReplacement
    const name = pending?.audio?.renditionName
    const confirmed = name !== undefined && chosenAudio(playback)?.renditionName === name
    if (pending && confirmed) pending.lostRendition = 'confirmed'
    const end = mediaEndOf(stream)
    if (typeof end === 'number') playOnToTheRealEnd(end, check?.fatal ?? false)
    const endSettlesCheck = typeof end === 'number' && (!pending || confirmed)
    if (confirmed || endSettlesCheck) changes++
    if (endSettlesCheck || (confirmed && !check?.fatal)) return stopStatusCheck()
    if (!check) return
    if (check.needsNewSession && typeof end !== 'number') return startAgain()
    check.reading?.forEach((resume) => resume())
    check.reading = undefined
  }

  // The position that a switch sends, which the element's playhead moves.
  const viewerPosition = {
    read: () => resumePoint().position,
    subscribe: (onChange: () => void) => {
      for (const event of PLAYHEAD_EVENTS) video.addEventListener(event, onChange)
      return () => {
        for (const event of PLAYHEAD_EVENTS) video.removeEventListener(event, onChange)
      }
    },
  }

  function answerRefusal(payload: PlaybackSessionPayload | undefined) {
    if (onRefused) {
      onRefused(resumePoint())
      return
    }
    showFailure(refusalMessage(payload))
  }

  function startFromTheBeginning() {
    startAt = undefined
    lastReportedPosition = 0
    if (resume) resume.position = 0
  }

  function adoptPlayback(playback: PlaybackSessionFieldsFragment | null | undefined) {
    const attempt = playback?.currentFormatAttempt
    if (attempt?.__typename === 'FailedPlaybackFormatAttempt') {
      showFailure(userErrorMessageOr(attempt.error, FAILED_ATTEMPT_FALLBACK_MESSAGE))
      return
    }
    if (!playback || attempt?.__typename !== 'ReadyPlaybackFormatAttempt') {
      showFailure(PLAYBACK_FAILURE_MESSAGE)
      return
    }
    // The same stream attached again keeps the real end a status check named for it.
    const sameStream = attempt.streamSession.id === sessionId
    sessionId = attempt.streamSession.id
    attachedPlayback = playback
    realEnd = mediaEndOf(attempt.streamSession) ?? (sameStream ? realEnd : null)
    endedAtRealEnd = false
    sourceStopped = false
    firstFrameShown = false
    const generation = sourceGeneration
    timeline.detach()
    timeline = trackTimeline()
    const startPosition = resume?.position ?? startAt ?? 0
    if (realEnd !== null && startPosition >= realEnd) {
      endAtRealEnd()
      // Only the viewer's Play goes on from here, in a new playback session. So nothing that the
      // server still says about this one counts, nor does a read that is already on its way.
      stopFollowing?.()
      changes++
      onSourcePhase({ at: 'ended' })
      return
    }

    // A switch sent after this stream was found is not the one whose failure the stream names.
    const namedAudioFailure = audioCaution.failureNamedIn(playback)
    const namedSubtitleFailure = subtitleCaution.failureNamedIn(playback)
    const qualities: QualityChoices = {
      offered: playback.offeredChoices,
      requested: playback.requestedChoice,
      playing: playback.playbackChoice,
      formatChange: playback.formatChange,
      videoRange: attempt.streamSession.videoRange,
    }
    const { streamSession } = attempt
    // A source file holds no start position of its own, as a playlist's EXT-X-START does, so the
    // element seeks where the stream session says playback starts.
    if (streamSession.__typename === 'DirectPlayStreamSession') {
      startAt = streamSession.startPositionSeconds ?? undefined
    }
    const requireStatus = ({ fatal, needsNewSession }: StreamFailure) => {
      // A stream that stops for good within one segment of the real end has ended there.
      if (fatal && tryEndAtRealEnd()) return
      void reconcilePlaybackStatus({ generation, fatal, needsNewSession })
    }
    const period = createRetryPeriod({
      onStarted: () => {
        startupDeadline.hold()
        holdStallLimit()
      },
      onOutlasted: () => requireStatus({ fatal: true, needsNewSession: true }),
    })
    retryPeriod = period
    const options: StreamSourceOptions = {
      startPositionSeconds: resume?.position ?? startAt,
      startupDeadline,
      retryPeriod: period,
      videoPreference: hlsVideoPreference(declaration, dynamicRange),
      onDelivered: () => {
        period.delivered()
        resumeStallLimit()
        hearDelivery()
      },
      onFirstFrame: () => {
        firstFrameShown = true
        anyFrameShown = true
        fileAudioTrackToKeep = null
        stopWaitingForTheFirstFrame()
        onOutputShown(qualities)
        audioCaution.settleAtFirstFrame(namedAudioFailure)
        subtitleCaution.settleAtFirstFrame(namedSubtitleFailure)
      },
      onFormatFailure: (reason) => {
        void reportFormatFailure(reason, generation)
      },
      onReload: reloadWhereTheViewerWas,
      onLoadFailed: expectThePauseOfTheFailure,
      onStatusRequired: requireStatus,
      onFatal: () => {
        if (cancelled || generation !== sourceGeneration) return
        if (tryEndAtRealEnd()) return
        if (pendingReplacement) {
          pendingReplacement.failed = true
          releaseDeliveryWaiters(false)
          return
        }
        stopStatusCheck()
        detachSource()
        showFailure(PLAYBACK_FAILURE_MESSAGE)
      },
    }
    waitForTheFirstFrame()
    const startingAudio = startingAudioOf(streamSession, fileAudioTrackToKeep)
    const onChooseAudio = (position: number) => chooseFileAudio(position, generation)
    const attached =
      streamSession.__typename === 'DirectPlayStreamSession'
        ? attachSourceFile(video, streamSession, {
            ...options,
            selectsAudioTrack: declaration.selectsAudioTrackInDirectPlay,
            onChooseAudio,
          })
        : attach(video, streamSession.streamUrl, {
            ...options,
            startingAudio,
            onSubtitlesFailed: onSubtitleRenditionFailed,
            onSubtitlesLoaded: onSubtitleRenditionLoaded,
          })
    const kept = { ...attached, tracks: forgettingKeptAudioOnAPick(attached.tracks, startingAudio) }
    renditions =
      streamSession.__typename === 'HlsStreamSession'
        ? { tracks: kept.tracks, pending: new Map() }
        : undefined
    source =
      streamSession.__typename === 'DirectPlayStreamSession'
        ? kept
        : offeringReplacementAudioTracks(kept, {
            replacementAudioTracks: streamSession.replacementAudioTracks,
            onChooseAudio,
            onChooseLocalAudio: selectAudioPick,
            onChooseRendition: (pick) => confirmRendition(pick, generation),
            onReselectRendition: (name, id) => reselectRendition(name, id, generation),
            isConfirmedRendition: (name) => !renditions?.confirmed || name === renditions.confirmed,
            viewerPosition,
          })
    const { sourceStats } = source
    onSourcePhase({
      at: 'attached',
      tracks: tracksForViewer(source.tracks, generation),
      qualities,
      videoRange: streamSession.videoRange,
      sourceRange: playback.decisions.at(-1)?.video.source.videoRange ?? null,
      declaresHdr: declaresHdr(declaration),
      sourceContainer:
        streamSession.__typename === 'DirectPlayStreamSession'
          ? streamSession.sourceContainer
          : null,
      startingSubtitleRendition:
        streamSession.__typename === 'HlsStreamSession'
          ? streamSession.startingSubtitleRendition
          : null,
      imageSubtitleTracks: playback.imageSubtitleTracks,
      burnedInSubtitleTrackPosition:
        streamSession.__typename === 'HlsStreamSession'
          ? streamSession.burnedInSubtitleTrackPosition
          : null,
      playbackSessionId: playback.id,
      streamSessionId: streamSession.id,
      subtitles: { subtitleTracks: streamSession.subtitleTracks, fonts: streamSession.fonts },
      streamStats: () => ({ ...sourceStats(), stalls }),
    })
  }

  async function reportFormatFailure(reason: PlaybackFormatFailure, generation: number) {
    if (
      cancelled ||
      generation !== sourceGeneration ||
      reportingFormat ||
      !playbackSessionId ||
      !sessionId ||
      tryEndAtRealEnd()
    )
      return
    // The server lets a failure wait for a replacement rather than start a second HLS attempt.
    if (pendingReplacement) {
      pendingReplacement.formatFailure ??= reason
      return
    }
    reportingFormat = true
    const streamSessionId = sessionId
    stopStatusCheck()
    fileAudioTrackToKeep = audioTrackToKeepAfterFailure()
    changes++
    beginHandover()
    const before = changes
    try {
      const result = await client.mutate({
        mutation: ReportPlaybackFormatFailureDocument,
        variables: { input: { playbackSessionId, streamSessionId, reason } },
        fetchPolicy: 'no-cache',
        context: { playbackSessionId, fetchOptions: { signal: statusCancellation.signal } },
      })
      if (cancelled) return
      const payload = result.data?.reportPlaybackFormatFailure
      if (payload?.playbackSession)
        return receivePlayback(payload.playbackSession, 'mutation', before)
      if (changes !== before) return
      if (missesPlaybackSession(payload?.userErrors[0])) return startAgain()
      showFailure(refusalMessage(payload))
    } catch {
      // A lost reply can follow adoption. Keep listening until the original handover deadline.
      if (!cancelled && changes === before) await revalidatePlayback().catch(() => {})
    }
  }

  // Claim the next turn before awaiting anything. The server ignores switches to a
  // replacement until its first segment is ready.
  function queueSwitch(send: () => Promise<ReplacementOutcome>, fileGeneration?: number) {
    // A status update may already have replaced a file while its request still waits.
    const prior = replacementUnderWay
    const generation = sourceGeneration
    const priorFile = prior.fileGeneration
    const transferred =
      fileGeneration !== undefined && priorFile !== undefined && fileGeneration !== priorFile
    const result = transferred ? send() : prior.ready.then(send)
    const ready = result
      .then(async () => {
        if (generation === sourceGeneration) return
        if (statusCheck?.handover) await statusCheck.settled
        await firstFrameOfSource
      })
      .catch(() => undefined)
    replacementUnderWay = { ready, fileGeneration }
    return result
  }

  function selectAudioPick(track?: AudioSelection) {
    if (latestAudioPick !== track) stopWaitingForMovement?.()
    latestAudioPick = track
    if (track) return
    statusCheck?.reading?.forEach((resume) => resume())
    statusCheck?.reading?.clear()
  }

  // A local pick can play before the previous source's reply arrives. Only viewer
  // choices count here, so startup and rollback use the underlying tracks directly.
  function tracksForViewer(tracks: TrackSource, generation: number): TrackSource {
    return {
      ...tracks,
      selectAudio: async (id) => {
        if (cancelled || generation !== sourceGeneration) return false
        const played = await tracks.selectAudio(id)
        if (!played || cancelled || generation < lastConfirmedAudioGeneration) return false
        lastConfirmedAudioGeneration = generation
        return true
      },
    }
  }

  async function chooseFileAudio(position: number, generation: number): Promise<boolean> {
    if (generation !== sourceGeneration || cancelled) return false
    const pending = pendingReplacement?.audio
    // Returning to the file switch in flight cancels intervening picks but shares its result.
    if (pending?.position === position) {
      selectAudioPick(pending)
      return false
    }
    const track = { position }
    selectAudioPick(track)
    audioCaution.pick()
    if (!renditions && pending) return false
    queuedAudio.add(track)
    const outcome = await queueSwitch(() => switchAudioTrack(track, generation), generation)
    queuedAudio.delete(track)
    return outcome === 'moved'
  }

  async function reselectRendition(name: string, id: number, generation: number): Promise<boolean> {
    if (generation !== sourceGeneration || cancelled || !renditions || renditions.restoring)
      return false
    const pending = renditions.pending.get(name)
    if (!pending) renditions.confirmed ??= name
    if (!pending && name !== renditions.confirmed) return false
    selectAudioPick(pending)
    return renditions.tracks.selectAudio(id)
  }

  function waitForMovement(track: AudioSelection | undefined, movement: Promise<boolean>) {
    return new Promise<boolean>((resolve) => {
      const stop = () => resolve(false)
      stopWaitingForMovement = stop
      void movement.then((moved) => {
        if (stop !== stopWaitingForMovement || track !== latestAudioPick) return
        stopWaitingForMovement = undefined
        resolve(moved)
      })
    })
  }

  async function confirmRendition(pick: RenditionPick, generation: number): Promise<boolean> {
    if (generation !== sourceGeneration || cancelled || !renditions) return false
    const current = renditions
    current.confirmed ??= pick.previous
    current.movement = pick.moved
    const track = { renditionName: pick.name }
    current.pending.set(pick.name, track)
    queuedAudio.add(track)
    selectAudioPick(track)
    audioCaution.pick()
    // Capture detachment when the local load settles, before a queued switch can replace
    // the source. A failed load must not be retried on the replacement.
    const localFailure = waitForMovement(track, pick.moved).then((moved) => {
      const failed = !moved && track === latestAudioPick && generation === sourceGeneration
      if (failed) selectAudioPick()
      return failed
    })
    const outcome = await queueSwitch(async () => {
      const failed = await localFailure
      if (failed && generation === sourceGeneration) await restoreConfirmedAudio()
      if (failed || cancelled) return 'dropped'
      if (generation === sourceGeneration && track === latestAudioPick)
        return switchRendition(track)
      return switchAudioTrack(track, generation)
    })
    queuedAudio.delete(track)
    if (renditions?.pending.get(pick.name) === track) renditions.pending.delete(pick.name)
    return outcome === 'kept' || outcome === 'moved'
  }

  function chosenAudio(playback: PlaybackSessionFieldsFragment | null | undefined) {
    if (playback?.id !== playbackSessionId) return null
    const selection = playback.audioSelection
    return selection?.chosenByViewer ? selection : null
  }

  async function replacementAudioPlays(track: AudioSelection, from: string) {
    const frame = firstFrameOfSource
    await frame
    const current = renditions
    if (!current || !attachedStreamPlays() || frame !== firstFrameOfSource) return false
    if (sessionId === from) return false
    // A failed replacement names its return stream. The marker can outlive later
    // successful rendition switches that keep playing that stream.
    if (attachedPlayback?.trackSwitchFailure?.track === 'AUDIO') return false
    const selection = chosenAudio(attachedPlayback)
    if (!selection) return false
    if (track.position !== undefined) {
      return (
        selection.position === track.position &&
        deliversAudioTrack(attachedPlayback, track.position)
      )
    }
    // A stale request also returns the current stream. Check what played before any later pick.
    const { selected, options } = current.tracks.read().audio
    if (selected !== null) current.confirmed ??= options[selected]?.renditionName
    return (
      current.confirmed === track.renditionName && selection.renditionName === track.renditionName
    )
  }

  // A replacement may have reordered or omitted a queued rendition. Only its exact
  // playlist NAME can confirm that it is still offered.
  async function switchRendition(track: RenditionSelection): Promise<ReplacementOutcome> {
    const current = renditions
    if (!current || !source) return 'dropped'
    const generation = sourceGeneration
    const { selected, options } = current.tracks.read().audio
    const row = options.find((option) => option.renditionName === track.renditionName)
    if (!row) return 'dropped'
    if (selected !== null) current.confirmed ??= options[selected]?.renditionName
    const send = () => {
      current.pending.set(track.renditionName, track)
      return switchAudioTrack(track, generation)
    }
    if (selected === row.id) return send()
    current.movement = current.tracks.selectAudio(row.id)
    const playing = await waitForMovement(track, current.movement)
    if (generation !== sourceGeneration) return switchAudioTrack(track, generation)
    if (!playing) await restoreConfirmedAudio(track)
    if (!playing || cancelled) return 'dropped'
    return send()
  }

  async function restoreConfirmedAudio(track?: AudioSelection) {
    const current = renditions
    if (track !== latestAudioPick || !current?.confirmed) return
    // A local switch can finish even after the file switch that superseded it was refused.
    if (current.movement) await waitForMovement(track, current.movement)
    if (cancelled || !source || track !== latestAudioPick || current !== renditions) return
    const { tracks, confirmed } = current
    const { selected, options } = tracks.read().audio
    const restore = options.find((option) => option.renditionName === confirmed)
    if (restore?.id === selected) return void tracks.selectAudio(selected)
    current.restoring = true
    current.movement = restore && tracks.selectAudio(restore.id)
    const restored = current.movement && (await waitForMovement(track, current.movement))
    current.restoring = false
    if (restored) return
    if (!cancelled && source && current === renditions && track === latestAudioPick) failSource()
  }

  async function switchAudioTrack(
    track: AudioSelection,
    generation: number,
  ): Promise<ReplacementOutcome> {
    const read = statusCheck && waitingForStatus(statusCheck) && statusCheck.reading
    if (read) await new Promise<void>((resume) => read.add(resume))
    if (statusCheck?.handover) await statusCheck.settled
    if (generation !== sourceGeneration) await firstFrameOfSource
    if (track !== latestAudioPick || cancelled || !source) return 'dropped'
    if (generation !== sourceGeneration) return switchAudioAfterHandover(track)
    const outcome = await sendTrackSwitch(generation, {
      caution: audioCaution,
      trackSwitch: {
        track,
        isLatest: () => track === latestAudioPick,
      },
      lostWords: AUDIO_SWITCH_LOST,
      send: async (replaced) => {
        const answer = await requestAudioTrackSwitch({
          ...replaced,
          selection: track,
          positionSeconds: resumePoint().position,
        })
        const playback = 'playback' in answer && answer.playback
        if (playback && playback.id !== replaced.playbackSessionId)
          return { kind: 'refused', message: AUDIO_SWITCH_LOST }
        settleAudioTrackSwitch(answer, generation)
        return answer
      },
    })
    if (cancelled || generation !== sourceGeneration || !renditions) return outcome
    if (outcome === 'kept' && track.renditionName !== undefined)
      renditions.confirmed = track.renditionName
    if (outcome === 'refused' || (outcome === 'kept' && track.position !== undefined))
      await restoreConfirmedAudio(track)
    return outcome
  }

  function switchAudioAfterHandover(
    track: AudioSelection,
  ): ReplacementOutcome | Promise<ReplacementOutcome> {
    if (track.renditionName !== undefined) return switchRendition(track)
    if (!renditions || deliversAudioTrack(attachedPlayback, track.position)) return 'dropped'
    return switchAudioTrack(track, sourceGeneration)
  }

  // A refusal cautions at once. A lost answer cautions once a stream that plays shows whether the
  // server made the switch, which a stream that took over while the answer was on its way shows too.
  async function sendTrackSwitch<Track extends AudioSelection | number | null>(
    generation: number,
    { caution, trackSwitch, lostWords, send }: TrackSwitchRequest<Track>,
  ): Promise<ReplacementOutcome> {
    let lost: string | undefined
    const audio: AudioSelection | null =
      typeof trackSwitch.track === 'object' ? trackSwitch.track : null
    const outcome = await replaceStreamSession(generation, {
      audio,
      onRefused: (message) => caution.fail({ ...trackSwitch, words: message }),
      send: async (replaced) => {
        caution.send(trackSwitch)
        const answer = await sendOnceThePlaybackSessionIsBack(() => send(replaced), trackSwitch)
        if (answer.kind === 'lost') lost = requestFailureMessage(answer.error, lostWords)
        return answer
      },
    })
    if (audio && (outcome === 'moved' || outcome === 'kept')) return outcome
    if (lost !== undefined) caution.lose({ ...trackSwitch, words: lost })
    return outcome
  }

  // A stream delivers again once a restarted server instance holds its playback session again. Only
  // the latest switch goes again then, once.
  async function sendOnceThePlaybackSessionIsBack(
    send: () => Promise<ReplacementAnswer>,
    { isLatest }: Pick<TrackSwitch<unknown>, 'isLatest'>,
  ): Promise<ReplacementAnswer> {
    const answer = await send()
    if (answer.kind !== 'missing') return answer
    const sendAgain = await sendAgainOnceTheStreamDelivers()
    if (!sendAgain || cancelled || !isLatest()) return answer
    const again = await send()
    return again.kind === 'missing' ? { kind: 'refused', message: again.message } : again
  }

  // Whether the attached stream showed its first frame and goes on, so it tells what plays.
  function attachedStreamPlays(): boolean {
    return !cancelled && source !== null && firstFrameShown && !reportingFormat && !endedAtRealEnd
  }

  // A switch that the server made, or may have made, starts its stream sessions on the track.
  function settleAudioTrackSwitch(answer: ReplacementAnswer, generation: number) {
    if (cancelled || generation !== sourceGeneration) return
    if (answer.kind === 'started' || answer.kind === 'lost') fileAudioTrackToKeep = null
  }

  // A replacement under way may keep the stream session, so the subtitle switch waits for it; only
  // the latest switch asked for meanwhile goes ahead.
  async function switchSubtitleTrack({
    streamSessionId,
    subtitleTrackPosition,
  }: SubtitleTrackSwitch): Promise<ReplacementOutcome> {
    const asked = ++subtitleSwitchGeneration
    subtitleCaution.pick()
    return queueSwitch(() => sendSubtitleTrack(asked, { streamSessionId, subtitleTrackPosition }))
  }

  async function sendSubtitleTrack(
    asked: number,
    { streamSessionId, subtitleTrackPosition }: SubtitleTrackSwitch,
  ): Promise<ReplacementOutcome> {
    if (asked !== subtitleSwitchGeneration || offeredByAnother(streamSessionId)) return 'dropped'
    return sendTrackSwitch(sourceGeneration, {
      caution: subtitleCaution,
      trackSwitch: {
        track: subtitleTrackPosition,
        isLatest: () => asked === subtitleSwitchGeneration,
      },
      lostWords: SUBTITLE_SWITCH_LOST,
      send: (replaced) =>
        requestSubtitleTrackSwitch({
          ...replaced,
          subtitleTrackPosition,
          positionSeconds: resumePoint().position,
        }),
    })
  }

  // A track that a stream session's list offered belongs to that stream session alone.
  function offeredByAnother(streamSessionId: string | undefined): boolean {
    return streamSessionId !== undefined && streamSessionId !== sessionId
  }

  // The source plays on until the server starts the stream session that replaces it, or for good
  // if it refuses. A failure of the source waits for the answer and belongs to that source.
  function replaceStreamSession(
    generation: number,
    request: ReplacementRequest,
  ): Promise<ReplacementOutcome> {
    if (
      cancelled ||
      generation !== sourceGeneration ||
      reportingFormat ||
      pendingReplacement ||
      !source ||
      !playbackSessionId ||
      !sessionId
    )
      return Promise.resolve('dropped')
    return replaceAttachedStreamSession(request, {
      playbackSessionId,
      streamSessionId: sessionId,
    })
  }

  async function replaceAttachedStreamSession(
    request: ReplacementRequest,
    replaced: ReplacedStreamSession,
  ): Promise<ReplacementOutcome> {
    const pending: PendingReplacement = {
      audio: request.audio,
      formatFailure: null,
      failed: false,
      stalled: false,
    }
    pendingReplacement = pending
    const replacedStreamSessionId = replaced.streamSessionId
    const answer = await request.send(replaced)
    if (cancelled) return 'dropped'
    // The viewer sees a refusal even after another stream session took this one's place.
    if (answer.kind === 'refused') request.onRefused(answer.message)
    if (pendingReplacement !== pending) return recoveredSwitch(pending, answer)
    if (answer.kind === 'lost')
      return recoverLostReplacement(pending, answer, replacedStreamSessionId)
    pendingReplacement = undefined
    if (answer.kind === 'missing') {
      failAfterTheReplacement(pending)
      return 'dropped'
    }
    if (answer.kind === 'kept') {
      failAfterTheReplacement(pending)
      return outcomeOnKeptStream(pending.audio, answer.playback)
    }
    if (!answer.playback) {
      failAfterTheReplacement(pending)
      return 'refused'
    }
    // A replaced stream session that encodes ends first, so even a refusal can start another.
    await handOverTo(answer.playback)
    if (answer.kind === 'refused') return 'refused'
    if (!pending.audio) return playsAnotherStreamThan(replacedStreamSessionId) ? 'moved' : 'kept'
    return (await replacementAudioPlays(pending.audio, replacedStreamSessionId))
      ? 'moved'
      : 'dropped'
  }

  function outcomeOnKeptStream(
    audio: AudioSelection | null,
    playback: PlaybackSessionFieldsFragment | undefined,
  ): ReplacementOutcome {
    if (audio?.renditionName === undefined) return 'kept'
    return chosenAudio(playback)?.renditionName === audio.renditionName ? 'kept' : 'refused'
  }

  // A source failure waits for the lost switch's status. A stall can still end meanwhile.
  async function recoverLostReplacement(
    pending: PendingReplacement,
    answer: ReplacementAnswer,
    replacedStreamSessionId: string,
  ): Promise<ReplacementOutcome> {
    if (pending.formatFailure) {
      pendingReplacement = undefined
      void reportFormatFailure(pending.formatFailure, sourceGeneration)
      return 'refused'
    }
    if (!pending.lostRendition)
      await reconcilePlaybackStatus({
        generation: sourceGeneration,
        fatal: pending.failed,
        lostSwitch: true,
      })
    if (pendingReplacement === pending && !cancelled) {
      pendingReplacement = undefined
      failAfterTheReplacement(pending)
    }
    if (pending.lostRendition === 'confirmed') return 'kept'
    if (pending.audio && pending.recovery) return recoveredSwitch(pending, answer)
    if (pending.audio) return 'refused'
    return playsAnotherStreamThan(replacedStreamSessionId) ? 'moved' : 'refused'
  }

  // Status can attach the stream before the mutation answers. Only that handover can
  // settle this switch. Never attach the late answer a second time.
  async function recoveredSwitch(
    { recovery, audio }: PendingReplacement,
    answer: ReplacementAnswer,
  ): Promise<ReplacementOutcome> {
    if (!recovery || answer.kind === 'missing') return 'dropped'
    if (recovery === statusCheck && answer.kind !== 'lost' && confirmsPreparation(answer.playback))
      receivePlayback(answer.playback, 'mutation')
    if (answer.kind === 'refused') return audio ? 'dropped' : 'refused'
    await recovery.settled
    if (cancelled) return 'dropped'
    if (!audio) return 'moved'
    const initial = recovery.attached
    if (!initial) return 'dropped'
    if (!(await initial.plays) || cancelled) return 'dropped'
    if (answer.kind === 'lost' || audio.position !== undefined) return 'moved'
    return recoveredRendition(initial, answer.playback)
  }

  async function recoveredRendition(
    initial: NonNullable<PlaybackStatusCheck['attached']>,
    playback: PlaybackSessionFieldsFragment | undefined,
  ): Promise<ReplacementOutcome> {
    const attempt = playback?.currentFormatAttempt
    if (!attempt || attempt.__typename === 'FailedPlaybackFormatAttempt') return 'dropped'
    const id = attemptStreamId(attempt)
    if (id === initial.id || continuesHardware(initial.playback, initial.id, id)) return 'moved'
    const verified = continuesHardware(playback, id, initial.id)
    const handover =
      attachedPlayback === initial.playback && !rulesOutContinuation(initial, id)
        ? checkForContinuation(initial.id)
        : undefined
    if (handover && !verified) await handover
    if (cancelled) return 'dropped'
    return verified || continuesHardware(attachedPlayback, id, initial.id) ? 'moved' : 'dropped'
  }

  function checkForContinuation(from: string) {
    const handover = reconcilePlaybackStatus({ generation: sourceGeneration, fatal: false })
    if (statusCheck?.settled === handover) statusCheck.handover ??= { from }
    return handover
  }

  function rulesOutContinuation(initial: NonNullable<PlaybackStatusCheck['attached']>, id: string) {
    const { decisions } = initial.playback
    if (decisions.some((decision) => decision.streamSessionId === id)) return true
    const last = decisions.at(-1)
    return last?.streamSessionId === initial.id && last.reasons.includes('HARDWARE_ENCODER_FAILED')
  }

  function continuesHardware(
    playback: PlaybackSessionFieldsFragment | null | undefined,
    software: string,
    hardware: string,
  ) {
    if (playback?.id !== playbackSessionId || !attachedStreamIn(playback, software)) return false
    const last = playback.decisions.at(-1)
    return (
      last?.streamSessionId === software &&
      last.reasons.includes('HARDWARE_ENCODER_FAILED') &&
      playback.decisions.at(-2)?.streamSessionId === hardware
    )
  }

  async function handOverTo(replacement: PlaybackSessionFieldsFragment) {
    stopStatusCheck()
    receivePlayback(replacement, 'mutation')
    if (preparing) await statusCheck?.settled
  }

  // A stream that failed before its first frame played no track, so the track kept for it stands.
  function audioTrackToKeepAfterFailure(): FileAudioTrack | null {
    if (!firstFrameShown) return fileAudioTrackToKeep
    return playedFileAudioTrack()
  }

  // The viewer's pick of any rendition but the kept track's replaces the track kept for the stream,
  // even while the element still shows the playlist's default before it starts on the kept track.
  function forgettingKeptAudioOnAPick(
    tracks: TrackSource,
    startingAudio: StartingAudioTrack | null,
  ): TrackSource {
    return {
      ...tracks,
      selectAudio: (id) => {
        const renditions = tracks.read().audio.options.length
        if (id !== renditionOfFileAudioTrack(startingAudio, renditions)) fileAudioTrackToKeep = null
        return tracks.selectAudio(id)
      },
    }
  }

  // Every format attempt starts on the track the server direct-plays the file for, so only a track
  // that the element switched to needs keeping.
  function playedFileAudioTrack(): FileAudioTrack | null {
    const attempt = attachedPlayback?.currentFormatAttempt
    if (attempt?.__typename !== 'ReadyPlaybackFormatAttempt') return null
    const { streamSession } = attempt
    const position = source?.tracks.read().audio.selected ?? null
    if (streamSession.__typename !== 'DirectPlayStreamSession' || position === null) return null
    if (position === streamSession.audioTrackPosition) return null
    return { position, fileTrackCount: streamSession.audioTracks.length }
  }

  function playsAnotherStreamThan(streamSessionId: string): boolean {
    return !cancelled && sessionId !== null && sessionId !== streamSessionId
  }

  function requestAudioTrackSwitch(input: SwitchPlaybackAudioTrackInput & ReplacedStreamSession) {
    return requestReplacement(async (signal) => {
      const result = await client.mutate({
        mutation: SwitchPlaybackAudioTrackDocument,
        variables: { input },
        fetchPolicy: 'no-cache',
        context: { playbackSessionId: input.playbackSessionId, fetchOptions: { signal } },
      })
      const payload = result.data?.switchPlaybackAudioTrack
      if (!payload?.playbackSession && !payload?.userErrors.length)
        throw new Error(AUDIO_SWITCH_LOST)
      return payload
    })
  }

  function requestSubtitleTrackSwitch(
    input: SwitchPlaybackSubtitleTrackInput & ReplacedStreamSession,
  ) {
    return requestReplacement(async (signal) => {
      const result = await client.mutate({
        mutation: SwitchPlaybackSubtitleTrackDocument,
        variables: { input },
        fetchPolicy: 'no-cache',
        context: { playbackSessionId: input.playbackSessionId, fetchOptions: { signal } },
      })
      return result.data?.switchPlaybackSubtitleTrack
    })
  }

  async function requestReplacement(
    send: (signal: AbortSignal) => Promise<ReplacementPayload | null | undefined>,
  ): Promise<ReplacementAnswer> {
    const deadline = new AbortController()
    const timer = setTimeout(() => deadline.abort(), PLAYBACK_START_TIMEOUT_MS)
    try {
      const payload = await send(AbortSignal.any([statusCancellation.signal, deadline.signal]))
      // The server keeps a session that already plays the chosen track, or that moved on.
      const snapshot = payload?.playbackSession ?? undefined
      const kept = isPlaybackUpdate(snapshot, playbackSessionId) && attachedStreamIn(snapshot)
      const playback = kept ? undefined : snapshot
      const refusal = payload?.userErrors[0]
      if (missesPlaybackSession(refusal))
        return { kind: 'missing', message: userErrorMessage(refusal) }
      if (refusal) return { kind: 'refused', message: userErrorMessage(refusal), playback }
      return playback ? { kind: 'started', playback } : { kind: 'kept', playback: snapshot }
    } catch (error) {
      // A request error may follow a switch the server made, so the status still settles it.
      return { kind: 'lost', error }
    } finally {
      clearTimeout(timer)
    }
  }

  // The source plays on after a replacement the server did not make, unless it failed meanwhile,
  // or a stall that outlasted its limit still lasts.
  function failAfterTheReplacement(pending: PendingReplacement) {
    if (pending.failed || (pending.stalled && stallStillLasts())) {
      stopStatusCheck()
      failSource()
      return
    }
    if (pending.formatFailure) void reportFormatFailure(pending.formatFailure, sourceGeneration)
  }

  function currentResumePoint(): ResumePoint {
    const playing = !playRequested || playingAsReported
    // No playback session starts at the end of the media, and a short copy holds nothing past its
    // real end. As the element does after its own end, playing where playback ended starts from
    // the top.
    if (
      video.ended ||
      (realEnd !== null && video.currentTime >= realEnd) ||
      (endedAtRealEnd && video.currentTime === endedPosition)
    ) {
      return { position: 0, playing }
    }
    return {
      position:
        video.readyState >= HTMLMediaElement.HAVE_METADATA
          ? video.currentTime
          : (startAt ?? video.currentTime),
      playing,
    }
  }

  function beginHandover() {
    if (sessionId) replacedStreams.add(sessionId)
    detachSource()
    sessionId = null
    startupDeadline.end()
    startupDeadline = createStartupDeadline(
      expireStartup,
      statusCheck ? undefined : checkMissingReadiness,
    )
    onSourcePhase({ at: 'starting' })
  }

  // Where the next stream should pick up: a resume still waiting for metadata stands.
  function resumePoint(): ResumePoint {
    if (resume) {
      return { ...resume }
    }
    return currentResumePoint()
  }

  function stopStatusCheck() {
    const previous = statusCheck
    statusCheck = undefined
    previous?.controller.abort()
  }

  // A caller that joins a running check waits for that check to settle. A check begun for a stream
  // that has since been detached discards what it reads, so a new check replaces it.
  function reconcilePlaybackStatus({
    generation,
    fatal,
    needsNewSession = false,
    lostSwitch = false,
  }: StreamFailure & {
    generation: number
    lostSwitch?: boolean
  }): Promise<void> {
    if (
      cancelled ||
      generation !== sourceGeneration ||
      reportingFormat ||
      !playbackSessionId ||
      endedAtRealEnd
    )
      return Promise.resolve()
    if (statusCheck && statusCheck.generation !== generation) stopStatusCheck()
    const joined = statusCheck
    const check = joined ?? startStatusCheck(fatal)
    // A read made before the stream needed a new playback session may predate a replacement.
    const escalated = needsNewSession && !check.needsNewSession
    check.fatal ||= fatal
    check.needsNewSession ||= needsNewSession
    if (joined && !lostSwitch && !escalated) return check.settled
    check.reading ??= new Set()
    // A read begun before the loss or the escalation can still name a stream since replaced.
    if (lostSwitch || escalated) changes++
    const before = changes
    void readPlaybackSession(playbackSessionId, check.controller.signal).then(
      (playback) => {
        if (statusCheck === check) receivePlayback(playback, 'query', before)
      },
      () => {
        if (statusCheck !== check || changes !== before) return
        if (check.needsNewSession) return startAgain()
        if (check.fatal) failSource()
        if (!waitingForStatus(check)) stopStatusCheck()
      },
    )
    return check.settled
  }

  function startStatusCheck(fatal: boolean): PlaybackStatusCheck {
    const controller = new AbortController()
    const check: PlaybackStatusCheck = {
      generation: sourceGeneration,
      controller,
      fatal,
      settled: new Promise<void>((resolve) => {
        const deadline = createStartupDeadline(() => {
          const startsAgain = check.needsNewSession
          if (!startsAgain && (check.fatal || waitingForStatus(check))) failSource()
          stopStatusCheck()
          if (startsAgain) startAgain()
        }, checkMissingReadiness)
        controller.signal.addEventListener(
          'abort',
          () => {
            deadline.end()
            check.reading?.forEach((resume) => resume())
            resolve()
          },
          { once: true },
        )
      }),
    }
    statusCheck = check
    return check
  }

  // The stream this player has attached, when the playback session still names it.
  function attachedStreamIn(
    playback: PlaybackSessionFieldsFragment | null | undefined,
    id = sessionId,
  ) {
    const attempt = playback?.currentFormatAttempt
    if (attempt?.__typename !== 'ReadyPlaybackFormatAttempt') return undefined
    return attempt.streamSession.id === id ? attempt.streamSession : undefined
  }

  function playOnToTheRealEnd(seconds: number, sourceFailed: boolean) {
    learnRealEnd(seconds)
    if (sourceFailed && !endedAtRealEnd) keepPlayingFromAStoppedSource()
  }

  // Buffered media plays on to the real end; a stall short of it needs the stream attached again.
  // A stream that stops before its first frame has played nothing, so attaching it again would
  // only repeat the failure.
  function keepPlayingFromAStoppedSource() {
    if (!firstFrameShown) {
      failSource()
      return
    }
    sourceStopped = true
    if (video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) restartStoppedSource()
  }

  function failSource() {
    detachSource()
    showFailure(PLAYBACK_FAILURE_MESSAGE)
  }

  function waitingForStatus(check: PlaybackStatusCheck) {
    const pick = latestAudioPick
    if (check.handover) return true
    if (!check.reading || !pick || pendingReplacement?.audio === pick) return false
    return queuedAudio.has(pick)
  }

  async function readPlaybackSession(id: string, signal: AbortSignal) {
    const result = await client.query({
      query: PlaybackSessionDocument,
      variables: { id },
      fetchPolicy: 'no-cache',
      // Apollo would otherwise join an identical read already on its way, which this signal cannot
      // abort, so a read that never answers would hold every later deadline open.
      context: { playbackSessionId: id, fetchOptions: { signal }, queryDeduplication: false },
    })
    const playback = result.data?.playbackSession
    return playback === null || isPlaybackUpdate(playback, id) ? playback : undefined
  }

  function showFailure(message: string) {
    startupDeadline.end()
    if (playbackSessionId) endPlayback()
    failPlayback(message)
  }

  // Detaching a stream pauses the element, but the viewer can have played it before one attached.
  // Retry still plays then, so the timeline must not take this pause for the viewer's.
  function failPlayback(message: string) {
    if (!video.paused) {
      resume = resumePoint()
      timeline.detach()
      video.pause()
    }
    onSourcePhase({ at: 'failed', message })
  }

  function releaseSession(): Promise<void> {
    if (cleanupInFlight) {
      return cleanupInFlight
    }
    cleanupInFlight = finishCleanup().finally(() => {
      cleanupInFlight = undefined
    })
    return cleanupInFlight
  }

  async function finishCleanup() {
    await startup
    await previousCleanup?.()
    previousCleanup = undefined
    const deadline = setTimeout(() => reportCancellation.abort(), TIMELINE_CLEANUP_TIMEOUT_MS)
    await timelineReports.finally(() => clearTimeout(deadline))
    // A destroy that failed while the page was hidden leaves the ID in place for this one to retry.
    await destroyOnLeavingPage
    if (playbackSessionId) {
      await destroySession(playbackSessionId)
      playbackSessionId = null
      sessionId = null
    }
    window.removeEventListener('pagehide', destroyBeforeThePageGoes)
    if (pendingCleanups.get(client) === releaseSession) {
      pendingCleanups.delete(client)
    }
  }

  // The server keeps a playback session as it is while a replacement stores no media segment yet,
  // which a first frame shows it has. A source attached in place of one with none takes the wait on.
  function waitForTheFirstFrame() {
    // Paused playback can reach metadata without loading a frame or starting a stall.
    // Expiry releases the queue. Only loadeddata confirms playback.
    firstFrameDeadline = createStartupDeadline(stopWaitingForTheFirstFrame)
    if (releaseFirstFrameWaiters) return
    firstFrameOfSource = new Promise((resolve) => {
      releaseFirstFrameWaiters = resolve
    })
  }

  function stopWaitingForTheFirstFrame() {
    firstFrameDeadline?.end()
    releaseFirstFrameWaiters?.()
    releaseFirstFrameWaiters = null
  }

  function detachSource() {
    // Releasing the stream also pauses the element, so the resume point is read first: a playback
    // that takes this one's place, even after a failure, resumes where this one was, playing or
    // paused as it was.
    resume = resumePoint()
    sourceGeneration += 1
    pendingReplacement = undefined
    firstFrameDeadline?.end()
    clearStallLimit()
    // Releasing the stream rewinds the element; the timeline must not record the rewind.
    timeline.detach()
    source?.detach()
    source = null
  }

  function requestCleanup() {
    // A failed or pending destroy retains ownership; a later startup can retry the same cleanup.
    pendingCleanups.set(client, releaseSession)
    void releaseSession().catch(() => undefined)
  }

  function endPlayback() {
    stopFollowing?.()
    cancelled = true
    releaseDeliveryWaiters(false)
    statusCancellation.abort()
    stopStatusCheck()
    startupDeadline.end()
    stopWaitingForTheFirstFrame()
  }

  // The browser cancels an ordinary request as it unloads the page, so the destroy goes out at once
  // with keepalive, ahead of any reports. Playback listens until its session is released, because a
  // stopped one may still hold it after the Player has gone.
  function destroyBeforeThePageGoes() {
    // A report that reaches the server after the destroy only meets a closed session.
    reportCancellation.abort()
    const id = playbackSessionId
    if (!id || destroyingOnLeavingPage) {
      return
    }
    destroyingOnLeavingPage = true
    destroyOnLeavingPage = destroySession(id, { keepalive: true })
      .then(
        () => {
          playbackSessionId = null
        },
        () => undefined,
      )
      .finally(() => {
        destroyingOnLeavingPage = false
      })
  }
  window.addEventListener('pagehide', destroyBeforeThePageGoes)

  function leavePage(): ResumePoint | undefined {
    const left = cancelled ? undefined : resumePoint()
    endPlayback()
    detachSource()
    destroyBeforeThePageGoes()
    requestCleanup()
    return left
  }

  return {
    stop: () => {
      endPlayback()
      reportStopped(() => unacknowledgedEndPosition)
      reportStopped(() => lastKnownPosition)
      detachSource()
      requestCleanup()
    },
    resumePoint,
    seek,
    leavePage,
    switchSubtitleTrack,
    withdrawSubtitleSwitches: () => {
      subtitleSwitchGeneration += 1
      subtitleCaution.pick()
    },
  }
}

// Resolves undefined once the signal aborts; a signal aborted before the call waits for the work.
function unlessAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const abandon = () => resolve(undefined)
    signal.addEventListener('abort', abandon, { once: true })
    void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abandon))
  })
}

type TimelineHandler = (video: HTMLVideoElement) => void

function refetchWatchedQuery(query: ObservableQuery) {
  // UI refreshes must not hold the report queue or session disposal open.
  void query.refetch().catch(() => undefined)
  return false
}

function attachTimeline(
  video: HTMLVideoElement,
  handlers: {
    onLoadedMetadata: TimelineHandler
    onTimeUpdate: TimelineHandler
    onPlay: TimelineHandler
    onPause: TimelineHandler
    onSeeking: TimelineHandler
    onSeeked: TimelineHandler
    onPlaying: TimelineHandler
    onWaiting: TimelineHandler
    onEnded: TimelineHandler
  },
): { detach: () => void } {
  const onLoadedMetadata = () => handlers.onLoadedMetadata(video)
  const onTimeUpdate = () => handlers.onTimeUpdate(video)
  const onPlay = () => handlers.onPlay(video)
  const onPause = () => handlers.onPause(video)
  const onSeeking = () => handlers.onSeeking(video)
  const onSeeked = () => handlers.onSeeked(video)
  const onPlaying = () => handlers.onPlaying(video)
  const onWaiting = () => handlers.onWaiting(video)
  const onEnded = () => handlers.onEnded(video)
  video.addEventListener('loadedmetadata', onLoadedMetadata)
  video.addEventListener('timeupdate', onTimeUpdate)
  video.addEventListener('play', onPlay)
  video.addEventListener('pause', onPause)
  video.addEventListener('seeking', onSeeking)
  video.addEventListener('seeked', onSeeked)
  video.addEventListener('playing', onPlaying)
  video.addEventListener('waiting', onWaiting)
  video.addEventListener('ended', onEnded)
  return {
    detach: () => {
      video.removeEventListener('loadedmetadata', onLoadedMetadata)
      video.removeEventListener('timeupdate', onTimeUpdate)
      video.removeEventListener('play', onPlay)
      video.removeEventListener('pause', onPause)
      video.removeEventListener('seeking', onSeeking)
      video.removeEventListener('seeked', onSeeked)
      video.removeEventListener('playing', onPlaying)
      video.removeEventListener('waiting', onWaiting)
      video.removeEventListener('ended', onEnded)
    },
  }
}

interface StartupDeadline {
  end: () => void
  hold: () => void
  rearm: () => void
  /** How long playback has left to start; unlimited while the deadline is held or has ended. */
  remainingMs: () => number
}

type StartupPhase =
  | { at: 'armed'; timer: ReturnType<typeof setTimeout>; expiresAt: number }
  | { at: 'held' }
  | { at: 'ended' }

function createStartupDeadline(onExpired: () => void, beforeExpiry?: () => void): StartupDeadline {
  const check = beforeExpiry && setTimeout(beforeExpiry, PLAYBACK_START_TIMEOUT_MS - 1_000)
  let phase = arm()

  function arm(): StartupPhase {
    const timer = setTimeout(() => {
      phase = { at: 'ended' }
      onExpired()
    }, PLAYBACK_START_TIMEOUT_MS)
    return { at: 'armed', timer, expiresAt: performance.now() + PLAYBACK_START_TIMEOUT_MS }
  }

  return {
    end: () => {
      clearTimeout(check)
      if (phase.at === 'armed') {
        clearTimeout(phase.timer)
      }
      phase = { at: 'ended' }
    },
    hold: () => {
      clearTimeout(check)
      if (phase.at !== 'armed') {
        return
      }
      clearTimeout(phase.timer)
      phase = { at: 'held' }
    },
    rearm: () => {
      if (phase.at !== 'held') {
        return
      }
      phase = arm()
    },
    remainingMs: () =>
      phase.at === 'armed' ? phase.expiresAt - performance.now() : Number.POSITIVE_INFINITY,
  }
}

function refusedTheStartPosition(payload: PlaybackSessionPayload | undefined): boolean {
  return (
    payload?.userErrors.some((refusal) => refusal.__typename === 'StartPositionOutOfRangeError') ??
    false
  )
}

type StreamSession = Extract<
  PlaybackSessionFieldsFragment['currentFormatAttempt'],
  { __typename: 'ReadyPlaybackFormatAttempt' }
>['streamSession']

function startingAudioOf(
  streamSession: StreamSession,
  kept: FileAudioTrack | null,
): StartingAudioTrack | null {
  if (!kept || streamSession.__typename !== 'HlsStreamSession') return null
  const replacementPositions = streamSession.replacementAudioTracks.map(({ position }) => position)
  return { ...kept, replacementPositions }
}

// A stream session lists each track that it leaves to another stream session as a replacement
// audio track.
function deliversAudioTrack(
  playback: PlaybackSessionFieldsFragment | null | undefined,
  position: number,
): boolean {
  const attempt = playback?.currentFormatAttempt
  if (attempt?.__typename !== 'ReadyPlaybackFormatAttempt') return false
  const { streamSession } = attempt
  if (streamSession.__typename !== 'HlsStreamSession') return false
  return !streamSession.replacementAudioTracks.some((track) => track.position === position)
}

// A stream session plays a subtitle switch's track when it burns in the image track asked for, or
// burns in none and lists the text track asked for. Off goes on beside a forced image track, which
// the server burns in by itself.
function deliversSubtitles(
  playback: PlaybackSessionFieldsFragment | null | undefined,
  position: number | null,
): boolean {
  const attempt = playback?.currentFormatAttempt
  if (!playback || attempt?.__typename !== 'ReadyPlaybackFormatAttempt') return false
  const { streamSession } = attempt
  const burnedIn =
    streamSession.__typename === 'HlsStreamSession'
      ? streamSession.burnedInSubtitleTrackPosition
      : null
  if (burnedIn !== null) {
    return burnedIn === position || (position === null && forcedImageTrack(playback, burnedIn))
  }
  return (
    position === null || streamSession.subtitleTracks.some((track) => track.position === position)
  )
}

function forcedImageTrack(playback: PlaybackSessionFieldsFragment, position: number): boolean {
  return playback.imageSubtitleTracks.some((track) => track.position === position && track.forced)
}

// Only an HLS copy can run short of its advertised end; a source file ends where its media ends.
function mediaEndOf(stream: StreamSession | undefined): number | null | undefined {
  if (stream?.__typename !== 'HlsStreamSession') return undefined
  return stream.mediaEndSeconds
}

function refusalMessage(payload: PlaybackSessionPayload | undefined): string {
  const refusal = payload?.userErrors[0]
  if (!refusal || DECLARATION_REFUSAL_TYPENAMES.has(refusal.__typename)) {
    return PLAYBACK_FAILURE_MESSAGE
  }
  return userErrorMessage(refusal)
}

function ignoreRefusedStart() {
  // A browser may refuse to start playback until the viewer interacts with the page, and a released
  // stream interrupts the start. The element stays paused either way, and the controls show it.
}

function missesPlaybackSession(refusal: UserErrorLike | undefined): refusal is UserErrorLike {
  return refusal?.__typename === 'PlaybackSessionClosedError'
}

interface StreamSource {
  detach: () => void
  tracks: TrackSource
  /** The playlist's target segment duration, when the player can read it. */
  segmentSeconds: () => number | undefined
  sourceStats: () => SourceStats
}

/** A failed stream request: fatal once hls.js stops retrying it. */
interface StreamFailure {
  fatal: boolean
  /** Only a new playback session can play on, unless the status names a replacement or the end. */
  needsNewSession?: boolean
}

interface StreamSourceOptions {
  /** Where hls.js starts to load the stream; without one, it starts where the playlist does. */
  startPositionSeconds?: number
  onFatal: () => void
  onFirstFrame: () => void
  onFormatFailure: (reason: PlaybackFormatFailure) => void
  onStatusRequired: (failure: StreamFailure) => void
  /** The stream delivered a video or audio segment. */
  onDelivered: () => void
  /** Runs `reload`, which loads the element's stream again, and resumes where the viewer was. */
  onReload: (reload: () => void) => void
  /** The element failed to load its stream; the returned function runs once the cause is known. */
  onLoadFailed: () => () => void
  retryPeriod: RetryPeriod
  startupDeadline: StartupDeadline
  videoPreference: VideoSelectionOption
}

interface HlsSourceOptions extends StreamSourceOptions {
  /** The file's audio track whose rendition the stream starts on; null for the playlist's default. */
  startingAudio: StartingAudioTrack | null
  onSubtitlesFailed: () => void
  onSubtitlesLoaded: () => void
}

const PLAYHEAD_EVENTS = ['timeupdate', 'seeking'] as const

function offeringReplacementAudioTracks(
  source: StreamSource,
  offer: Parameters<typeof replacementAudioTrackSource>[1],
): StreamSource {
  return { ...source, tracks: replacementAudioTrackSource(source.tracks, offer) }
}

// The stream URL carries the playback ?t= token; relative segment requests inherit it.
function attach(video: HTMLVideoElement, url: string, options: HlsSourceOptions): StreamSource {
  if (!Hls.isSupported()) {
    return attachNative(video, url, options)
  }
  const failSubtitles = (rendition: number) => {
    if (tracks.stopFailedSubtitles(rendition)) options.onSubtitlesFailed()
  }
  const hls: Hls = new Hls({
    ...hlsPlaybackConfig({
      player: () => hls,
      videoPreference: options.videoPreference,
      onSubtitleRenditionFailed: failSubtitles,
      retryPeriod: options.retryPeriod,
    }),
    // The metadata loads with the first segment, too late for the element's seek to choose it. The
    // server writes no EXT-X-START for a stream session that replaces one that has played.
    startPosition: options.startPositionSeconds ?? -1,
  })
  const tracks = hlsTrackSource({
    hls,
    createDeadline: createStartupDeadline,
    startingAudio: options.startingAudio,
  })
  stepDownFromASlowFirstSegment({
    hls,
    video,
    // A retry period holds the startup deadline and ends the start itself when it runs out.
    startupRemainingMs: () =>
      Math.min(options.startupDeadline.remainingMs(), options.retryPeriod.remainingMs()),
  })
  hls.on(Hls.Events.AUDIO_TRACK_SWITCHED, (_event, { id, attrs }) => {
    tracks.audioSwitched(id, attrs.NAME)
  })
  hls.on(Hls.Events.FRAG_LOADED, (_event, { frag }) => {
    if (frag.type !== PlaylistLevelType.SUBTITLE) options.onDelivered()
  })
  // hls.js loads no segment of a rendition after one whose text it cannot read.
  hls.on(Hls.Events.SUBTITLE_FRAG_PROCESSED, (_event, { success, frag }) => {
    if (frag.level !== hls.subtitleTrack) return
    if (success) {
      options.onSubtitlesLoaded()
      return
    }
    failSubtitles(frag.level)
  })
  hls.on(Hls.Events.ERROR, (_event, data) => {
    if (data.context?.type === LoaderContextType.AUDIO_TRACK && data.context.id !== null)
      tracks.audioFailed(data.context.id)
    if (data.frag?.type === PlaylistLevelType.AUDIO) tracks.audioFailed(data.frag.level)
    const status = data.type === Hls.ErrorTypes.NETWORK_ERROR ? data.response?.code : undefined
    const restarting = failsDuringRestart(status)
    if (status === 404 || status === 503) {
      const gone = status === 404 && !loadsSubtitles(data)
      options.onStatusRequired({ fatal: data.fatal, needsNewSession: gone })
      return
    }
    // The server holds a segment request past a short copy's real end, and a restarted server
    // instance may not have started the playback session again. Only the playback status can
    // tell a request that never ends, or one that outlasted the restart, from a failure.
    if (data.fatal && (restarting || data.details === Hls.ErrorDetails.FRAG_LOAD_TIMEOUT)) {
      options.onStatusRequired({ fatal: true })
      return
    }
    if (!data.fatal) {
      return
    }
    if (isUnsupportedFormat(data)) {
      options.onFormatFailure('UNSUPPORTED_FORMAT')
      return
    }
    options.onFatal()
  })
  const onVideoError = () => handleVideoError(video, options)
  video.addEventListener('error', onVideoError)
  video.addEventListener('loadedmetadata', options.startupDeadline.end)
  video.addEventListener('loadeddata', options.onFirstFrame, { once: true })
  hls.loadSource(url)
  hls.attachMedia(video)
  return {
    detach: () => {
      tracks.stopSwitchingAudio()
      video.removeEventListener('loadeddata', options.onFirstFrame)
      video.removeEventListener('loadedmetadata', options.startupDeadline.end)
      video.removeEventListener('error', onVideoError)
      options.retryPeriod.stop()
      hls.destroy()
    },
    tracks,
    segmentSeconds: () => hls.latestLevelDetails?.targetduration,
    sourceStats: () => hlsSourceStats(hls),
  }
}

function hlsSourceStats(hls: Hls): SourceStats {
  const level: Level | undefined = hls.levels[hls.currentLevel]
  const audio: MediaPlaylist | undefined = hls.audioTracks[hls.audioTrack]
  // CHANNELS leads with the channel count, as in "6" or "16/JOC".
  const channels = Number.parseInt(audio?.channels ?? '', 10)
  return {
    variant: level && {
      height: level.height,
      bitrate: level.bitrate,
      step: 1 + hls.levels.filter((other) => other.bitrate > level.bitrate).length,
      steps: hls.levels.length,
    },
    bandwidthEstimate: Number.isFinite(hls.bandwidthEstimate) ? hls.bandwidthEstimate : undefined,
    videoCodec: level?.videoCodec,
    dolbyVision: level && namesDolbyVision([level.videoCodec, level.supplemental?.videoCodec]),
    audioCodec: audio?.audioCodec ?? level?.audioCodec,
    audioChannels: Number.isNaN(channels) ? undefined : channels,
  }
}

// The sample entries under which a codec string names Dolby Vision, such as dvh1.08.06.
const DOLBY_VISION_ENTRIES = new Set(['dvh1', 'dvhe', 'dav1', 'dvav', 'dva1'])

function namesDolbyVision(codecs: readonly (string | undefined)[]): boolean {
  return codecs.some((codec) => DOLBY_VISION_ENTRIES.has(codec?.split('.')[0] ?? ''))
}

// The element reports its own figures; nothing else reads a native or source file stream.
function noSourceStats(): SourceStats {
  return {}
}

function handleVideoError(video: HTMLVideoElement, options: StreamSourceOptions) {
  switch (video.error?.code) {
    case 3:
      options.onFormatFailure('DECODE_ERROR')
      return
    case 4:
      options.onStatusRequired({ fatal: true })
      return
    default:
      options.onFatal()
  }
}

function isUnsupportedFormat(data: ErrorData): boolean {
  if (data.type !== Hls.ErrorTypes.MEDIA_ERROR) return false
  switch (data.details) {
    case Hls.ErrorDetails.MANIFEST_INCOMPATIBLE_CODECS_ERROR:
    case Hls.ErrorDetails.BUFFER_INCOMPATIBLE_CODECS_ERROR:
      return true
    case Hls.ErrorDetails.BUFFER_ADD_CODEC_ERROR:
      return data.error.name === 'NotSupportedError'
    default:
      return false
  }
}

const STREAM_CHECK_TIMEOUT_MS = 10_000
// The element does not retry a failed load itself, so the player loads the stream again this often.
const ELEMENT_RETRY_DELAY_MS = 2_000

// MediaError's codes, which not every environment defines as constants.
const MEDIA_ERR_NETWORK = 2
const MEDIA_ERR_DECODE = 3
const MEDIA_ERR_SRC_NOT_SUPPORTED = 4

// Direct play hands the source file to the element, which reads it with byte-range requests. The
// element has parsed the file's header by its metadata, so startup ends there, even when the
// browser withholds the first frame until the viewer presses play.
interface SourceFile {
  streamUrl: string
  /** The audio track the stream decision names among the file's audio tracks; null for none. */
  audioTrackPosition: number | null
  /** The file's audio tracks as the server lists them, in stream order. */
  audioTracks: readonly ListedAudioTrack[]
}

interface SourceFileOptions extends StreamSourceOptions {
  /** Whether the element lists the file's audio tracks and switches between them itself. */
  selectsAudioTrack: boolean
  /**
   * Moves playback to another audio track of the file, for an element that cannot switch, and
   * resolves whether it moved.
   */
  onChooseAudio: (position: number) => Promise<boolean>
}

function attachSourceFile(
  video: HTMLVideoElement,
  { streamUrl: url, audioTrackPosition, audioTracks }: SourceFile,
  options: SourceFileOptions,
): StreamSource {
  const { startupDeadline, selectsAudioTrack, onChooseAudio } = options
  const detached = new AbortController()
  const onVideoError = elementLoadErrorListener({
    video,
    url,
    // The file's first byte tells a file that arrives from a refusal.
    checkHeaders: { Range: 'bytes=0-0' },
    options,
    signal: detached.signal,
    onUnopenable: () => options.onFormatFailure('UNSUPPORTED_FORMAT'),
    onRefused: options.onFatal,
  })
  // The element starts the file's default audio track, which can differ from the named one. It
  // lists the file's tracks in the file's order. An element that cannot switch plays the track the
  // server direct-plays the file for, so only the server's list names the others.
  const elementTracks = selectsAudioTrack
    ? elementTracksStartingOn(video, detached.signal, (listed) =>
        audioTrackPosition !== null && audioTrackPosition < listed ? audioTrackPosition : null,
      )
    : { tracks: nativeTrackSource(video, detached.signal), stop: () => undefined }
  const tracks: TrackSource = selectsAudioTrack
    ? elementTracks.tracks
    : listedAudioTrackSource(elementTracks.tracks, {
        audioTracks,
        playing: audioTrackPosition,
        onChooseAudio,
      })
  video.addEventListener('error', onVideoError)
  video.addEventListener('loadedmetadata', startupDeadline.end)
  const stopCrediting = creditMediaWhereTheElementPlays(video, options)
  video.src = url
  return {
    detach: () => {
      detached.abort()
      options.retryPeriod.stop()
      video.removeEventListener('error', onVideoError)
      video.removeEventListener('loadedmetadata', startupDeadline.end)
      elementTracks.stop()
      stopCrediting()
      releaseElementSource(video)
    },
    tracks,
    segmentSeconds: () => undefined,
    sourceStats: noSourceStats,
  }
}

// Only by the first frame does the element list a stream's audio tracks completely, and each load
// lists them anew, so each load's first frame selects the starting track or the viewer's pick.
function elementTracksStartingOn(
  video: HTMLVideoElement,
  detached: AbortSignal,
  startingTrack: (listed: number) => number | null,
): { tracks: TrackSource; stop: () => void } {
  const elementTracks = nativeTrackSource(video, detached)
  let picked: number | null = null
  const selectTrackToPlay = () => {
    const id = picked ?? startingTrack(elementTracks.read().audio.options.length)
    if (id !== null) void elementTracks.selectAudio(id)
  }
  video.addEventListener('loadeddata', selectTrackToPlay)
  return {
    tracks: {
      ...elementTracks,
      selectAudio: (id) => {
        picked = id
        return elementTracks.selectAudio(id)
      },
    },
    stop: () => video.removeEventListener('loadeddata', selectTrackToPlay),
  }
}

// The opening bytes of a load arrive before the element seeks where the viewer was, and the range
// there can still fail, so only data at the element's position counts as delivered media.
function creditMediaWhereTheElementPlays(
  video: HTMLVideoElement,
  { onFirstFrame, onDelivered }: StreamSourceOptions,
): () => void {
  let firstFrameCredited = false
  const credit = () => {
    if (video.seeking || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return
    if (!firstFrameCredited) onFirstFrame()
    firstFrameCredited = true
    onDelivered()
  }
  video.addEventListener('loadeddata', credit)
  video.addEventListener('seeked', credit)
  return () => {
    video.removeEventListener('loadeddata', credit)
    video.removeEventListener('seeked', credit)
  }
}

interface ElementLoad {
  video: HTMLVideoElement
  url: string
  /** The headers of the request that asks the server for the stream after the element fails. */
  checkHeaders: HeadersInit
  options: StreamSourceOptions
  signal: AbortSignal
  /** The server delivers the stream, which the element still cannot open. */
  onUnopenable: () => void
  /** The server refuses the stream, as it does not while it restarts. */
  onRefused: (code: number) => void
}

/** What the server answers for a stream that the element failed to load. */
type StreamAnswer = 'gone' | 'unavailable' | 'delivered' | 'refused'

function elementLoadErrorListener(load: ElementLoad): () => void {
  const { retryPeriod } = load.options
  const retry = retryingTheElementLoad(load.video, load.options, load.signal)
  // The server can answer again between a failed load and the question, so a delivered stream
  // loads once more before it counts as unopenable, unless the status names a replacement or the
  // end. Media that arrives allows another load.
  let deliveredStreamLoadedAgain = false
  const onUnopenable = () => {
    if (deliveredStreamLoadedAgain) {
      load.onUnopenable()
      return
    }
    deliveredStreamLoadedAgain = true
    load.options.onStatusRequired({ fatal: false })
    retry()
  }
  return () => {
    if (!retryPeriod.active()) deliveredStreamLoadedAgain = false
    void handleElementLoadError({ ...load, onUnopenable }, retry)
  }
}

// The element names neither the status nor the cause of a failed load, so the player asks the
// server for the stream. Only a stream that the server delivers can count against its format.
async function handleElementLoadError(load: ElementLoad, retry: () => void) {
  const answered = load.options.onLoadFailed()
  try {
    await classifyElementLoadError(load, retry)
  } finally {
    answered()
  }
}

async function classifyElementLoadError(
  { video, url, checkHeaders, options, signal, onUnopenable, onRefused }: ElementLoad,
  retry: () => void,
) {
  const code = video.error?.code
  if (code === MEDIA_ERR_DECODE) {
    options.onFormatFailure('DECODE_ERROR')
    return
  }
  if (code !== MEDIA_ERR_NETWORK && code !== MEDIA_ERR_SRC_NOT_SUPPORTED) {
    options.onFatal()
    return
  }
  // The wait for the answer counts against the retry period, which holds startup meanwhile.
  options.retryPeriod.failed()
  const answer = await askForStream(url, checkHeaders, signal)
  if (signal.aborted) return
  switch (answer) {
    case 'gone':
      options.onStatusRequired({ fatal: true, needsNewSession: true })
      return
    case 'unavailable':
      retry()
      return
    case 'delivered':
      if (code === MEDIA_ERR_NETWORK) {
        retry()
        return
      }
      onUnopenable()
      return
    case 'refused':
      onRefused(code)
  }
}

// The same retry period as hls.js's own retries, and the same new playback session once it ends.
function retryingTheElementLoad(
  video: HTMLVideoElement,
  options: StreamSourceOptions,
  detached: AbortSignal,
): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  detached.addEventListener('abort', () => clearTimeout(timer), { once: true })
  return () => {
    const { retryPeriod } = options
    clearTimeout(timer)
    // The status read that ended the period decides what plays on, even once a load is due.
    timer = setTimeout(() => {
      if (retryPeriod.retries()) options.onReload(() => video.load())
    }, ELEMENT_RETRY_DELAY_MS)
  }
}

// Only a stream whose first byte arrives within the deadline counts as delivered; headers alone
// prove nothing. An HTML page is a gateway's sign-in or error page, but other types count: a proxy
// may rewrite them.
async function askForStream(
  url: string,
  headers: HeadersInit,
  signal: AbortSignal,
): Promise<StreamAnswer> {
  const check = new AbortController()
  const deadline = setTimeout(() => check.abort(), STREAM_CHECK_TIMEOUT_MS)
  try {
    const stopped = AbortSignal.any([signal, check.signal])
    const response = await fetch(new URL(url, window.location.href), {
      headers,
      credentials: 'same-origin',
      signal: stopped,
    })
    if (response.status === 404) return 'gone'
    if (failsDuringRestart(response.status)) return 'unavailable'
    const delivered =
      response.ok && !isHtmlPage(response) && (await hasFirstByte(response, stopped))
    return delivered ? 'delivered' : 'refused'
  } catch {
    return 'unavailable'
  } finally {
    clearTimeout(deadline)
  }
}

function isHtmlPage(response: Response): boolean {
  return /^text\/html\b/i.test(response.headers.get('Content-Type') ?? '')
}

// Not every fetch ties an aborted request's body to its signal, so the signal cancels the read.
async function hasFirstByte(response: Response, stopped: AbortSignal): Promise<boolean> {
  const reader = response.body?.getReader()
  if (!reader) {
    return false
  }
  const cancel = () => void reader.cancel().catch(() => undefined)
  stopped.addEventListener('abort', cancel, { once: true })
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) {
        return false
      }
      if (value.byteLength > 0) {
        return true
      }
    }
  } finally {
    stopped.removeEventListener('abort', cancel)
    cancel()
  }
}

// The same reset hls.js performs on detach: the element stops fetching the stream.
function releaseElementSource(video: HTMLVideoElement) {
  video.removeAttribute('src')
  video.load()
}

// Without MSE the element plays HLS itself and reports failure only through its error event.
function attachNative(
  video: HTMLVideoElement,
  url: string,
  options: HlsSourceOptions,
): StreamSource {
  const { startupDeadline, startingAudio } = options
  const detached = new AbortController()
  const elementTracks = elementTracksStartingOn(video, detached.signal, (listed) =>
    renditionOfFileAudioTrack(startingAudio, listed),
  )
  // A stream the element cannot open may have ended or been replaced, which only the status names.
  const requireStatus = () => options.onStatusRequired({ fatal: true })
  const onVideoError = elementLoadErrorListener({
    video,
    url,
    checkHeaders: {},
    options,
    signal: detached.signal,
    onUnopenable: requireStatus,
    onRefused: (code) =>
      code === MEDIA_ERR_SRC_NOT_SUPPORTED ? requireStatus() : options.onFatal(),
  })
  // WebKit loads metadata from the playlists alone, so startup ends on the first frame. A browser
  // may withhold that frame until the viewer presses play, so a suspend while paused holds startup
  // until then. A playing element that suspends is still owed its first frame.
  const holdWhilePaused = () => {
    if (video.paused) {
      startupDeadline.hold()
    }
  }
  // The retry period holds startup until it ends, even when a Play falls within it.
  const rearmOutsideTheRetryPeriod = () => {
    if (!options.retryPeriod.active()) startupDeadline.rearm()
  }
  video.addEventListener('error', onVideoError)
  video.addEventListener('loadeddata', startupDeadline.end)
  const stopCrediting = creditMediaWhereTheElementPlays(video, options)
  video.addEventListener('suspend', holdWhilePaused)
  video.addEventListener('play', rearmOutsideTheRetryPeriod)
  video.src = url
  return {
    detach: () => {
      detached.abort()
      options.retryPeriod.stop()
      video.removeEventListener('error', onVideoError)
      video.removeEventListener('loadeddata', startupDeadline.end)
      elementTracks.stop()
      stopCrediting()
      video.removeEventListener('suspend', holdWhilePaused)
      video.removeEventListener('play', rearmOutsideTheRetryPeriod)
      releaseElementSource(video)
    },
    tracks: elementTracks.tracks,
    segmentSeconds: () => undefined,
    sourceStats: noSourceStats,
  }
}
