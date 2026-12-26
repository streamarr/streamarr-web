import {
  type DirectPlayAudioTrack,
  H264_FULL_HD,
  OFFERED_FOR_FULL_HD,
  type PlaybackChoices,
  playbackDecision,
  servedDecision,
  readyDirectPlaySession,
  readyPlaybackSession,
  destroyedPlaybackSession,
} from '../test/playbackSession'
import { useAuth } from '../auth/AuthProvider'
import { useApolloClient } from '@apollo/client/react'
import { deferred } from '../test/deferred'
import { act, cleanup, configure, fireEvent, screen, waitFor, within } from '@testing-library/react'
import type { UserEvent } from '@testing-library/user-event'
import { HttpResponse, graphql, http } from 'msw'
import { StrictMode, useEffect, useState } from 'react'
import { afterEach, assert, beforeEach, describe, expect, it, vi } from 'vitest'
import { type FakeHlsTrack, hls, resetFakeHls } from '../test/fakeHls'
import {
  fakeNetworkLoader,
  forwardBuffer,
  hlsConfigWith,
  segmentCallbacks,
  segmentContext,
  segmentLoadConfiguration,
} from '../test/fakeNetworkLoader'
import {
  type FakeAudioTrack,
  type FakeTextTrack,
  forgetTracks,
  giveElementTracks,
  listTracks,
} from '../test/mediaTracks'
import {
  IPHONE_SAFARI_HEVC_ANSWER,
  IPHONE_SAFARI_USER_AGENT,
  MINIMAL_DECLARATION,
  playbackPlatformFixture,
  smoothUpToFullHd,
} from '../test/playbackCapabilities'
import { answerDelivered, answerWith, networkFailure } from '../test/graphqlResponses'
import {
  languagePreferenceFixture,
  profileLanguagesFixture,
  selectedProfileLanguages,
} from '../test/languageFixtures'
import { SOCKET_RECONNECT_DEADLINE_MS, serveGraphqlSocket } from '../test/graphqlSocket'
import { renderWithProviders } from '../test/render'
import { server } from '../test/server'
import type {
  ClientCapabilityDeclarationInput,
  CreatePlaybackSessionInput,
  DecisionReason,
  PlaybackDecisionFieldsFragment,
  PlaybackFormatChange,
  PlaybackSessionFieldsFragment,
  PlayerSubtitleModesQuery,
  PlayerSubtitleModesQueryVariables,
  ReportPlaybackFormatFailureInput,
  SetLanguageOverrideInput,
  SetLanguageOverrideMutation,
  SetLanguageOverrideMutationVariables,
  SubtitleExtractionFieldsFragment,
  SubtitleMode,
  SwitchPlaybackAudioTrackInput,
  StreamingOptionsInput,
  SwitchPlaybackAudioTrackMutation,
  SwitchPlaybackSubtitleTrackInput,
  SwitchPlaybackSubtitleTrackMutation,
  VideoQuality,
  VideoRange,
} from '../graphql/generated/graphql'
import type { PlaybackPlatform } from './playbackCapabilities'
import { Player } from './Player'
import type { LayerSubtitle, SessionSubtitles, SubtitleLayer } from './subtitleLayer'

vi.mock('hls.js', async () => (await import('../test/fakeHls')).hlsModule)

const withoutDecodingInfo = () => playbackPlatformFixture()
// WebKit lists a direct-played file's audio tracks on the element and switches between them.
const selectingAudioTracks = () => playbackPlatformFixture({ selectsAudioTrackInDirectPlay: true })
const STREAM_URL = '/api/stream/abcd/multivariant.m3u8?t=playback-token'
const ORIGINAL_EXPLANATION =
  "This video couldn't play in its original form, so Quality changed to Auto."
const FIXED_QUALITY_EXPLANATION =
  "This video couldn't play in its original form at this quality, so a converted version is playing."
const DOLBY_VISION_EXPLANATION =
  "This video couldn't play in Dolby Vision, so the HDR version is playing."
const AUDIO_TRACK_SWITCHED_EXPLANATION =
  'The audio track you chose plays in a converted version, so Quality changed to Auto.'
const HDR_NOT_PLAYED_EXPLANATION =
  "This video couldn't play in HDR at this quality, so it's playing in SDR."
const HDR_NOT_KEPT_EXPLANATION =
  "This video couldn't stay in HDR at this quality, so it's playing in SDR."
const AUTO_HDR_NOT_KEPT_EXPLANATION = "This video couldn't stay in HDR, so it's playing in SDR."
const AUDIO_SWITCH_LOST = "The server didn't answer, so the audio didn't change."
const SDR_REFUSED_EXPLANATION =
  "This video couldn't play in SDR at this quality, so it's playing in HDR."
const ORIGINAL_CHANGED_TO_AUTO: Partial<PlaybackChoices> = {
  requestedChoice: 'ORIGINAL',
  playbackChoice: 'AUTO',
  formatChange: 'COPY_FAILED',
}
const FIXED_QUALITY_CONVERTED: Partial<PlaybackChoices> = {
  requestedChoice: 'HIGH_720P',
  playbackChoice: 'HIGH_720P',
  formatChange: 'COPY_FAILED',
}
const SESSION = { id: 'sess-1', streamUrl: STREAM_URL, transcodeMode: 'REMUX' } as const
const DECLARATION_REFUSAL = 'capabilities.video[0].maxWidth must be above zero.'
const CAPACITY_REFUSAL = 'Every transcode slot is busy. Try again in a moment.'
const ID_IN_USE = 'Another playback session already uses this ID. Start playback again.'
const INVALID_PLAN =
  "This video can't be played right now. Ask your server admin to check the server logs."
const FAILED_ATTEMPT_ERRORS = [
  {
    error: { __typename: 'PlaybackInvalidSpecificationError', message: INVALID_PLAN },
    shown: INVALID_PLAN,
  },
  {
    error: { __typename: 'PlaybackFutureFailureError', message: 'A failure added later.' },
    shown: 'A failure added later.',
  },
  {
    error: { __typename: 'PlaybackFutureFailureError' },
    shown: "This video can't be played right now. Try again later.",
  },
]

function failedPlaybackSession(error: { __typename: string; message?: string }) {
  return {
    ...readyPlaybackSession({ streamSession: SESSION }),
    currentFormatAttempt: {
      __typename: 'FailedPlaybackFormatAttempt',
      streamSessionId: SESSION.id,
      error,
    },
  }
}

interface TimelineReport {
  sessionId: string
  positionSeconds: number
  state: string
}

type StreamSessionFields = Parameters<typeof readyPlaybackSession>[0]['streamSession']
type ImageSubtitleTrack = PlaybackSessionFieldsFragment['imageSubtitleTracks'][number]

function serveSession(streamSession: StreamSessionFields = SESSION): TimelineReport[] {
  server.use(
    graphql.mutation('CreatePlaybackSession', () =>
      HttpResponse.json({
        data: {
          createPlaybackSession: {
            playbackSession: readyPlaybackSession({ streamSession }),
            userErrors: [],
          },
        },
      }),
    ),
  )
  return recordTimelineReports()
}

function serveSessionRecordingDeclarations(): ClientCapabilityDeclarationInput[] {
  const declarations: ClientCapabilityDeclarationInput[] = []
  server.use(
    graphql.mutation('CreatePlaybackSession', ({ variables }) => {
      declarations.push(
        (variables as { input: { capabilities: ClientCapabilityDeclarationInput } }).input
          .capabilities,
      )
      return HttpResponse.json({
        data: {
          createPlaybackSession: {
            playbackSession: readyPlaybackSession({ streamSession: SESSION }),
            userErrors: [],
          },
        },
      })
    }),
  )
  return declarations
}

// A refusal of a playback session, as the server words it.
interface SessionRefusal {
  __typename: string
  message: string
}

const CAPACITY_REFUSED: SessionRefusal = {
  __typename: 'TranscodeCapacityUnavailableError',
  message: CAPACITY_REFUSAL,
}

// Each creation answers the choice asked for, Auto when none was, or the one `playing` names, with
// `formatChange`, from a `sourceRange` source playing `videoRange`, unless `refuse` refuses it by
// number. Every creation, with its HDR choice and start position, and every destruction is logged.
function servePlaybackChoices({
  playing = (requested) => requested,
  formatChange = () => null,
  offered = OFFERED_FOR_FULL_HD,
  startingSubtitleRendition = () => null,
  sourceRange,
  videoRange = () => 'SDR',
  refuse = () => null,
}: {
  playing?: (requested: VideoQuality) => VideoQuality
  formatChange?: (
    requested: VideoQuality,
    options: StreamingOptionsInput,
  ) => PlaybackFormatChange | null
  offered?: VideoQuality[]
  startingSubtitleRendition?: (creation: number) => StreamSessionFields['startingSubtitleRendition']
  sourceRange?: VideoRange
  videoRange?: (options: StreamingOptionsInput) => VideoRange
  refuse?: (creation: number) => SessionRefusal | null
} = {}): string[] {
  const log: string[] = []
  server.use(
    graphql.mutation('CreatePlaybackSession', ({ variables }) => {
      const { options, startPositionSeconds } = (variables as { input: CreatePlaybackSessionInput })
        .input
      const startsAt = startPositionSeconds == null ? '' : ` at ${startPositionSeconds}`
      const range = options?.dynamicRange ? ` ${options.dynamicRange}` : ''
      log.push(`create ${options?.quality ?? 'without a choice'}${range}${startsAt}`)
      const requested = options?.quality ?? 'AUTO'
      const number = log.filter((entry) => entry.startsWith('create')).length
      const refusal = refuse(number)
      if (refusal) {
        return HttpResponse.json({
          data: { createPlaybackSession: { playbackSession: null, userErrors: [refusal] } },
        })
      }
      return HttpResponse.json({
        data: {
          createPlaybackSession: {
            playbackSession: readyPlaybackSession({
              id: `playback-${number}`,
              streamSession: {
                ...SESSION,
                id: `sess-${number}`,
                streamUrl: choiceStreamUrl(number),
                startingSubtitleRendition: startingSubtitleRendition(number),
                videoRange: videoRange(options ?? {}),
              },
              sourceRange,
              requestedChoice: requested,
              playbackChoice: playing(requested),
              formatChange: formatChange(requested, options ?? {}),
              offeredChoices: offered,
            }),
            userErrors: [],
          },
        },
      })
    }),
    graphql.mutation('DestroyPlaybackSession', ({ variables }) => {
      const destroyed = destroyedPlaybackSession(variables)
      log.push(`destroy ${destroyed.playbackSessionId}`)
      return HttpResponse.json({ data: { destroyPlaybackSession: destroyed } })
    }),
  )
  recordTimelineReports()
  return log
}

// Records the options of each creation from here on; the handlers before it still answer.
function recordRequestedOptions(): CreatePlaybackSessionInput['options'][] {
  const requested: CreatePlaybackSessionInput['options'][] = []
  server.use(
    graphql.mutation('CreatePlaybackSession', ({ variables }) => {
      requested.push((variables as { input: CreatePlaybackSessionInput }).input.options)
    }),
  )
  return requested
}

function choiceStreamUrl(creation: number) {
  return `/api/stream/choice-${creation}/multivariant.m3u8?t=playback-token`
}

function replacementStream(replacement: number) {
  return {
    ...SESSION,
    id: `sess-replacement-${replacement}`,
    streamUrl: `/api/stream/replacement-${replacement}/multivariant.m3u8?t=playback-token`,
  }
}

// The format failure report answers with the attempt that replaces the refused stream, already
// Ready on `stream`, and with the choices the server names for it.
function replaceTheRefusedStream(
  choices: Omit<Parameters<typeof readyPlaybackSession>[0], 'id' | 'streamSession'>,
  stream: StreamSessionFields = replacementStream(1),
) {
  server.use(
    graphql.mutation('ReportPlaybackFormatFailure', ({ variables }) => {
      const { playbackSessionId } = (variables as { input: ReportPlaybackFormatFailureInput }).input
      return HttpResponse.json({
        data: {
          reportPlaybackFormatFailure: {
            playbackSession: readyPlaybackSession({
              id: String(playbackSessionId),
              streamSession: stream,
              ...choices,
            }),
            userErrors: [],
          },
        },
      })
    }),
  )
}

// The server answers each switch with `answer`, once `answered` lets it.
function serveAudioTrackSwitch({
  answer,
  answered = Promise.resolve(),
}: {
  answer: () => SwitchPlaybackAudioTrackMutation['switchPlaybackAudioTrack'] | Response
  answered?: Promise<void>
}): SwitchPlaybackAudioTrackInput[] {
  const switches: SwitchPlaybackAudioTrackInput[] = []
  server.use(
    graphql.mutation('SwitchPlaybackAudioTrack', async ({ variables }) => {
      switches.push((variables as { input: SwitchPlaybackAudioTrackInput }).input)
      await answered
      const switchPlaybackAudioTrack = answer()
      if (switchPlaybackAudioTrack instanceof Response) return switchPlaybackAudioTrack
      return HttpResponse.json({ data: { switchPlaybackAudioTrack } })
    }),
  )
  return switches
}

// The status read after a failed segment answers the playback session `id` on another stream,
// with `choices`.
function moveToAnotherStream(
  id: string,
  choices: Omit<Parameters<typeof readyPlaybackSession>[0], 'id' | 'streamSession'>,
  stream: Parameters<typeof readyPlaybackSession>[0]['streamSession'] = replacementStream(2),
) {
  server.use(
    graphql.query('PlaybackSession', () =>
      HttpResponse.json({
        data: { playbackSession: readyPlaybackSession({ id, streamSession: stream, ...choices }) },
      }),
    ),
  )
  const onError = hls.on.mock.calls.findLast(([event]) => event === 'hlsError')?.[1]
  act(() => onError?.('hlsError', { fatal: false, type: 'networkError', response: { code: 503 } }))
}

// The status read after a failed segment answers the playback session `id`, with `choices`, while
// its next stream is still pending: the player releases the failed stream and waits.
function holdTheNextStreamPending(id: string, choices: Partial<PlaybackChoices>) {
  const next = replacementStream(2)
  server.use(
    graphql.query('PlaybackSession', () =>
      HttpResponse.json({
        data: {
          playbackSession: {
            ...readyPlaybackSession({ id, streamSession: next, ...choices }),
            currentFormatAttempt: {
              __typename: 'PendingPlaybackFormatAttempt',
              streamSessionId: next.id,
            },
          },
        },
      }),
    ),
  )
}

// What a player raises when the browser cannot play the stream's codecs, on the latest stream.
function refuseTheStreamsFormat() {
  const onError = hls.on.mock.calls.findLast(([event]) => event === 'hlsError')?.[1]
  expect(onError).toBeTypeOf('function')
  act(() =>
    onError?.('hlsError', {
      fatal: true,
      type: 'mediaError',
      details: 'manifestIncompatibleCodecsError',
    }),
  )
}

function qualityChip(): HTMLElement {
  return screen.getByRole('button', { name: /^Quality/ })
}

function audioChip(): HTMLElement {
  return screen.getByRole('button', { name: /^Audio/ })
}

function subtitlesChip(): HTMLElement {
  return screen.getByRole('button', { name: /^Subtitles/ })
}

// A control carries a caution while the symbol shows on it and its description is the message.
function expectCaution(chip: HTMLElement, message: string) {
  expect(within(chip).queryByTestId('caution-badge')).toBeInTheDocument()
  expect(chip).toHaveAccessibleDescription(message)
}

function expectNoCaution(chip: HTMLElement) {
  expect(within(chip).queryByTestId('caution-badge')).not.toBeInTheDocument()
  expect(chip).toHaveAccessibleDescription('')
}

// The caution symbol in an open picker's heading, which the message names.
function headingCaution(message: string): HTMLElement {
  return screen.getByRole('button', { name: message })
}

// Every text on the page that shows the message. The control's description and the announcement
// hold the words out of sight, so they are left out.
function messageTexts(message: string): HTMLElement[] {
  return screen.queryAllByText(message, { ignore: '[hidden], output *' })
}

// The tooltip that shows the message beside the menu.
function messageTooltip(message: string): HTMLElement {
  const [tooltip, ...others] = messageTexts(message)
  expect(others).toEqual([])
  assert(tooltip, `no text holds "${message}"`)
  return tooltip
}

function expectMessageOutOfSight(message: string) {
  for (const text of messageTexts(message)) {
    expect(text).not.toBeVisible()
  }
}

// An open picker carries the caution in its heading, outside the rows. The message is the menu's
// description, and nothing in sight shows it until the viewer points at, focuses or taps the symbol.
function expectCautionInHeading(menu: HTMLElement, message: string) {
  expect(menu).not.toContainElement(headingCaution(message))
  expect(menu).toHaveAccessibleDescription(message)
  expectMessageOutOfSight(message)
}

// Every text that the status region, which announces politely, announces from here on, in order. A
// text that stays in the region is announced once.
function watchAnnouncements(): string[] {
  const announced: string[] = []
  const region = screen.getByTestId('caution-announcement')
  new MutationObserver((records) => {
    for (const { addedNodes } of records) {
      announced.push(...Array.from(addedNodes, (node) => node.textContent ?? ''))
    }
  }).observe(region, { childList: true, subtree: true })
  return announced
}

// MutationObserver reports after the task that changed the region.
async function settledAnnouncements(announced: string[]): Promise<string[]> {
  await act(async () => undefined)
  return announced
}

async function openQualityMenu(user: UserEvent): Promise<HTMLElement> {
  return openPicker(user, qualityChip())
}

// Each marked row's label, with the explanation its mark carries, or with "the message" when the
// caution in the menu's heading explains it instead.
function marksIn(menu: HTMLElement): string[] {
  return within(menu)
    .queryAllByTestId('mark')
    .map((mark) => {
      const explanation = within(mark).queryByRole('img')?.ariaLabel ?? 'the message'
      return `${mark.closest('[role="menuitemradio"]')?.textContent}: ${explanation}`
    })
}

// The stream at `streamUrl` attached, loaded and shows its first frame.
async function showingVideo(streamUrl: string): Promise<HTMLVideoElement> {
  const video = await attachedVideo(streamUrl)
  loadMetadata(video)
  loadFirstFrame(video)
  return video
}

// Plays the `picked` row's choice, whose stream the browser then refuses, and shows the stream
// that the server replaces it with, which plays with `choices`.
const REAL_END_SECONDS = 2700

// The copy ran short after every source stream ended, so the server names where the stream's
// media really ends: on the attached attempt itself, or only once the status check asks.
function serveACopyThatRanShort({ namedOnAttach }: { namedOnAttach: boolean }): TimelineReport[] {
  const shortStream = { ...SESSION, mediaEndSeconds: REAL_END_SECONDS }
  server.use(
    graphql.mutation('CreatePlaybackSession', () =>
      HttpResponse.json({
        data: {
          createPlaybackSession: {
            playbackSession: readyPlaybackSession({
              streamSession: namedOnAttach ? shortStream : SESSION,
            }),
            userErrors: [],
          },
        },
      }),
    ),
    graphql.query('PlaybackSession', () =>
      HttpResponse.json({
        data: { playbackSession: readyPlaybackSession({ streamSession: shortStream }) },
      }),
    ),
  )
  return recordTimelineReports()
}

// Six-second segments, as the playlist's target duration declares them.
async function playTheShortCopy({ namedOnAttach = true, showingFirstFrame = true } = {}) {
  const reports = serveACopyThatRanShort({ namedOnAttach })
  hls.latestLevelDetails = { targetduration: 6 }
  renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
  const video = await attachedVideo()
  loadMetadata(video)
  loadDuration(video, 2712)
  if (showingFirstFrame) loadFirstFrame(video)
  return { reports, video }
}

// The playing element ran out of media at `seconds` and waits for more.
function stallAt(video: HTMLVideoElement, seconds: number) {
  playheadAt(video, seconds)
  setReadyState(video, HTMLMediaElement.HAVE_CURRENT_DATA)
  fireEvent(video, new Event('waiting'))
}

function answerTheNextSegmentWith503({ fatal }: { fatal: boolean }) {
  failTheNextSegment({ status: 503, fatal })
}

// hls.js reports a segment request that failed with `status`, where 0 is a connection error. A
// fatal failure is the last after hls.js's retries.
function failTheNextSegment({ status, fatal }: { status: number; fatal: boolean }) {
  const onError = hls.on.mock.calls.findLast(([event]) => event === 'hlsError')?.[1]
  expect(onError).toBeTypeOf('function')
  act(() =>
    onError?.('hlsError', {
      fatal,
      type: 'networkError',
      details: 'fragLoadError',
      response: { code: status },
    }),
  )
}

// hls.js asks the player's settings whether to retry a segment request that failed with `status`,
// then reports the failure; the failure is fatal once the settings say not to retry.
function failASegmentRequest(status: number) {
  const fatal = !hls.retries(status)
  act(() =>
    hls.emit('hlsError', {
      fatal,
      type: 'networkError',
      details: 'fragLoadError',
      response: { code: status },
    }),
  )
}

// hls.js loaded a segment of the stream.
function deliverASegment() {
  act(() => hls.emit('hlsFragLoaded', { frag: { type: 'main' } }))
}

// What the server answers an operation on a playback session that it does not hold.
const PLAYBACK_SESSION_CLOSED = {
  __typename: 'PlaybackSessionClosedError' as const,
  message: 'This playback session has ended.',
}

// hls.js timed out a segment request, as one the server holds past the real end. A fatal timeout
// is the last after hls.js's retries.
function timeOutTheNextSegment({ fatal = true } = {}) {
  const onError = hls.on.mock.calls.findLast(([event]) => event === 'hlsError')?.[1]
  expect(onError).toBeTypeOf('function')
  act(() => onError?.('hlsError', { fatal, type: 'networkError', details: 'fragLoadTimeOut' }))
}

// The playback status names the attached stream with no real end; returns how often it was read.
function serveAStatusWithoutARealEnd(): () => number {
  let reads = 0
  server.use(
    graphql.query('PlaybackSession', () => {
      reads += 1
      return HttpResponse.json({
        data: { playbackSession: readyPlaybackSession({ streamSession: SESSION }) },
      })
    }),
  )
  return () => reads
}

// How long playback may wait for media at a playhead that does not move.
const STALL_LIMIT_MS = 45_000
const PLAYBACK_START_TIMEOUT_MS = 30_000
// How long a stream retries requests that fail as they do while a server instance restarts.
const RETRY_PERIOD_MS = 60_000

// A stream with no real end plays from its first frame.
async function playingVideo(): Promise<HTMLVideoElement> {
  serveSession()
  renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
  const video = await showingVideo(STREAM_URL)
  expect(video.paused).toBe(false)
  return video
}

// The stall's first status read names no real end for the attached stream, and later reads do.
function serveTheRealEndFromTheSecondStatusRead() {
  let reads = 0
  server.use(
    graphql.query('PlaybackSession', () => {
      reads += 1
      const streamSession =
        reads === 1 ? SESSION : { ...SESSION, mediaEndSeconds: REAL_END_SECONDS }
      return HttpResponse.json({
        data: { playbackSession: readyPlaybackSession({ streamSession }) },
      })
    }),
  )
}

// Every status read names the attached stream; the second answers only once released.
function holdTheSecondStatusRead(): { answer: () => void } {
  let reads = 0
  let release: () => void = () => undefined
  const held = new Promise<void>((resolve) => (release = resolve))
  server.use(
    graphql.query('PlaybackSession', async () => {
      reads += 1
      if (reads === 2) await held
      return HttpResponse.json({
        data: { playbackSession: readyPlaybackSession({ streamSession: SESSION }) },
      })
    }),
  )
  return { answer: () => release() }
}

// Only the second status read names another stream; every other read names the attached one.
function serveAnotherStreamOnlyAtTheSecondStatusRead() {
  let reads = 0
  server.use(
    graphql.query('PlaybackSession', () => {
      reads += 1
      const streamSession = reads === 2 ? replacementStream(1) : SESSION
      return HttpResponse.json({
        data: { playbackSession: readyPlaybackSession({ streamSession }) },
      })
    }),
  )
}

// The media the stalled element waited for arrived, and the playhead moves on.
function resumeAfterTheStall(video: HTMLVideoElement) {
  setReadyState(video, HTMLMediaElement.HAVE_ENOUGH_DATA)
  fireEvent(video, new Event('playing'))
  playheadAt(video, video.currentTime + 1)
}

async function watchAFallback(picked: string, choices: Partial<PlaybackChoices>) {
  const log = servePlaybackChoices()
  replaceTheRefusedStream(choices)
  const { user } = renderWithProviders(
    <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
  )
  await showingVideo(choiceStreamUrl(1))
  await pickQuality(user, picked)
  const video = await showingVideo(choiceStreamUrl(2))
  refuseTheStreamsFormat()
  await showingVideo(replacementStream(1).streamUrl)
  return { user, log, video }
}

function codecFamilies(declarations: readonly ClientCapabilityDeclarationInput[]) {
  return declarations.map(({ video }) => video.map((entry) => entry.codecFamily))
}

function recordTimelineReports(): TimelineReport[] {
  const reports: TimelineReport[] = []
  server.use(
    graphql.mutation('ReportStreamSessionTimeline', ({ variables }) => {
      reports.push(variables as unknown as TimelineReport)
      return HttpResponse.json({ data: { reportStreamSessionTimeline: true } })
    }),
  )
  return reports
}

function recordCreatedSessions(): CreatePlaybackSessionInput[] {
  const created: CreatePlaybackSessionInput[] = []
  server.use(
    graphql.mutation('CreatePlaybackSession', ({ variables }) => {
      created.push((variables as { input: CreatePlaybackSessionInput }).input)
      return HttpResponse.json({
        data: {
          createPlaybackSession: {
            playbackSession: readyPlaybackSession({ streamSession: SESSION }),
            userErrors: [],
          },
        },
      })
    }),
  )
  recordTimelineReports()
  return created
}

// The server creates each playback session under the ID that the player chose, on SESSION with
// `choices`; returns the chosen IDs.
function serveSessionsUnderTheirChosenIds(
  choices: Omit<Parameters<typeof readyPlaybackSession>[0], 'id' | 'streamSession'> = {},
): string[] {
  const chosen: string[] = []
  server.use(
    graphql.mutation('CreatePlaybackSession', ({ variables }) => {
      const { playbackSessionId } = (variables as { input: CreatePlaybackSessionInput }).input
      const id = String(playbackSessionId)
      chosen.push(id)
      const playbackSession = readyPlaybackSession({ id, streamSession: SESSION, ...choices })
      return HttpResponse.json({
        data: { createPlaybackSession: { playbackSession, userErrors: [] } },
      })
    }),
  )
  recordTimelineReports()
  return chosen
}

// The `ps` values that each operation's GraphQL requests over HTTP carried, null for none.
function recordPsOfEachOperation(): Map<string, Set<string | null>> {
  const psOfEachOperation = new Map<string, Set<string | null>>()
  server.events.on('request:start', async ({ request }) => {
    const url = new URL(request.url)
    if (url.pathname !== '/graphql') return
    const { operationName } = (await request.clone().json()) as { operationName: string }
    const carried = psOfEachOperation.get(operationName) ?? new Set()
    psOfEachOperation.set(operationName, carried.add(url.searchParams.get('ps')))
  })
  return psOfEachOperation
}

interface ClosedSession {
  playbackSessionId: string
  keepalive: boolean
}

function recordClosedSessions(): ClosedSession[] {
  const closed: ClosedSession[] = []
  server.use(
    graphql.mutation('DestroyPlaybackSession', ({ variables, request }) => {
      const payload = destroyedPlaybackSession(variables)
      closed.push({ playbackSessionId: payload.playbackSessionId, keepalive: request.keepalive })
      return HttpResponse.json({ data: { destroyPlaybackSession: payload } })
    }),
  )
  return closed
}

// A browser fires pagehide on a page it unloads or puts in the back-forward cache, and pageshow with
// persisted set on a page it restores from that cache.
function hideThePage({ persisted }: { persisted: boolean }) {
  act(() => {
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted }))
  })
}

function restoreThePage() {
  act(() => {
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
  })
}

function refuseTheFirstStoppedReport(reports: TimelineReport[]): () => boolean {
  let refused = false
  server.use(
    graphql.mutation('ReportStreamSessionTimeline', ({ variables }) => {
      reports.push(variables as unknown as TimelineReport)
      if (variables.state === 'STOPPED' && !refused) {
        refused = true
        return HttpResponse.json({ errors: [{ message: 'Temporarily unavailable' }] })
      }
      return HttpResponse.json({ data: { reportStreamSessionTimeline: true } })
    }),
  )
  return () => refused
}

function refuseSession() {
  server.use(
    graphql.mutation('CreatePlaybackSession', () =>
      HttpResponse.json({
        data: {
          createPlaybackSession: {
            playbackSession: null,
            userErrors: [
              { __typename: 'TranscodeCapacityUnavailableError', message: CAPACITY_REFUSAL },
            ],
          },
        },
      }),
    ),
  )
}

function failSessionCreation() {
  server.use(
    graphql.mutation('CreatePlaybackSession', () =>
      HttpResponse.json({ errors: [{ message: 'boom' }] }, { status: 200 }),
    ),
  )
}

function serveSingleWorkerSlot({
  beforeCreated,
  beforeDestroyed,
  onCreateAttempt,
}: {
  beforeCreated?: (mediaFileId: string) => Promise<void>
  beforeDestroyed?: () => Promise<void>
  onCreateAttempt?: (mediaFileId: string) => void
} = {}): Set<string> {
  const activeSessions = new Set<string>()
  server.use(
    graphql.mutation('CreatePlaybackSession', async ({ variables }) => {
      const { mediaFileId } = variables.input as { mediaFileId: string }
      onCreateAttempt?.(mediaFileId)
      if (activeSessions.size > 0) {
        return HttpResponse.json({
          errors: [{ message: 'No connected transcode worker can run this variant' }],
        })
      }
      const session = {
        ...SESSION,
        id: `sess-${mediaFileId}`,
        streamUrl: `/api/stream/${mediaFileId}/multivariant.m3u8?t=playback-token`,
      }
      const playbackSession = readyPlaybackSession({ streamSession: session })
      activeSessions.add(playbackSession.id)
      await beforeCreated?.(mediaFileId)
      return HttpResponse.json({
        data: { createPlaybackSession: { playbackSession, userErrors: [] } },
      })
    }),
    graphql.mutation('DestroyPlaybackSession', async ({ variables }) => {
      await beforeDestroyed?.()
      activeSessions.delete(destroyedPlaybackSession(variables).playbackSessionId)
      return HttpResponse.json({
        data: { destroyPlaybackSession: destroyedPlaybackSession(variables) },
      })
    }),
  )
  return activeSessions
}

async function attachedVideo(streamUrl = STREAM_URL): Promise<HTMLVideoElement> {
  return videoWhen(() => expect(hls.loadSource).toHaveBeenCalledWith(streamUrl))
}

async function nativeVideo(streamUrl = STREAM_URL): Promise<HTMLVideoElement> {
  return videoWhen((video) => expect(video).toHaveAttribute('src', streamUrl))
}

// The server delivers the multivariant playlist of a stream that the element failed to open.
function deliverTheNativeStream() {
  server.use(
    http.get(
      '/api/stream/abcd/multivariant.m3u8',
      () =>
        new HttpResponse('#EXTM3U\n', {
          headers: { 'Content-Type': 'application/vnd.apple.mpegurl' },
        }),
    ),
  )
}

// The element fails to load its stream with `code`, then fails each load the player asks for, for
// `ms`. A browser reports the next failure as a later task.
async function failEachLoadFor(video: HTMLVideoElement, code: number, ms: number) {
  const fail = () => {
    Object.defineProperty(video, 'error', { configurable: true, value: { code } })
    fireEvent(video, new Event('error'))
  }
  const failAgain = () => queueMicrotask(fail)
  video.addEventListener('emptied', failAgain)
  fail()
  await act(async () => vi.advanceTimersByTimeAsync(ms))
  video.removeEventListener('emptied', failAgain)
}

// Chromium pauses a playing element as its load fails, and reports the pause after the error.
function failAsChromiumDoes(video: HTMLVideoElement, code: number) {
  const playing = !video.paused
  Object.defineProperty(video, 'paused', { writable: true, value: true, configurable: true })
  Object.defineProperty(video, 'error', { configurable: true, value: { code } })
  fireEvent(video, new Event('error'))
  if (playing) fireEvent(video, new Event('pause'))
}

// The stream answers again: within a check's 10 s and the 2 s before the next load, the element
// loads it again, and that load delivers.
async function deliverTheNextLoad(video: HTMLVideoElement) {
  let loaded = false
  video.addEventListener('emptied', () => (loaded = true), { once: true })
  await act(async () => vi.advanceTimersByTimeAsync(12_000))
  expect(loaded).toBe(true)
  loadMetadata(video)
  loadFirstFrame(video)
}

// The stream can attach before the subscription's registration read starts. The attach helpers
// wait until the suite answers that read, so no answer that a test installs later can take it.
let registrationRead: { answered: boolean } | undefined

// Testing Library's waitFor stalls under faked timers; vi.waitFor advances them while it polls.
async function videoWhen(
  expectation: (video: HTMLVideoElement) => void,
): Promise<HTMLVideoElement> {
  const video = await act(() =>
    vi.waitFor(() => {
      const element = document.querySelector('video')
      if (!element) {
        throw new Error('no video element rendered')
      }
      expectation(element)
      if (registrationRead?.answered === false) {
        throw new Error('the registration read has not been answered')
      }
      return element
    }),
  )
  return fakeMedia(video)
}

// jsdom's media element has no timeline and cannot load or play, so the fake owns currentTime,
// readyState, paused and ended. load() resets the element as a browser does, firing emptied but no
// pause, and play() and pause() flip paused.
function fakeMedia(video: HTMLVideoElement): HTMLVideoElement {
  Object.defineProperty(video, 'currentTime', { writable: true, value: 0, configurable: true })
  Object.defineProperty(video, 'paused', { writable: true, value: true, configurable: true })
  setEnded(video, false)
  setDuration(video, Number.NaN)
  setReadyState(video, HTMLMediaElement.HAVE_NOTHING)
  Object.defineProperty(video, 'play', {
    configurable: true,
    value: () => {
      if (video.paused) {
        pressPlay(video)
      }
      return Promise.resolve()
    },
  })
  Object.defineProperty(video, 'pause', {
    configurable: true,
    value: () => {
      if (!video.paused) {
        pressPause(video)
      }
    },
  })
  Object.defineProperty(video, 'load', {
    configurable: true,
    value: () => {
      const rewound = video.currentTime !== 0
      Object.defineProperty(video, 'paused', { writable: true, value: true, configurable: true })
      setEnded(video, false)
      setReadyState(video, HTMLMediaElement.HAVE_NOTHING)
      setDuration(video, Number.NaN)
      video.currentTime = 0
      video.dispatchEvent(new Event('emptied'))
      if (rewound) {
        video.dispatchEvent(new Event('timeupdate'))
      }
    },
  })
  return video
}

function setReadyState(video: HTMLVideoElement, readyState: number) {
  Object.defineProperty(video, 'readyState', { value: readyState, configurable: true })
}

function setEnded(video: HTMLVideoElement, ended: boolean) {
  Object.defineProperty(video, 'ended', { value: ended, configurable: true })
}

function setDuration(video: HTMLVideoElement, seconds: number) {
  Object.defineProperty(video, 'duration', { value: seconds, configurable: true })
}

function loadDuration(video: HTMLVideoElement, seconds: number) {
  setDuration(video, seconds)
  fireEvent(video, new Event('durationchange'))
}

async function seekableVideo(durationSeconds: number): Promise<HTMLVideoElement> {
  const video = await attachedVideo()
  loadDuration(video, durationSeconds)
  return video
}

// Matches the one element whose whole text reads `text`, across the spans that style its parts.
function wholeText(text: string) {
  return (_content: string, element: Element | null) => element?.textContent === text
}

function loadMetadata(video: HTMLVideoElement) {
  setReadyState(video, HTMLMediaElement.HAVE_METADATA)
  fireEvent(video, new Event('loadedmetadata'))
}

function loadFirstFrame(video: HTMLVideoElement) {
  setReadyState(video, HTMLMediaElement.HAVE_CURRENT_DATA)
  fireEvent(video, new Event('loadeddata'))
}

function pressPlay(video: HTMLVideoElement) {
  Object.defineProperty(video, 'paused', { writable: true, value: false, configurable: true })
  fireEvent(video, new Event('play'))
}

function pressPause(video: HTMLVideoElement) {
  Object.defineProperty(video, 'paused', { writable: true, value: true, configurable: true })
  fireEvent(video, new Event('pause'))
}

// The replacement is a plain function that counts its calls. A vi.fn handles every promise it
// returns, so Vitest would miss a refusal that the player leaves uncaught.
function replacePlay(video: HTMLVideoElement, answer: () => Promise<void>): { calls: number } {
  const play = { calls: 0 }
  Object.defineProperty(video, 'play', {
    configurable: true,
    value: () => {
      play.calls += 1
      return answer()
    },
  })
  return play
}

// A browser's autoplay policy refuses play() until the viewer has interacted with the page.
function refuseToStartPlayback(video: HTMLVideoElement) {
  return replacePlay(video, () =>
    Promise.reject(new DOMException('No user activation', 'NotAllowedError')),
  )
}

// Raised on the latest stream's hls.js instance, the one attached now.
function raiseHlsFatalError() {
  const onError = hls.on.mock.calls.findLast(([event]) => event === 'hlsError')?.[1]
  expect(onError).toBeTypeOf('function')
  act(() => onError?.('hlsError', { fatal: true, type: 'networkError' }))
}

// A browser sends no pointerout from an element that left the document while under the mouse.
function moveMouse(to: Element, from: Element) {
  if (from.isConnected) {
    fireEvent.pointerOut(from, { pointerType: 'mouse', relatedTarget: to })
  }
  fireEvent.pointerOver(to, { pointerType: 'mouse', relatedTarget: from })
  fireEvent.pointerMove(to, { pointerType: 'mouse' })
}

async function playUntilFaded(video: HTMLVideoElement) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  await act(() => video.play())
  await act(async () => vi.advanceTimersByTimeAsync(3_000))
}

// A browser follows a tap with mouse events unless its pointerdown was cancelled, and finds their
// target afresh: once the tap has woken the faded controls, they land on the control it uncovered.
function tap(target: Element, { mouseTarget = target, clientX = 0 } = {}) {
  const followedByMouseEvents = fireEvent.pointerDown(target, { pointerType: 'touch', clientX })
  fireEvent.pointerUp(target, { pointerType: 'touch', clientX })
  if (followedByMouseEvents) {
    fireEvent.mouseDown(mouseTarget, { clientX })
    fireEvent.mouseUp(mouseTarget, { clientX })
  }
  fireEvent.click(mouseTarget, { clientX })
}

// A screen that takes touch and a mouse gives each pointer its own id. A finger that lifts, or that
// the browser takes back to scroll, leaves what it touched for no element.
const SECOND_FINGER = { pointerType: 'touch', pointerId: 2 }

function tapWithASecondFinger(target: Element) {
  fireEvent.pointerOver(target, SECOND_FINGER)
  fireEvent.pointerDown(target, SECOND_FINGER)
  fireEvent.pointerUp(target, SECOND_FINGER)
  fireEvent.pointerOut(target, SECOND_FINGER)
  fireEvent.click(target)
}

function scrollWithASecondFinger(target: Element) {
  fireEvent.pointerOver(target, SECOND_FINGER)
  fireEvent.pointerDown(target, SECOND_FINGER)
  fireEvent.pointerCancel(target, SECOND_FINGER)
  fireEvent.pointerOut(target, SECOND_FINGER)
}

// Mantine's slider follows a finger through touch events; the controls watch its pointer events.
function touchDown(target: Element, clientX = 0) {
  fireEvent.pointerDown(target, { pointerType: 'touch', clientX })
  fireEvent.touchStart(target, { changedTouches: [{ clientX, clientY: 10 }] })
}

function liftTouch(target: Element) {
  fireEvent.pointerUp(target, { pointerType: 'touch' })
  fireEvent.touchEnd(target)
}

// The browser takes a touch back when, say, a system gesture or an incoming call claims it.
function cancelTouch(target: Element) {
  fireEvent.pointerCancel(target, { pointerType: 'touch' })
  fireEvent.touchCancel(target)
}

// Mantine's slider moves to where a drag has reached on the next animation frame.
async function nextAnimationFrame() {
  await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())))
}

// jsdom lays nothing out; the seek slider turns a pointer's x into a position across 1000 pixels.
function layOutSeekTrack() {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
    ...{ x: 0, y: 0, left: 0, top: 0, right: 1000, bottom: 20, width: 1000, height: 20 },
    toJSON: () => ({}),
  })
}

function playheadAt(video: HTMLVideoElement, seconds: number) {
  video.currentTime = seconds
  fireEvent(video, new Event('timeupdate'))
}

function serveOverrideStores(): SetLanguageOverrideInput[] {
  const overrides: SetLanguageOverrideInput[] = []
  server.use(
    graphql.mutation<SetLanguageOverrideMutation, SetLanguageOverrideMutationVariables>(
      'SetLanguageOverride',
      ({ variables: { input } }) => {
        overrides.push(input)
        return HttpResponse.json({
          data: { setLanguageOverride: { item: null, userErrors: [] } },
        })
      },
    ),
  )
  return overrides
}

function offerHlsTracks({
  audio = [],
  audioTrack = -1,
  subtitles = [],
  subtitleTrack = -1,
}: {
  audio?: FakeHlsTrack[]
  audioTrack?: number
  subtitles?: FakeHlsTrack[]
  subtitleTrack?: number
}) {
  hls.audioTracks = audio
  hls.audioTrack = audioTrack
  hls.subtitleTracks = subtitles
  hls.subtitleTrack = subtitleTrack
  act(() => {
    hls.emit('hlsAudioTracksUpdated')
    hls.emit('hlsSubtitleTracksUpdated')
  })
}

async function openPicker(user: UserEvent, chip: HTMLElement): Promise<HTMLElement> {
  await user.click(chip)
  return screen.getByRole('menu')
}

async function openAudioMenu(user: UserEvent): Promise<HTMLElement> {
  return openPicker(user, screen.getByRole('button', { name: /^Audio/ }))
}

async function pickAudio(user: UserEvent, row: string) {
  await user.click(within(await openAudioMenu(user)).getByRole('menuitemradio', { name: row }))
}

async function pickQuality(user: UserEvent, row: string) {
  const menu = await openPicker(user, screen.getByRole('button', { name: /^Quality/ }))
  await user.click(within(menu).getByRole('menuitemradio', { name: row }))
}

function renderedVideo(): HTMLVideoElement {
  return screen.getByTestId<HTMLVideoElement>('player-video')
}

// The subtitles the layer draws now: each drawing joins at its start and leaves at its stop.
function fakeSubtitleLayer(): { layer: SubtitleLayer; drawn: LayerSubtitle[] } {
  const drawn: LayerSubtitle[] = []
  const layer: SubtitleLayer = {
    formats: ['ASS'],
    draw: (_target, subtitle) => {
      drawn.push(subtitle)
      return () => {
        drawn.splice(drawn.indexOf(subtitle), 1)
      }
    },
  }
  return { layer, drawn }
}

interface StreamPath {
  supported: boolean
  streamingVideo: () => Promise<HTMLVideoElement>
  startStream: (video: HTMLVideoElement) => void
  failStream: (video: HTMLVideoElement) => void
  expectStreamReleased: (video: HTMLVideoElement) => void
}

const STREAM_PATHS: [string, StreamPath][] = [
  [
    'NativePath',
    {
      supported: false,
      streamingVideo: nativeVideo,
      startStream: (video) => {
        loadMetadata(video)
        loadFirstFrame(video)
      },
      failStream: (video) => fireEvent(video, new Event('error')),
      expectStreamReleased: (video) => expect(video).not.toHaveAttribute('src'),
    },
  ],
  [
    'HlsJsPath',
    {
      supported: true,
      streamingVideo: attachedVideo,
      startStream: loadMetadata,
      failStream: raiseHlsFatalError,
      expectStreamReleased: () => expect(hls.destroy).toHaveBeenCalledOnce(),
    },
  ],
]

// Once it has metadata, the element waits for the viewer only when the browser refused to start it.
const NATIVE_WAITING_POINTS = [
  ['BeforeMetadata', () => undefined],
  [
    'AtMetadata',
    (video: HTMLVideoElement) => {
      refuseToStartPlayback(video)
      loadMetadata(video)
    },
  ],
] as const

// A browser that reaches the end fires timeupdate, then pause, then ended.
function playedToTheEnd(video: HTMLVideoElement, durationSeconds: number) {
  playheadAt(video, durationSeconds)
  pressPause(video)
  setEnded(video, true)
  fireEvent(video, new Event('ended'))
}

function Harness({
  playbackPlatform = withoutDecodingInfo,
}: Readonly<{ playbackPlatform?: () => PlaybackPlatform }>) {
  const [mediaFileId, setMediaFileId] = useState('a')
  return (
    <>
      <button type="button" onClick={() => setMediaFileId('b')}>
        Next
      </button>
      <Player playbackPlatform={playbackPlatform} mediaFileId={mediaFileId} />
    </>
  )
}

function StartPositionHarness() {
  const [startPositionSeconds, setStartPositionSeconds] = useState(12)
  return (
    <>
      <button type="button" onClick={() => setStartPositionSeconds(120)}>
        Start at 120
      </button>
      <Player
        playbackPlatform={withoutDecodingInfo}
        mediaFileId="abcd"
        startPositionSeconds={startPositionSeconds}
      />
    </>
  )
}

function RemountHarness() {
  const [shown, setShown] = useState(true)
  return (
    <>
      <button type="button" onClick={() => setShown((value) => !value)}>
        {shown ? 'Leave playback' : 'Return to playback'}
      </button>
      {shown && <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />}
    </>
  )
}

interface SubtitleModes {
  /** The episode's or movie's own stored mode; without one it gets the wider levels' mode. */
  titleMode?: SubtitleMode
  seasonMode?: SubtitleMode
  profileMode?: SubtitleMode
}

function subtitleModesAnswer(
  movie: boolean,
  { titleMode, seasonMode = 'FORCED', profileMode = 'FORCED' }: SubtitleModes = {},
): PlayerSubtitleModesQuery {
  const titlePreference = (widerMode: SubtitleMode) =>
    languagePreferenceFixture(
      titleMode
        ? { subtitleMode: titleMode, subtitleSource: 'TITLE' }
        : { subtitleMode: widerMode },
    )
  const me = {
    __typename: 'Me',
    languagePreferences: profileLanguagesFixture({ subtitleMode: profileMode }),
  } as const
  if (movie) {
    return {
      movie: {
        __typename: 'Movie',
        id: 'm1',
        selectedProfileState: selectedProfileLanguages(titlePreference(profileMode)),
      },
      me,
    }
  }
  return {
    episode: {
      __typename: 'Episode',
      id: 'e1',
      selectedProfileState: selectedProfileLanguages(titlePreference(seasonMode)),
      season: {
        __typename: 'Season',
        id: 'season-1',
        selectedProfileState: selectedProfileLanguages(
          languagePreferenceFixture({ subtitleMode: seasonMode }),
        ),
      },
    },
    me,
  }
}

describe('Player', () => {
  const chosenAudio = ({
    position,
    renditionName = null,
  }: {
    position: number
    renditionName?: string | null
  }) => ({
    position,
    renditionName,
    chosenByViewer: true,
  })
  const switchDecisions = ({ from, to }: { from: string; to: string }) =>
    [from, to].map((streamSessionId) => playbackDecision({ streamSessionId }))
  function fileSwitch({
    id,
    from,
    to,
    position,
  }: {
    id: string
    from: string
    to: number
    position: number
  }) {
    const streamSession = replacementStream(to)
    const playbackSession = readyPlaybackSession({
      id,
      streamSession,
      audioSelection: chosenAudio({ position }),
    })
    playbackSession.decisions = switchDecisions({ from, to: streamSession.id })
    return { playbackSession, userErrors: [] }
  }
  const movedToCommentary = () =>
    fileSwitch({ id: 'playback-sess-1', from: SESSION.id, to: 1, position: 1 })

  let readCreatedSession: boolean

  // Recovery scenarios install their own later answers. The registration read sees what the
  // create mutation just returned unless the test models a change during subscription.
  function answerRegistrationRead() {
    readCreatedSession = true
    registrationRead = undefined
    server.events.on('response:mocked', async ({ request, response }) => {
      if (!readCreatedSession || new URL(request.url).pathname !== '/graphql') return
      const { operationName } = (await request.clone().json()) as { operationName: string }
      if (operationName !== 'CreatePlaybackSession' || !response.ok) return
      const result = (await response.clone().json()) as {
        data?: { createPlaybackSession?: { playbackSession?: PlaybackSessionFieldsFragment } }
      }
      const playbackSession = result.data?.createPlaybackSession?.playbackSession
      if (!playbackSession) return
      const read = { answered: false }
      registrationRead = read
      const answer = answerWith({ playbackSession })
      server.use(
        graphql.query(
          'PlaybackSession',
          () => {
            read.answered = true
            return answer()
          },
          { once: true },
        ),
      )
    })
  }

  let graphqlSocket: ReturnType<typeof serveGraphqlSocket>

  beforeEach(() => {
    vi.clearAllMocks()
    resetFakeHls()
    graphqlSocket = serveGraphqlSocket()
    answerRegistrationRead()
    server.use(graphql.query('PlaybackSession', networkFailure))
    server.use(
      graphql.query('PlaybackSubtitleExtraction', () =>
        HttpResponse.json({ data: { playbackSession: null } }),
      ),
      graphql.mutation('SwitchPlaybackAudioTrack', ({ variables }) => {
        const { input } = variables as { input: SwitchPlaybackAudioTrackInput }
        if (!input.selection.renditionName) return
        const playbackSession = readyPlaybackSession({
          audioSelection: chosenAudio({
            position: 1,
            renditionName: input.selection.renditionName,
          }),
          id: String(input.playbackSessionId),
          streamSession: { ...SESSION, id: String(input.streamSessionId) },
        })
        return HttpResponse.json({
          data: { switchPlaybackAudioTrack: { playbackSession, userErrors: [] } },
        })
      }),
      graphql.mutation('DestroyPlaybackSession', ({ variables }) =>
        HttpResponse.json({
          data: { destroyPlaybackSession: destroyedPlaybackSession(variables) },
        }),
      ),
      graphql.query<PlayerSubtitleModesQuery, PlayerSubtitleModesQueryVariables>(
        'PlayerSubtitleModes',
        ({ variables: { movie } }) => HttpResponse.json({ data: subtitleModesAnswer(movie) }),
      ),
    )
  })

  afterEach(async () => {
    vi.useRealTimers()
    await act(async () => cleanup())
    configure({ reactStrictMode: false })
  })

  it('shouldOwnOneLogicalPlaybackSessionWhenItsReadyStreamIsAttached', async () => {
    serveSession()
    const created: unknown[] = []
    const destroyed: unknown[] = []
    server.use(
      graphql.mutation('CreatePlaybackSession', ({ variables }) => {
        created.push(variables)
        return HttpResponse.json({
          data: {
            createPlaybackSession: {
              playbackSession: readyPlaybackSession({ id: 'playback-1', streamSession: SESSION }),
              userErrors: [],
            },
          },
        })
      }),
      graphql.mutation('DestroyPlaybackSession', ({ variables }) => {
        destroyed.push(variables)
        return HttpResponse.json({
          data: { destroyPlaybackSession: destroyedPlaybackSession(variables) },
        })
      }),
    )
    const { unmount } = renderWithProviders(
      <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
    )

    await attachedVideo()
    expect(created).toEqual([
      {
        input: {
          playbackSessionId: expect.any(String) as string,
          mediaFileId: 'abcd',
          capabilities: { ...MINIMAL_DECLARATION, subtitleLayerFormats: [] },
          options: { quality: 'AUTO' },
        },
      },
    ])
    unmount()
    await waitFor(() => expect(destroyed).toEqual([{ input: { playbackSessionId: 'playback-1' } }]))
  })

  it('shouldWaitForAStartingVariantWithinItsOwnForwardBufferWhenHlsLoadsASegment', async () => {
    serveSession()
    renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
    await attachedVideo()
    hls.mainForwardBufferInfo = forwardBuffer(30)
    const network = fakeNetworkLoader()
    const config = hlsConfigWith(hls.config ?? {}, network)
    const SegmentLoader = config.fLoader
    assert(SegmentLoader)

    new SegmentLoader(config).load(segmentContext(), segmentLoadConfiguration(), segmentCallbacks())

    expect(network.loads.map(({ config }) => config.loadPolicy.maxTimeToFirstByteMs)).toEqual([
      20_000,
    ])
  })

  it('shouldDeclareWhatTheBrowserDecodesWhenPlaybackStarts', async () => {
    recordTimelineReports()
    const declarations = serveSessionRecordingDeclarations()
    const decodingInfo = (configuration: MediaDecodingConfiguration) => {
      const supported = !configuration.video?.contentType.includes('av01')
      return Promise.resolve({ supported, smooth: supported, powerEfficient: supported })
    }

    renderWithProviders(
      <Player
        playbackPlatform={() => playbackPlatformFixture({ decodingInfo })}
        mediaFileId="abcd"
      />,
    )
    await attachedVideo()

    expect(codecFamilies(declarations)).toEqual([['H264', 'HEVC']])
  })

  it('shouldDeclareTheBrowsersCurrentAnswersWhenTheViewerRetries', async () => {
    recordTimelineReports()
    const declarations = serveSessionRecordingDeclarations()
    let platform = withoutDecodingInfo()
    const { user } = renderWithProviders(
      <Player playbackPlatform={() => platform} mediaFileId="abcd" />,
    )
    await attachedVideo()
    platform = playbackPlatformFixture({
      decodingInfo: () => Promise.resolve({ supported: true, smooth: true, powerEfficient: true }),
    })

    raiseHlsFatalError()
    await user.click(await screen.findByRole('button', { name: 'Retry playback' }))

    await waitFor(() => expect(declarations).toHaveLength(2))
    expect(codecFamilies(declarations)).toEqual([['H264'], ['H264', 'HEVC', 'AV1']])
  })

  it('shouldDeclareHevcWhenIphoneSafariDecodesItPowerEfficientlyWithoutASmoothAnswer', async () => {
    recordTimelineReports()
    const declarations = serveSessionRecordingDeclarations()
    const decodingInfo = (configuration: MediaDecodingConfiguration) => {
      if (configuration.video?.contentType.includes('hvc1')) {
        return Promise.resolve(IPHONE_SAFARI_HEVC_ANSWER)
      }
      return Promise.resolve({ supported: true, smooth: true, powerEfficient: true })
    }

    renderWithProviders(
      <Player
        playbackPlatform={() =>
          playbackPlatformFixture({ decodingInfo, userAgent: IPHONE_SAFARI_USER_AGENT })
        }
        mediaFileId="abcd"
      />,
    )
    await attachedVideo()

    expect(codecFamilies(declarations)).toEqual([['H264', 'HEVC', 'AV1']])
  })

  it('shouldCapPowerEfficientHevcAtTheHighestTierH264KeepsUpWithWhenIphoneSafariPlays', async () => {
    recordTimelineReports()
    const declarations = serveSessionRecordingDeclarations()
    const decodingInfo = (configuration: MediaDecodingConfiguration) => {
      if (configuration.video?.contentType.includes('hvc1')) {
        return Promise.resolve(IPHONE_SAFARI_HEVC_ANSWER)
      }
      return Promise.resolve(smoothUpToFullHd(configuration))
    }

    renderWithProviders(
      <Player
        playbackPlatform={() =>
          playbackPlatformFixture({ decodingInfo, userAgent: IPHONE_SAFARI_USER_AGENT })
        }
        mediaFileId="abcd"
      />,
    )
    await attachedVideo()

    expect(
      declarations.flatMap(({ video }) =>
        video
          .filter((entry) => entry.codecFamily === 'HEVC')
          .map(({ maxHeight, maxFrameRate, maxBitDepth }) => ({
            maxHeight,
            maxFrameRate,
            maxBitDepth,
          })),
      ),
    ).toEqual([{ maxHeight: 1080, maxFrameRate: 60, maxBitDepth: 10 }])
  })

  it('shouldShowThePlaybackFailureWithoutCreatingASessionWhenTheBrowserDecodesNoVideo', async () => {
    const declarations = serveSessionRecordingDeclarations()
    const decodingInfo = (configuration: MediaDecodingConfiguration) => {
      const supported = configuration.video === undefined
      return Promise.resolve({ supported, smooth: supported, powerEfficient: supported })
    }

    renderWithProviders(
      <Player
        playbackPlatform={() => playbackPlatformFixture({ decodingInfo })}
        mediaFileId="abcd"
      />,
    )

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Playback couldn't start. Try again.",
    )
    expect(declarations).toEqual([])
    expect(hls.loadSource).not.toHaveBeenCalled()
  })

  const sessionChanged = 'PlaybackSessionChanged'
  const ready = readyPlaybackSession({ streamSession: SESSION })
  const pendingSession = {
    ...ready,
    currentFormatAttempt: {
      __typename: 'PendingPlaybackFormatAttempt' as const,
      streamSessionId: SESSION.id,
    },
  }

  function servePendingSession() {
    readCreatedSession = false
    serveSession()
    server.use(
      graphql.mutation(
        'CreatePlaybackSession',
        answerWith({
          createPlaybackSession: { playbackSession: pendingSession, userErrors: [] },
        }),
      ),
    )
  }

  async function publishPlayback(playbackSessionChanged: unknown) {
    await act(async () =>
      graphqlSocket.publish(sessionChanged, { data: { playbackSessionChanged } }),
    )
  }

  it('shouldSubscribeThenReadOnceAndAttachOnlyOnceWhenThePendingSessionBecomesReady', async () => {
    servePendingSession()
    const queries: unknown[] = []
    server.use(
      graphql.query('PlaybackSession', ({ variables }) => {
        queries.push({ variables, live: graphqlSocket.isLive(sessionChanged) })
        return HttpResponse.json({ data: { playbackSession: pendingSession } })
      }),
    )

    const { unmount } = renderWithProviders(
      <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
    )
    await waitFor(() => expect(queries).toEqual([{ variables: { id: ready.id }, live: true }]))
    expect(graphqlSocket.state.variables.get(sessionChanged)).toEqual({
      playbackSessionId: ready.id,
    })
    expect(graphqlSocket.state.documents.get(sessionChanged)).toContain('...PlaybackSessionFields')
    expect(graphqlSocket.openSockets()).toBe(1)
    expect(graphqlSocket.isLive('PlaybackSubtitleExtractionFinished')).toBe(true)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await act(async () => vi.advanceTimersByTimeAsync(10_000))
    expect(hls.loadSource).not.toHaveBeenCalled()
    expect(queries).toHaveLength(1)

    await publishPlayback(ready)
    await publishPlayback(ready)
    await attachedVideo()
    await act(async () => vi.advanceTimersByTimeAsync(8_000))
    expect(hls.loadSource).toHaveBeenCalledOnce()
    expect(queries).toHaveLength(1)
    unmount()
    await act(async () => vi.advanceTimersByTimeAsync(60_000))
    expect(graphqlSocket.isLive(sessionChanged)).toBe(false)
    expect(queries).toHaveLength(1)
  })

  it.each([true, false])(
    'shouldMoveOnceAtTheLocalPlayheadWhenEventsReplaceTheStream(playing=%s)',
    async (playing) => {
      serveSession()
      readCreatedSession = false
      const held = deferred()
      const reads = vi.fn(async (): Promise<Response> => {
        await held.promise
        return HttpResponse.json({ data: { playbackSession: ready } })
      })
      server.use(graphql.query('PlaybackSession', reads))
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await attachedVideo()
      loadMetadata(video)
      loadFirstFrame(video)
      playheadAt(video, 34.75)
      if (!playing) pressPause(video)
      await waitFor(() => expect(reads).toHaveBeenCalledOnce())
      const streamSession = replacementStream(2)
      const next = readyPlaybackSession({ id: ready.id, streamSession })
      const pending = {
        ...next,
        currentFormatAttempt: {
          __typename: 'PendingPlaybackFormatAttempt',
          streamSessionId: streamSession.id,
        },
      }
      hls.destroy.mockImplementationOnce(() => video.load())

      await publishPlayback(pending)
      expect(hls.destroy).toHaveBeenCalledOnce()
      await publishPlayback(next)
      await attachedVideo(streamSession.streamUrl)
      loadMetadata(video)
      loadFirstFrame(video)
      const delivered = answerDelivered('PlaybackSession')
      await act(async () => {
        held.resolve()
        await delivered
      })
      await publishPlayback(pending)
      await publishPlayback(next)
      await publishPlayback(ready)

      expect(video.currentTime).toBe(34.75)
      expect(video.paused).toBe(!playing)
      expect(hls.loadSource).toHaveBeenCalledTimes(2)
      expect(hls.destroy).toHaveBeenCalledOnce()
      expect(reads).toHaveBeenCalledOnce()
    },
  )

  it('shouldAcceptTheReadyRegistrationReadAcrossADuplicatePendingEvent', async () => {
    servePendingSession()
    const held = deferred()
    const reads = vi.fn(async (): Promise<Response> => {
      await held.promise
      return HttpResponse.json({ data: { playbackSession: ready } })
    })
    server.use(graphql.query('PlaybackSession', reads))
    renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
    await waitFor(() => expect(reads).toHaveBeenCalledOnce())
    await publishPlayback(pendingSession)
    const delivered = answerDelivered('PlaybackSession')
    await act(async () => {
      held.resolve()
      await delivered
    })
    await publishPlayback(pendingSession)
    expect(hls.loadSource).toHaveBeenCalledExactlyOnceWith(STREAM_URL)
    expect(reads).toHaveBeenCalledOnce()
  })

  it('shouldNotAttachAnEarlierPendingStreamWhenTheReadHasAlreadyFoundItsReplacement', async () => {
    servePendingSession()
    const streamSession = replacementStream(2)
    const skipped = replacementStream(1)
    const playbackSession = readyPlaybackSession({ id: ready.id, streamSession })
    playbackSession.decisions = [SESSION, skipped, streamSession].map(({ id }) =>
      playbackDecision({ streamSessionId: id }),
    )
    server.use(graphql.query('PlaybackSession', answerWith({ playbackSession })))
    renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
    await attachedVideo(streamSession.streamUrl)
    await publishPlayback(ready)
    await publishPlayback(readyPlaybackSession({ id: ready.id, streamSession: skipped }))
    expect(hls.loadSource).toHaveBeenCalledExactlyOnceWith(streamSession.streamUrl)
  })

  it.each([
    { status: 'ready', skipped: 'refused' },
    { status: 'pending', skipped: 'refused' },
    { status: 'pending', skipped: 'started' },
  ])(
    'shouldProtectTheReturnFromLateChangesForTheSkippedAttempt($status after $skipped)',
    async ({ status, skipped }) => {
      serveSession()
      readCreatedSession = false
      const earlier = replacementStream(1)
      const returned = replacementStream(2)
      const first = playbackDecision({ streamSessionId: SESSION.id })
      const history = [first]
      if (skipped === 'started') history.push(playbackDecision({ streamSessionId: earlier.id }))
      const pending = (streamSessionId: string) => ({
        ...pendingSession,
        decisions: history,
        currentFormatAttempt: { ...pendingSession.currentFormatAttempt, streamSessionId },
      })
      const current = readyPlaybackSession({ id: ready.id, streamSession: returned })
      current.decisions = [...history, playbackDecision({ streamSessionId: returned.id })]
      const playbackSession = status === 'pending' ? pending(returned.id) : current
      server.use(graphql.query('PlaybackSession', answerWith({ playbackSession })))
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      await waitFor(() => expect(hls.destroy).toHaveBeenCalledOnce())
      await publishPlayback({ ...pending(earlier.id), decisions: [first] })
      if (skipped === 'started')
        await publishPlayback({
          ...readyPlaybackSession({ id: ready.id, streamSession: earlier }),
          decisions: history,
        })
      await publishPlayback(pending(returned.id))
      await publishPlayback(current)
      expect(hls.loadSource.mock.calls).toEqual([[STREAM_URL], [returned.streamUrl]])
      expect(hls.destroy).toHaveBeenCalledOnce()
    },
  )

  it.each(['registration', 'failed segment'])(
    'shouldAcceptAReadyAnswerAfterThePendingChangeArrives(%s)',
    async (reason) => {
      serveSession()
      readCreatedSession = reason !== 'registration'
      const streamSession = replacementStream(1)
      const held = deferred()
      const reads = vi.fn(async (): Promise<Response> => {
        await held.promise
        const playbackSession = readyPlaybackSession({ id: ready.id, streamSession })
        return HttpResponse.json({ data: { playbackSession } })
      })
      server.use(graphql.query('PlaybackSession', reads))
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      await attachedVideo()
      if (reason === 'failed segment') answerTheNextSegmentWith503({ fatal: true })
      await waitFor(() => expect(reads).toHaveBeenCalledOnce())
      await publishPlayback({
        ...pendingSession,
        currentFormatAttempt: {
          ...pendingSession.currentFormatAttempt,
          streamSessionId: streamSession.id,
        },
      })
      const delivered = answerDelivered('PlaybackSession')
      await act(async () => {
        held.resolve()
        await delivered
      })
      expect(hls.loadSource.mock.calls).toEqual([[STREAM_URL], [streamSession.streamUrl]])
    },
  )

  it('shouldUseTheFinalReadyAnswerWhenTheRegistrationReadFinishesWithTheSamePendingAttempt', async () => {
    servePendingSession()
    const registration = deferred()
    const final = deferred()
    const reads = vi.fn(async (): Promise<Response> => {
      const first = reads.mock.calls.length === 1
      await (first ? registration : final).promise
      return HttpResponse.json({ data: { playbackSession: first ? pendingSession : ready } })
    })
    server.use(graphql.query('PlaybackSession', reads))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
    await act(async () => vi.advanceTimersByTimeAsync(29_000))
    expect(reads).toHaveBeenCalledTimes(2)
    for (const read of [registration, final]) {
      const delivered = answerDelivered('PlaybackSession')
      await act(async () => {
        read.resolve()
        await delivered
      })
    }
    expect(hls.loadSource).toHaveBeenCalledExactlyOnceWith(STREAM_URL)
    expect(reads).toHaveBeenCalledTimes(2)
  })

  it('shouldRecoverReadinessMissedAfterTheRegistrationReadInsideTheOriginalDeadline', async () => {
    servePendingSession()
    const reads = vi.fn()
    server.use(
      graphql.query('PlaybackSession', () => {
        reads()
        return HttpResponse.json({
          data: { playbackSession: reads.mock.calls.length === 1 ? pendingSession : ready },
        })
      }),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)

    await act(async () => vi.advanceTimersByTimeAsync(25_000))
    expect(reads).toHaveBeenCalledOnce()
    expect(hls.loadSource).not.toHaveBeenCalled()
    await act(async () => vi.advanceTimersByTimeAsync(4_999))
    expect(reads).toHaveBeenCalledTimes(2)
    expect(hls.loadSource).toHaveBeenCalledExactlyOnceWith(STREAM_URL)
    await act(async () => vi.advanceTimersByTimeAsync(1))
    expect(screen.getByRole('alert')).toHaveTextContent('Playback is taking too long')
    expect(graphqlSocket.isLive(sessionChanged)).toBe(false)
  })

  it.each(['completion', 'missing', 'failure', 'refused'])(
    'shouldReleaseBothSubscriptionsWhenPlaybackEndsBy%s',
    async (end) => {
      servePendingSession()
      server.use(
        graphql.query(
          'PlaybackSession',
          answerWith({
            playbackSession: end === 'missing' ? null : pendingSession,
          }),
        ),
      )
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      await waitFor(() => expect(graphqlSocket.state.subscribes).toContain(sessionChanged))
      if (end === 'completion') graphqlSocket.complete(sessionChanged)
      if (end === 'failure')
        await publishPlayback(failedPlaybackSession(FAILED_ATTEMPT_ERRORS[0].error))
      if (end === 'refused')
        graphqlSocket.reject(sessionChanged, {
          message: 'Playback is no longer allowed.',
          extensions: { code: 'AUTHENTICATION_REQUIRED' },
        })
      const message =
        { failure: INVALID_PLAN, refused: 'Playback is no longer allowed.' }[end] ??
        "Playback couldn't start"
      expect(await screen.findByRole('alert')).toHaveTextContent(message)
      await waitFor(() => expect(graphqlSocket.openSockets()).toBe(0))
      expect(graphqlSocket.state.subscribes.filter((name) => name === sessionChanged)).toHaveLength(
        1,
      )
      expect(hls.loadSource).not.toHaveBeenCalled()
    },
  )

  it.each([
    { id: 'another-playback' },
    { currentFormatAttempt: null },
    { id: ready.id, currentFormatAttempt: { __typename: 'ReadyPlaybackFormatAttempt' } },
    { id: ready.id, currentFormatAttempt: { __typename: 'PendingPlaybackFormatAttempt' } },
  ])('shouldReadOnceForAnUnusableChangeAfterAnUnrelatedRegistrationAnswer(%#)', async (change) => {
    serveSession()
    readCreatedSession = false
    const streamSession = replacementStream(2)
    const reads = vi.fn((): Response => {
      const playbackSession =
        reads.mock.calls.length === 1
          ? readyPlaybackSession({ id: 'foreign', streamSession: replacementStream(1) })
          : readyPlaybackSession({ id: ready.id, streamSession })
      return HttpResponse.json({ data: { playbackSession } })
    })
    server.use(graphql.query('PlaybackSession', reads))
    renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
    await waitFor(() => expect(reads).toHaveBeenCalledOnce())
    await publishPlayback({ ...ready, ...change })
    await attachedVideo(streamSession.streamUrl)
    expect(reads).toHaveBeenCalledTimes(2)
    expect(hls.loadSource.mock.calls).toEqual([[STREAM_URL], [streamSession.streamUrl]])
    expect(graphqlSocket.isLive(sessionChanged)).toBe(true)
  })

  it('shouldKeepWaitingAfterAnEventAndItsRecoveryReadHaveFieldErrors', async () => {
    servePendingSession()
    const reads = vi.fn()
    server.use(
      graphql.query('PlaybackSession', () => {
        reads()
        return HttpResponse.json({
          data: { playbackSession: null },
          errors: [{ message: 'Unavailable' }],
        })
      }),
    )
    renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
    await waitFor(() => expect(reads).toHaveBeenCalledOnce())
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    graphqlSocket.publish(sessionChanged, {
      data: { playbackSessionChanged: null },
      errors: [{ message: 'Unavailable', path: ['playbackSessionChanged'] }],
    })
    await act(async () => vi.advanceTimersByTimeAsync(10_000))
    expect(reads).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    await publishPlayback(ready)
    await attachedVideo()
    expect(reads).toHaveBeenCalledTimes(2)
  })

  it('shouldEndTheOldPlaybackWithoutResubscribingWhenTheIdentityChanges', async () => {
    function SwitchProfile() {
      const auth = useAuth()
      return <button onClick={() => void auth.selectProfile('profile-2')}>Switch profile</button>
    }
    serveSession()
    server.use(
      http.post('/api/auth/select-profile', () =>
        HttpResponse.json({
          accessTokenExpiresAt: '2026-12-30T10:00:00Z',
          scope: 'profile',
        }),
      ),
    )
    const { user } = renderWithProviders(
      <>
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />
        <SwitchProfile />
      </>,
    )
    await attachedVideo()
    await waitFor(() => expect(graphqlSocket.isLive(sessionChanged)).toBe(true))
    await user.click(screen.getByRole('button', { name: 'Switch profile' }))
    await waitFor(() => expect(hls.destroy).toHaveBeenCalledOnce())
    expect(graphqlSocket.isLive(sessionChanged)).toBe(false)
    expect(graphqlSocket.state.subscribes.filter((name) => name === sessionChanged)).toHaveLength(1)
  })

  it('shouldShowTheTypedFailureWhenInitialPlaybackHasFailed', async () => {
    server.use(
      graphql.mutation('CreatePlaybackSession', () =>
        HttpResponse.json({
          data: {
            createPlaybackSession: {
              playbackSession: {
                ...readyPlaybackSession({ streamSession: SESSION }),
                currentFormatAttempt: {
                  __typename: 'FailedPlaybackFormatAttempt',
                  streamSessionId: SESSION.id,
                  error: {
                    __typename: 'PlaybackOutputMismatchError',
                    message:
                      "This video file can't be played. Ask your server admin to check the file.",
                  },
                },
              },
              userErrors: [],
            },
          },
        }),
      ),
    )

    renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "This video file can't be played. Ask your server admin to check the file.",
    )
    expect(hls.loadSource).not.toHaveBeenCalled()
  })

  it.each(FAILED_ATTEMPT_ERRORS)(
    'shouldShowAMessageWithoutAttachingWhenTheFirstAttemptFails($error.__typename, $shown)',
    async ({ error, shown }) => {
      server.use(
        graphql.mutation('CreatePlaybackSession', () =>
          HttpResponse.json({
            data: {
              createPlaybackSession: {
                playbackSession: failedPlaybackSession(error),
                userErrors: [],
              },
            },
          }),
        ),
      )

      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)

      expect(await screen.findByRole('alert')).toHaveTextContent(shown)
      expect(hls.loadSource).not.toHaveBeenCalled()
    },
  )

  it.each(FAILED_ATTEMPT_ERRORS)(
    'shouldEndPlaybackWithAMessageWhenTheReplacementAttemptFails($error.__typename, $shown)',
    async ({ error, shown }) => {
      serveSession()
      server.use(
        graphql.mutation('ReportPlaybackFormatFailure', () =>
          HttpResponse.json({
            data: {
              reportPlaybackFormatFailure: {
                playbackSession: {
                  ...readyPlaybackSession({ streamSession: SESSION }),
                  formatAttemptCount: 2,
                  currentFormatAttempt: {
                    __typename: 'PendingPlaybackFormatAttempt',
                    streamSessionId: 'sess-2',
                  },
                },
                userErrors: [],
              },
            },
          }),
        ),
      )
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      await attachedVideo()
      const onError = hls.on.mock.calls.find(([event]) => event === 'hlsError')?.[1]
      assert(onError)

      const reported = answerDelivered('ReportPlaybackFormatFailure')
      act(() =>
        onError('hlsError', {
          fatal: true,
          type: 'mediaError',
          details: 'manifestIncompatibleCodecsError',
        }),
      )

      await act(() => reported)
      const failed = failedPlaybackSession(error)
      await publishPlayback({
        ...failed,
        currentFormatAttempt: { ...failed.currentFormatAttempt, streamSessionId: 'sess-2' },
      })
      expect(await screen.findByRole('alert')).toHaveTextContent(shown)
      expect(hls.destroy).toHaveBeenCalledOnce()
      expect(hls.loadSource).toHaveBeenCalledOnce()
    },
  )

  it.each(FAILED_ATTEMPT_ERRORS)(
    'shouldEndPlaybackWithAMessageWhenRecoveryFromANonFatalStreamErrorFindsTheAttemptFailed($error.__typename, $shown)',
    async ({ error, shown }) => {
      serveSession()
      const failures: unknown[] = []
      server.use(
        graphql.query('PlaybackSession', () =>
          HttpResponse.json({ data: { playbackSession: failedPlaybackSession(error) } }),
        ),
        graphql.mutation('ReportPlaybackFormatFailure', ({ variables }) => {
          failures.push(variables)
          return HttpResponse.json({ errors: [{ message: 'Unexpected format report' }] })
        }),
      )
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await attachedVideo()
      loadMetadata(video)
      const onError = hls.on.mock.calls.find(([event]) => event === 'hlsError')?.[1]
      assert(onError)

      act(() =>
        onError('hlsError', { fatal: false, type: 'networkError', response: { code: 503 } }),
      )

      expect(await screen.findByRole('alert')).toHaveTextContent(shown)
      expect(hls.destroy).toHaveBeenCalledOnce()
      expect(hls.loadSource).toHaveBeenCalledOnce()
      expect(failures).toEqual([])
    },
  )

  it.each(
    ['end', 'failure'].flatMap((outcome) =>
      ['read', 'event', 'superseded'].map((via) => ({ outcome, via })),
    ),
  )(
    'shouldRespectTheReportedAttemptAfterALostFormatReply($outcome, $via)',
    async ({ outcome, via }) => {
      const { video, reports } = await playTheShortCopy({ namedOnAttach: false })
      playheadAt(video, REAL_END_SECONDS)
      const terminal =
        outcome === 'end'
          ? readyPlaybackSession({
              streamSession: { ...SESSION, mediaEndSeconds: REAL_END_SECONDS },
            })
          : failedPlaybackSession(FAILED_ATTEMPT_ERRORS[0].error)
      const report = vi.fn(networkFailure)
      const reads = vi.fn((): Response =>
        HttpResponse.json({
          data: { playbackSession: via === 'read' ? terminal : ready },
        }),
      )
      server.use(
        graphql.mutation('ReportPlaybackFormatFailure', report),
        graphql.query('PlaybackSession', reads),
      )
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      refuseTheStreamsFormat()
      await act(async () => vi.advanceTimersByTimeAsync(4_000))
      const streamSession = replacementStream(1)
      if (via === 'superseded') {
        await publishPlayback({
          ...pendingSession,
          currentFormatAttempt: {
            ...pendingSession.currentFormatAttempt,
            streamSessionId: streamSession.id,
          },
        })
      }
      if (via !== 'read') await publishPlayback(terminal)
      if (via === 'superseded') {
        await publishPlayback(readyPlaybackSession({ id: ready.id, streamSession }))
        loadMetadata(video)
        loadFirstFrame(video)
        await publishPlayback(terminal)
      }
      await act(async () => vi.advanceTimersByTimeAsync(60_000))
      expect(reads).toHaveBeenCalledOnce()
      expect(report).toHaveBeenCalledOnce()
      if (via === 'superseded') {
        expect(video.paused).toBe(false)
        expect(hls.loadSource.mock.calls).toEqual([[STREAM_URL], [streamSession.streamUrl]])
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
        return
      }
      expect(hls.loadSource).toHaveBeenCalledOnce()
      if (outcome === 'failure') {
        expect(screen.getByRole('alert')).toHaveTextContent(INVALID_PLAN)
        return
      }
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(video.paused).toBe(true)
      expect(reports.filter((item) => item.state === 'STOPPED')).toEqual([
        { sessionId: SESSION.id, positionSeconds: REAL_END_SECONDS, state: 'STOPPED' },
      ])
    },
  )

  it.each(['replacement', 'old stream', 'offline'])(
    'shouldFollowTheReplacementWhenTheFormatReportIsLostAndTheReadFindsThe$0',
    async (found) => {
      serveSession()
      const report = vi.fn(networkFailure)
      server.use(graphql.mutation('ReportPlaybackFormatFailure', report))
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await attachedVideo()
      loadMetadata(video)
      loadFirstFrame(video)
      const streamSession = replacementStream(1)
      const next = readyPlaybackSession({ id: ready.id, streamSession })
      const reads = vi.fn(() => {
        if (found === 'offline') return networkFailure()
        return HttpResponse.json({
          data: { playbackSession: found === 'replacement' ? next : ready },
        })
      })
      server.use(graphql.query('PlaybackSession', reads))
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      refuseTheStreamsFormat()
      await act(async () => vi.advanceTimersByTimeAsync(12_000))
      expect(reads).toHaveBeenCalledOnce()
      expect(hls.loadSource).toHaveBeenCalledTimes(found === 'replacement' ? 2 : 1)
      await publishPlayback(next)
      loadMetadata(video)
      loadFirstFrame(video)
      await act(async () => vi.advanceTimersByTimeAsync(30_000))
      expect(hls.loadSource.mock.calls).toEqual([[STREAM_URL], [streamSession.streamUrl]])
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(report).toHaveBeenCalledOnce()
      expect(reads).toHaveBeenCalledOnce()
    },
  )

  it.each(['pending push', 'ready push', 'old read'])(
    'shouldAttachOnlyTheCurrentAttemptWhenFormatReportingOverlapsAChange($0)',
    async (order) => {
      serveSession()
      const hold = deferred()
      const streamSession = replacementStream(2)
      const next = readyPlaybackSession({ id: ready.id, streamSession })
      const pending = {
        ...pendingSession,
        currentFormatAttempt: {
          ...pendingSession.currentFormatAttempt,
          streamSessionId: streamSession.id,
        },
      }
      const report = vi.fn(async (): Promise<Response> => {
        await hold.promise
        const playbackSession = order === 'ready push' ? pending : next
        return HttpResponse.json({
          data: { reportPlaybackFormatFailure: { playbackSession, userErrors: [] } },
        })
      })
      server.use(graphql.mutation('ReportPlaybackFormatFailure', report))
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      await attachedVideo()
      refuseTheStreamsFormat()
      await waitFor(() => expect(report).toHaveBeenCalledOnce())
      if (order === 'old read') {
        const read = answerDelivered('PlaybackSession')
        server.use(graphql.query('PlaybackSession', answerWith({ playbackSession: ready })))
        window.dispatchEvent(new Event('online'))
        await act(() => read)
        expect(hls.loadSource).toHaveBeenCalledOnce()
      }
      if (order === 'pending push') await publishPlayback(pending)
      if (order === 'ready push') await publishPlayback(next)
      const delivered = answerDelivered('ReportPlaybackFormatFailure')
      await act(async () => {
        hold.resolve()
        await delivered
      })
      expect(hls.loadSource.mock.calls).toEqual([[STREAM_URL], [streamSession.streamUrl]])
      expect(hls.destroy).toHaveBeenCalledOnce()
    },
  )

  it.each([true, false])(
    'shouldPreserveSecondsAndPlaybackIntentWhenAFormatIsRejected(%s)',
    async (playing) => {
      const timelineReports = serveSession()
      const failures: unknown[] = []
      let statusQueries = 0
      const nextStream = {
        ...SESSION,
        id: 'sess-2',
        streamUrl: '/api/stream/second/multivariant.m3u8?t=next-token',
      }
      server.use(
        graphql.mutation('ReportPlaybackFormatFailure', ({ variables }) => {
          failures.push(variables)
          return HttpResponse.json({
            data: {
              reportPlaybackFormatFailure: {
                playbackSession: {
                  ...readyPlaybackSession({ streamSession: SESSION }),
                  formatAttemptCount: 2,
                  currentFormatAttempt: {
                    __typename: 'PendingPlaybackFormatAttempt',
                    streamSessionId: 'sess-2',
                  },
                },
                userErrors: [],
              },
            },
          })
        }),
        graphql.query('PlaybackSession', () => {
          statusQueries++
          return HttpResponse.error()
        }),
      )
      renderWithProviders(
        <Player
          playbackPlatform={withoutDecodingInfo}
          mediaFileId="abcd"
          startPositionSeconds={12}
        />,
      )
      const video = await attachedVideo()
      loadMetadata(video)
      playheadAt(video, 73.25)
      if (!playing) pressPause(video)
      act(() => {
        video.muted = true
      })
      hls.destroy.mockImplementationOnce(() => video.load())
      const oldError = hls.on.mock.calls.find(([event]) => event === 'hlsError')?.[1]
      assert(oldError)

      const reported = answerDelivered('ReportPlaybackFormatFailure')
      act(() => {
        oldError('hlsError', {
          fatal: true,
          type: 'mediaError',
          details: 'manifestIncompatibleCodecsError',
        })
        oldError('hlsError', {
          fatal: true,
          type: 'mediaError',
          details: 'manifestIncompatibleCodecsError',
        })
      })

      await act(() => reported)
      await publishPlayback({
        ...readyPlaybackSession({ id: 'playback-sess-1', streamSession: nextStream }),
        formatAttemptCount: 2,
      })
      await waitFor(() => expect(hls.loadSource).toHaveBeenCalledWith(nextStream.streamUrl))
      loadMetadata(video)
      expect(video.currentTime).toBe(73.25)
      expect(video.paused).toBe(!playing)
      expect(video.muted).toBe(true)
      expect(failures).toEqual([
        {
          input: {
            playbackSessionId: 'playback-sess-1',
            streamSessionId: 'sess-1',
            reason: 'UNSUPPORTED_FORMAT',
          },
        },
      ])
      act(() => {
        oldError('hlsError', {
          fatal: true,
          type: 'mediaError',
          details: 'manifestIncompatibleCodecsError',
        })
        oldError('hlsError', { fatal: true, type: 'networkError', response: { code: 503 } })
      })
      playheadAt(video, 85.5)
      await waitFor(() =>
        expect(timelineReports).toContainEqual({
          sessionId: 'sess-2',
          positionSeconds: 85,
          state: 'PLAYING',
        }),
      )
      expect(failures).toHaveLength(1)
      expect(statusQueries).toBe(0)
      expect(timelineReports).not.toContainEqual(expect.objectContaining({ positionSeconds: 0 }))
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    },
  )

  it.each([
    { mse: true, pauseBeforeMetadata: false },
    { mse: false, pauseBeforeMetadata: false },
    { mse: true, pauseBeforeMetadata: true },
    { mse: false, pauseBeforeMetadata: true },
  ])(
    'shouldPreserveLatestIntentAfterConcreteDecodeFailure($mse, $pauseBeforeMetadata)',
    async ({ mse, pauseBeforeMetadata }) => {
      serveSession()
      hls.supported = mse
      const failures: unknown[] = []
      const nextStream = {
        ...SESSION,
        id: 'sess-2',
        streamUrl: '/api/stream/decoded/multivariant.m3u8?t=next-token',
      }
      server.use(
        graphql.mutation('ReportPlaybackFormatFailure', ({ variables }) => {
          failures.push(variables)
          return HttpResponse.json({
            data: {
              reportPlaybackFormatFailure: {
                playbackSession: readyPlaybackSession({
                  id: 'playback-sess-1',
                  streamSession: nextStream,
                }),
                userErrors: [],
              },
            },
          })
        }),
      )
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      const video = await (mse ? attachedVideo() : nativeVideo())
      loadMetadata(video)
      playheadAt(video, 44.75)
      if (mse) hls.destroy.mockImplementationOnce(() => video.load())
      Object.defineProperty(video, 'error', { configurable: true, value: { code: 3 } })

      fireEvent(video, new Event('error'))
      fireEvent(video, new Event('error'))

      await waitFor(() => {
        if (mse) expect(hls.loadSource).toHaveBeenCalledWith(nextStream.streamUrl)
        if (!mse) expect(video).toHaveAttribute('src', nextStream.streamUrl)
      })
      if (pauseBeforeMetadata) {
        await user.click(screen.getByRole('button', { name: 'Play' }))
        await user.click(screen.getByRole('button', { name: 'Pause' }))
      }
      loadMetadata(video)
      expect(video.currentTime).toBe(44.75)
      expect(video.paused).toBe(pauseBeforeMetadata)
      expect(failures).toEqual([
        {
          input: {
            playbackSessionId: 'playback-sess-1',
            streamSessionId: 'sess-1',
            reason: 'DECODE_ERROR',
          },
        },
      ])
    },
  )

  it.each([
    { code: 404, fatal: true },
    { code: 404, fatal: false },
    { code: 503, fatal: true },
    { code: 503, fatal: false },
  ])(
    'shouldReconcileThePublicationGapWithoutReportingAFormatFailureOn$code(fatal=$fatal)',
    async ({ code, fatal }) => {
      serveSession()
      const failures: unknown[] = []
      let queries = 0
      const nextStream = {
        ...SESSION,
        id: 'sess-2',
        streamUrl: '/api/stream/recovered/multivariant.m3u8?t=next-token',
      }
      server.use(
        graphql.mutation('ReportPlaybackFormatFailure', ({ variables }) => {
          failures.push(variables)
          return HttpResponse.json({ errors: [{ message: 'Unexpected format failure report' }] })
        }),
        graphql.query('PlaybackSession', () => {
          queries += 1
          return HttpResponse.json({ data: { playbackSession: ready } })
        }),
      )
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await attachedVideo()
      loadMetadata(video)
      playheadAt(video, 61.5)
      const oldError = hls.on.mock.calls.find(([event]) => event === 'hlsError')?.[1]
      assert(oldError)

      act(() =>
        oldError('hlsError', {
          fatal,
          type: 'networkError',
          details: 'fragLoadError',
          response: { code },
        }),
      )

      await waitFor(() => expect(queries).toBe(1))
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      await act(async () => vi.advanceTimersByTimeAsync(7_000))
      expect(queries).toBe(1)
      await publishPlayback({
        ...ready,
        formatAttemptCount: 2,
        currentFormatAttempt: {
          __typename: 'PendingPlaybackFormatAttempt',
          streamSessionId: nextStream.id,
        },
      })
      await act(async () => vi.advanceTimersByTimeAsync(6_000))
      await publishPlayback({
        ...readyPlaybackSession({ id: ready.id, streamSession: nextStream }),
        formatAttemptCount: 2,
      })
      await attachedVideo(nextStream.streamUrl)
      loadMetadata(video)
      expect(video.currentTime).toBe(61.5)
      expect(queries).toBe(1)
      expect(failures).toEqual([])
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    },
  )

  it.each([
    { code: 503, fatal: true, pending: true },
    { code: 503, fatal: false, pending: true },
    { code: 503, fatal: true, pending: false },
  ])(
    'shouldRecoverAMissedReadyReplacementBeforeTheEarlierSegmentDeadline($code, fatal=$fatal, pending=$pending)',
    async ({ code, fatal, pending }) => {
      serveSession()
      const streamSession = replacementStream(2)
      const next = readyPlaybackSession({ id: ready.id, streamSession })
      const reads = vi.fn((): Response =>
        HttpResponse.json({
          data: { playbackSession: reads.mock.calls.length === 1 ? ready : next },
        }),
      )
      server.use(graphql.query('PlaybackSession', reads))
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await attachedVideo()
      loadMetadata(video)
      loadFirstFrame(video)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const onError = hls.on.mock.calls.findLast(([event]) => event === 'hlsError')?.[1]
      act(() => onError?.('hlsError', { fatal, type: 'networkError', response: { code } }))
      await act(async () => vi.advanceTimersByTimeAsync(7_000))
      if (pending)
        await publishPlayback({
          ...pendingSession,
          currentFormatAttempt: {
            ...pendingSession.currentFormatAttempt,
            streamSessionId: streamSession.id,
          },
        })
      await act(async () => vi.advanceTimersByTimeAsync(20_000))
      expect(reads).toHaveBeenCalledOnce()
      await act(async () => vi.advanceTimersByTimeAsync(2_999))
      expect(hls.loadSource).toHaveBeenLastCalledWith(streamSession.streamUrl)
      loadMetadata(video)
      loadFirstFrame(video)
      await act(async () => vi.advanceTimersByTimeAsync(15_000))
      expect(reads).toHaveBeenCalledTimes(2)
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    },
  )

  it('shouldReconcileOnceWhenAFatalSegmentErrorOverlapsTheStartupDeadline', async () => {
    serveSession()
    const reads = vi.fn((): Response => HttpResponse.json({ data: { playbackSession: ready } }))
    server.use(graphql.query('PlaybackSession', reads))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
    await act(async () => vi.advanceTimersByTimeAsync(100))
    answerTheNextSegmentWith503({ fatal: true })
    await act(async () => vi.advanceTimersByTimeAsync(29_899))
    expect(reads).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    await act(async () => vi.advanceTimersByTimeAsync(1))
    expect(screen.getByRole('alert')).toHaveTextContent('Playback is taking too long')
  })

  it.each(['native unsupported', 'network becomes fatal', 'network remains recoverable'])(
    'shouldBoundStatusReconciliationWithoutSpendingAFormatAttempt(%s)',
    async (kind) => {
      serveSession()
      hls.supported = kind !== 'native unsupported'
      const observed = deferred()
      const failures: unknown[] = []
      server.use(
        graphql.query('PlaybackSession', () => {
          observed.resolve()
          return HttpResponse.json({
            data: { playbackSession: readyPlaybackSession({ streamSession: SESSION }) },
          })
        }),
        graphql.mutation('ReportPlaybackFormatFailure', ({ variables }) => {
          failures.push(variables)
          return HttpResponse.json({ errors: [{ message: 'Unexpected format report' }] })
        }),
      )
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await (hls.supported ? attachedVideo() : nativeVideo())
      loadMetadata(video)
      loadFirstFrame(video)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      if (kind === 'native unsupported') {
        deliverTheNativeStream()
        await failEachLoadFor(video, 4, 2_000)
      }
      const onError = hls.on.mock.calls.find(([event]) => event === 'hlsError')?.[1]
      if (kind !== 'native unsupported') {
        act(() =>
          onError?.('hlsError', { fatal: false, type: 'networkError', response: { code: 503 } }),
        )
      }
      await observed.promise
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      if (kind === 'network becomes fatal') {
        act(() =>
          onError?.('hlsError', { fatal: true, type: 'networkError', response: { code: 503 } }),
        )
      }

      await act(async () => vi.advanceTimersByTimeAsync(30_000))

      if (kind === 'network remains recoverable') {
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
        expect(hls.destroy).not.toHaveBeenCalled()
      } else {
        expect(screen.getByRole('alert')).toHaveTextContent("Playback couldn't start.")
      }
      expect(failures).toEqual([])
    },
  )

  it('shouldDiscardAnOldStatusResponseWhenAConcreteFormatReportReplacesItsStream', async () => {
    serveSession()
    const statusStarted = deferred()
    const statusResponse = deferred()
    const nextStream = {
      ...SESSION,
      id: 'sess-2',
      streamUrl: '/api/stream/current/multivariant.m3u8?t=next-token',
    }
    server.use(
      graphql.query('PlaybackSession', async () => {
        statusStarted.resolve()
        await statusResponse.promise
        return HttpResponse.json({
          data: { playbackSession: readyPlaybackSession({ streamSession: SESSION }) },
        })
      }),
      graphql.mutation('ReportPlaybackFormatFailure', () =>
        HttpResponse.json({
          data: {
            reportPlaybackFormatFailure: {
              playbackSession: readyPlaybackSession({
                id: 'playback-sess-1',
                streamSession: nextStream,
              }),
              userErrors: [],
            },
          },
        }),
      ),
    )
    renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
    await attachedVideo()
    const onError = hls.on.mock.calls.find(([event]) => event === 'hlsError')?.[1]
    assert(onError)
    act(() => onError('hlsError', { fatal: false, type: 'networkError', response: { code: 503 } }))
    await statusStarted.promise

    act(() =>
      onError('hlsError', {
        fatal: true,
        type: 'mediaError',
        details: 'bufferIncompatibleCodecsError',
      }),
    )
    await waitFor(() => expect(hls.loadSource).toHaveBeenLastCalledWith(nextStream.streamUrl))
    await act(async () => statusResponse.resolve())

    expect(hls.loadSource.mock.calls).toEqual([[STREAM_URL], [nextStream.streamUrl]])
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shouldCloseTheLogicalSessionAndIgnorePendingStatusWhenThePlayerLeaves', async () => {
    readCreatedSession = false
    const statusStarted = deferred()
    const statusResponse = deferred()
    const destroyed: unknown[] = []
    server.use(
      graphql.mutation('CreatePlaybackSession', () =>
        HttpResponse.json({
          data: {
            createPlaybackSession: {
              playbackSession: {
                ...readyPlaybackSession({ streamSession: SESSION }),
                currentFormatAttempt: {
                  __typename: 'PendingPlaybackFormatAttempt',
                  streamSessionId: SESSION.id,
                },
              },
              userErrors: [],
            },
          },
        }),
      ),
      graphql.query('PlaybackSession', async () => {
        statusStarted.resolve()
        await statusResponse.promise
        return HttpResponse.json({
          data: { playbackSession: readyPlaybackSession({ streamSession: SESSION }) },
        })
      }),
      graphql.mutation('DestroyPlaybackSession', ({ variables }) => {
        destroyed.push(variables)
        return HttpResponse.json({
          data: { destroyPlaybackSession: destroyedPlaybackSession(variables) },
        })
      }),
    )
    const { unmount } = renderWithProviders(
      <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
    )
    await act(() => statusStarted.promise)

    unmount()
    await waitFor(() =>
      expect(destroyed).toEqual([{ input: { playbackSessionId: 'playback-sess-1' } }]),
    )
    await act(async () => statusResponse.resolve())

    expect(hls.loadSource).not.toHaveBeenCalled()
    expect(destroyed).toHaveLength(1)
  })

  it.each([
    { type: 'networkError', details: 'fragLoadError' },
    { type: 'mediaError', details: 'bufferStalledError' },
    { type: 'mediaError', details: 'bufferFullError' },
    { type: 'mediaError', details: 'bufferNudgeOnStall' },
    { type: 'mediaError', details: 'mediaSourceRequiresReset' },
    { type: 'mediaError', details: 'fragParsingError' },
    {
      type: 'mediaError',
      details: 'bufferAppendError',
      error: new DOMException('Quota', 'QuotaExceededError'),
    },
    {
      type: 'mediaError',
      details: 'bufferAddCodecError',
      error: new DOMException('State', 'InvalidStateError'),
    },
  ])('shouldNotReportAFormatFailureForAnIndeterminateHlsError($details)', async (error) => {
    serveSession()
    const failures: unknown[] = []
    server.use(
      graphql.mutation('ReportPlaybackFormatFailure', ({ variables }) => {
        failures.push(variables)
        return HttpResponse.json({ errors: [{ message: 'Unexpected format report' }] })
      }),
    )
    renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
    await attachedVideo()
    const onError = hls.on.mock.calls.find(([event]) => event === 'hlsError')?.[1]
    assert(onError)

    act(() => onError('hlsError', { fatal: true, ...error }))

    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(failures).toEqual([])
  })

  it('shouldPreserveTheRequestedResumeWhenTheInitialCodecFailsBeforeMetadata', async () => {
    serveSession()
    const nextStream = {
      ...SESSION,
      id: 'sess-2',
      streamUrl: '/api/stream/resumed/multivariant.m3u8?t=next-token',
    }
    server.use(
      graphql.mutation('ReportPlaybackFormatFailure', () =>
        HttpResponse.json({
          data: {
            reportPlaybackFormatFailure: {
              playbackSession: readyPlaybackSession({
                id: 'playback-sess-1',
                streamSession: nextStream,
              }),
              userErrors: [],
            },
          },
        }),
      ),
    )
    renderWithProviders(
      <Player
        playbackPlatform={withoutDecodingInfo}
        mediaFileId="abcd"
        startPositionSeconds={143.5}
      />,
    )
    const video = await attachedVideo()
    const onError = hls.on.mock.calls.find(([event]) => event === 'hlsError')?.[1]
    assert(onError)

    act(() =>
      onError('hlsError', {
        fatal: true,
        type: 'mediaError',
        details: 'manifestIncompatibleCodecsError',
      }),
    )
    await waitFor(() => expect(hls.loadSource).toHaveBeenLastCalledWith(nextStream.streamUrl))
    loadMetadata(video)

    expect(video.currentTime).toBe(143.5)
    expect(video.paused).toBe(false)
  })

  it('shouldKeepQueuedTimelineReportsBoundToTheirChildDuringHandover', async () => {
    serveSession()
    const reportStarted = deferred()
    const reportResponse = deferred()
    const reports: unknown[] = []
    const nextStream = {
      ...SESSION,
      id: 'sess-2',
      streamUrl: '/api/stream/timeline/multivariant.m3u8?t=next-token',
    }
    server.use(
      graphql.mutation('ReportStreamSessionTimeline', async ({ variables }) => {
        reports.push(variables)
        if (variables.sessionId === SESSION.id) {
          reportStarted.resolve()
          await reportResponse.promise
        }
        return HttpResponse.json({ data: { reportStreamSessionTimeline: true } })
      }),
      graphql.mutation('ReportPlaybackFormatFailure', () =>
        HttpResponse.json({
          data: {
            reportPlaybackFormatFailure: {
              playbackSession: readyPlaybackSession({
                id: 'playback-sess-1',
                streamSession: nextStream,
              }),
              userErrors: [],
            },
          },
        }),
      ),
    )
    renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
    const video = await attachedVideo()
    loadMetadata(video)
    playheadAt(video, 12)
    await reportStarted.promise
    playheadAt(video, 25)
    const onError = hls.on.mock.calls.find(([event]) => event === 'hlsError')?.[1]
    assert(onError)

    act(() =>
      onError('hlsError', {
        fatal: true,
        type: 'mediaError',
        details: 'bufferIncompatibleCodecsError',
      }),
    )
    await waitFor(() => expect(hls.loadSource).toHaveBeenLastCalledWith(nextStream.streamUrl))
    loadMetadata(video)
    playheadAt(video, 38)
    await act(async () => reportResponse.resolve())

    await waitFor(() =>
      expect(reports).toEqual([
        { sessionId: 'sess-1', positionSeconds: 12, state: 'PLAYING' },
        { sessionId: 'sess-2', positionSeconds: 38, state: 'PLAYING' },
      ]),
    )
  })

  it.each(['invalid', 'transport', 'exhausted'])(
    'shouldShowTheFailureWithoutCreatingAnotherSessionWhenAFormatReportFails(%s)',
    async (kind) => {
      serveSession()
      let reports = 0
      server.use(
        graphql.mutation('ReportPlaybackFormatFailure', () => {
          reports += 1
          if (kind === 'transport')
            return HttpResponse.json({ errors: [{ message: 'Unavailable' }] })
          if (kind === 'invalid')
            return HttpResponse.json({
              data: {
                reportPlaybackFormatFailure: {
                  playbackSession: null,
                  userErrors: [{ __typename: 'InvalidIdError', message: 'Not a stream session.' }],
                },
              },
            })
          return HttpResponse.json({
            data: {
              reportPlaybackFormatFailure: {
                playbackSession: {
                  ...readyPlaybackSession({ streamSession: SESSION }),
                  currentFormatAttempt: {
                    __typename: 'FailedPlaybackFormatAttempt',
                    streamSessionId: SESSION.id,
                    error: {
                      __typename: 'PlaybackFormatAttemptsExhaustedError',
                      message: 'No format attempts remain.',
                    },
                  },
                },
                userErrors: [],
              },
            },
          })
        }),
      )
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      await attachedVideo()
      const onError = hls.on.mock.calls.find(([event]) => event === 'hlsError')?.[1]
      assert(onError)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      act(() =>
        onError('hlsError', {
          fatal: true,
          type: 'mediaError',
          details: 'bufferAddCodecError',
          error: new DOMException('Unsupported', 'NotSupportedError'),
        }),
      )

      if (kind === 'transport') {
        await act(async () => vi.advanceTimersByTimeAsync(29_999))
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
        await act(async () => vi.advanceTimersByTimeAsync(1))
      }
      vi.useRealTimers()
      const message = {
        invalid: 'Not a stream session.',
        transport: "Playback couldn't start.",
        exhausted: 'No format attempts remain.',
      }[kind]
      expect(await screen.findByRole('alert')).toHaveTextContent(message ?? '')
      expect(reports).toBe(1)
      expect(hls.loadSource).toHaveBeenCalledOnce()
    },
  )

  it('shouldStartANewPlaybackSessionAtTheSavedPositionWhenTheFormatReportFindsNoPlaybackSession', async () => {
    const created = recordCreatedSessions()
    server.use(
      graphql.mutation('ReportPlaybackFormatFailure', () =>
        HttpResponse.json({
          data: {
            reportPlaybackFormatFailure: {
              playbackSession: null,
              userErrors: [PLAYBACK_SESSION_CLOSED],
            },
          },
        }),
      ),
    )
    renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
    const video = await attachedVideo()
    loadMetadata(video)
    loadFirstFrame(video)
    playheadAt(video, 42)
    const onError = hls.on.mock.calls.findLast(([event]) => event === 'hlsError')?.[1]
    assert(onError)

    act(() =>
      onError('hlsError', {
        fatal: true,
        type: 'mediaError',
        details: 'bufferAddCodecError',
        error: new DOMException('Unsupported', 'NotSupportedError'),
      }),
    )

    await waitFor(() => expect(hls.loadSource).toHaveBeenCalledTimes(2))
    expect(created.map((input) => input.startPositionSeconds)).toEqual([undefined, 42])
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shouldShowFailureWhenTheStatusOfAStreamThatTimedOutForGoodCannotBeRead', async () => {
    serveSession()
    server.use(
      graphql.query('PlaybackSession', () =>
        HttpResponse.json({ errors: [{ message: 'Unavailable' }] }),
      ),
    )
    renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
    await attachedVideo()
    const onError = hls.on.mock.calls.find(([event]) => event === 'hlsError')?.[1]
    assert(onError)

    act(() =>
      onError('hlsError', { fatal: true, type: 'networkError', details: 'fragLoadTimeOut' }),
    )

    expect(await screen.findByRole('alert')).toHaveTextContent("Playback couldn't start.")
    expect(hls.loadSource).toHaveBeenCalledOnce()
  })

  it('shouldReleaseOwnershipWhileAFormatReportIsPendingAfterUnmount', async () => {
    serveSession()
    const reportStarted = deferred()
    const reportResponse = deferred()
    const destroyed: unknown[] = []
    server.use(
      graphql.mutation('ReportPlaybackFormatFailure', async () => {
        reportStarted.resolve()
        await reportResponse.promise
        return HttpResponse.json({
          data: {
            reportPlaybackFormatFailure: {
              playbackSession: readyPlaybackSession({ streamSession: SESSION }),
              userErrors: [],
            },
          },
        })
      }),
      graphql.mutation('DestroyPlaybackSession', ({ variables }) => {
        destroyed.push(variables)
        return HttpResponse.json({
          data: { destroyPlaybackSession: destroyedPlaybackSession(variables) },
        })
      }),
    )
    const { unmount } = renderWithProviders(
      <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
    )
    await attachedVideo()
    const onError = hls.on.mock.calls.find(([event]) => event === 'hlsError')?.[1]
    assert(onError)
    act(() =>
      onError('hlsError', {
        fatal: true,
        type: 'mediaError',
        details: 'bufferIncompatibleCodecsError',
      }),
    )
    await reportStarted.promise

    unmount()
    await waitFor(() =>
      expect(destroyed).toEqual([{ input: { playbackSessionId: 'playback-sess-1' } }]),
    )
    await act(async () => reportResponse.resolve())

    expect(hls.loadSource).toHaveBeenCalledOnce()
  })

  it('shouldKeepPlaybackTokensOutOfTheApolloCacheAcrossHandover', async () => {
    serveSession()
    let readCache: (() => string) | undefined
    function ObservedPlayer() {
      const client = useApolloClient()
      useEffect(() => {
        readCache = () => JSON.stringify(client.cache.extract())
      }, [client])
      return <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />
    }
    const nextStream = {
      ...SESSION,
      id: 'sess-2',
      streamUrl: '/api/stream/secret/multivariant.m3u8?t=next-secret',
    }
    server.use(
      graphql.mutation('ReportPlaybackFormatFailure', () =>
        HttpResponse.json({
          data: {
            reportPlaybackFormatFailure: {
              playbackSession: readyPlaybackSession({
                id: 'playback-sess-1',
                streamSession: nextStream,
              }),
              userErrors: [],
            },
          },
        }),
      ),
    )
    renderWithProviders(<ObservedPlayer />)
    await attachedVideo()
    assert(readCache)
    expect(readCache()).not.toContain('playback-token')
    const onError = hls.on.mock.calls.find(([event]) => event === 'hlsError')?.[1]
    assert(onError)

    act(() =>
      onError('hlsError', {
        fatal: true,
        type: 'mediaError',
        details: 'manifestIncompatibleCodecsError',
      }),
    )
    await waitFor(() => expect(hls.loadSource).toHaveBeenLastCalledWith(nextStream.streamUrl))

    expect(readCache()).not.toContain('next-secret')
  })

  it('shouldAbandonStalledTimelineReportsAndReleaseTheSessionBeforeReplacement', async () => {
    const reportStarted = deferred()
    const reportResponse = deferred()
    const reports: TimelineReport[] = []
    let reportAborted = false
    const activeSessions = serveSingleWorkerSlot()
    server.use(
      graphql.mutation('ReportStreamSessionTimeline', async ({ variables, request }) => {
        reports.push(variables as unknown as TimelineReport)
        request.signal.addEventListener('abort', () => {
          reportAborted = true
        })
        reportStarted.resolve()
        await reportResponse.promise
        return HttpResponse.json({ data: { reportStreamSessionTimeline: true } })
      }),
    )
    const { unmount } = renderWithProviders(<Harness />)
    const video = await attachedVideo('/api/stream/a/multivariant.m3u8?t=playback-token')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    playheadAt(video, 12)
    await reportStarted.promise
    playheadAt(video, 25)
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))

    await act(async () => vi.advanceTimersByTimeAsync(10_000))
    vi.useRealTimers()
    await waitFor(() =>
      expect(hls.loadSource).toHaveBeenLastCalledWith(
        '/api/stream/b/multivariant.m3u8?t=playback-token',
      ),
    )
    expect(reportAborted).toBe(true)
    expect(reports).toEqual([{ sessionId: 'sess-a', positionSeconds: 12, state: 'PLAYING' }])
    expect(activeSessions).toEqual(new Set(['playback-sess-b']))
    reportResponse.resolve()
    unmount()
    await waitFor(() => expect(activeSessions.size).toBe(0))
  })

  it('shouldPreserveOrderedProgressWhenASlowReportFinishesDuringPlayback', async () => {
    const started = deferred()
    const response = deferred()
    const saved: number[] = []
    let aborted = false
    serveSession()
    server.use(
      graphql.mutation('ReportStreamSessionTimeline', async ({ variables, request }) => {
        request.signal.addEventListener('abort', () => {
          aborted = true
        })
        started.resolve()
        await response.promise
        saved.push(variables.positionSeconds as number)
        return HttpResponse.json({ data: { reportStreamSessionTimeline: true } })
      }),
    )
    renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
    const video = await attachedVideo()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    playheadAt(video, 12)
    await started.promise
    playheadAt(video, 25)

    await act(async () => vi.advanceTimersByTimeAsync(10_000))
    vi.useRealTimers()
    expect(aborted).toBe(false)
    response.resolve()
    await waitFor(() => expect(saved).toEqual([12, 25]))
  })

  it('shouldBoundTheWaitForDestructionWithoutStartingAnotherSessionBeforeAcknowledgement', async () => {
    const destructionStarted = deferred()
    const destructionResponse = deferred()
    const attempts: string[] = []
    const activeSessions = serveSingleWorkerSlot({
      onCreateAttempt: (mediaFileId) => attempts.push(mediaFileId),
      beforeDestroyed: async () => {
        destructionStarted.resolve()
        await destructionResponse.promise
      },
    })
    const { user, unmount } = renderWithProviders(<Harness />)
    await attachedVideo('/api/stream/a/multivariant.m3u8?t=playback-token')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    await destructionStarted.promise

    await act(async () => vi.advanceTimersByTimeAsync(30_000))
    vi.useRealTimers()
    expect(screen.getByRole('alert')).toHaveTextContent('Playback is taking too long to start.')
    expect(attempts).toEqual(['a'])
    expect(activeSessions).toEqual(new Set(['playback-sess-a']))

    destructionResponse.resolve()
    await waitFor(() => expect(activeSessions.size).toBe(0))
    await user.click(screen.getByRole('button', { name: 'Retry playback' }))
    await waitFor(() =>
      expect(hls.loadSource).toHaveBeenLastCalledWith(
        '/api/stream/b/multivariant.m3u8?t=playback-token',
      ),
    )
    expect(attempts).toEqual(['a', 'b'])
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    unmount()
    await waitFor(() => expect(activeSessions.size).toBe(0))
  })

  it.each(['rejected', 'unacknowledged'] as const)(
    'shouldRetryDestructionBeforeCreatingAnotherSessionWhenCleanupIs%s',
    async (outcome) => {
      const attempts: string[] = []
      const activeSessions = serveSingleWorkerSlot({
        onCreateAttempt: (mediaFileId) => attempts.push(mediaFileId),
      })
      let destructions = 0
      server.use(
        graphql.mutation('DestroyPlaybackSession', ({ variables }) => {
          destructions += 1
          if (destructions > 1) {
            activeSessions.delete(destroyedPlaybackSession(variables).playbackSessionId)
            return HttpResponse.json({
              data: { destroyPlaybackSession: destroyedPlaybackSession(variables) },
            })
          }
          return outcome === 'unacknowledged'
            ? HttpResponse.json({
                data: { destroyPlaybackSession: { playbackSessionId: null, userErrors: [] } },
              })
            : HttpResponse.json({ errors: [{ message: 'Cleanup temporarily unavailable' }] })
        }),
      )
      const { user, unmount } = renderWithProviders(<Harness />)
      await attachedVideo('/api/stream/a/multivariant.m3u8?t=playback-token')

      await user.click(screen.getByRole('button', { name: 'Next' }))
      await screen.findByRole('alert')
      expect(attempts).toEqual(['a'])
      expect(activeSessions).toEqual(new Set(['playback-sess-a']))

      await user.click(screen.getByRole('button', { name: 'Retry playback' }))
      await waitFor(() =>
        expect(hls.loadSource).toHaveBeenLastCalledWith(
          '/api/stream/b/multivariant.m3u8?t=playback-token',
        ),
      )
      expect(destructions).toBe(2)
      expect(activeSessions).toEqual(new Set(['playback-sess-b']))
      unmount()
      await waitFor(() => expect(activeSessions.size).toBe(0))
    },
  )

  it('shouldRetryTimedOutDestructionWithoutReleasingOwnershipBeforeAcknowledgement', async () => {
    const firstStarted = deferred()
    const firstResponse = deferred()
    const recoveryStarted = deferred()
    const recoveryResponse = deferred()
    const attempts: string[] = []
    const activeSessions = serveSingleWorkerSlot({
      onCreateAttempt: (mediaFileId) => attempts.push(mediaFileId),
    })
    let destructionCount = 0
    let firstAborted = false
    server.use(
      graphql.mutation('DestroyPlaybackSession', async ({ variables, request }) => {
        destructionCount += 1
        if (destructionCount === 1) {
          request.signal.addEventListener('abort', () => {
            firstAborted = true
          })
          firstStarted.resolve()
          await firstResponse.promise
        }
        if (destructionCount > 1) {
          recoveryStarted.resolve()
          await recoveryResponse.promise
        }
        activeSessions.delete(destroyedPlaybackSession(variables).playbackSessionId)
        return HttpResponse.json({
          data: { destroyPlaybackSession: destroyedPlaybackSession(variables) },
        })
      }),
    )
    const { user, unmount } = renderWithProviders(<Harness />)
    await attachedVideo('/api/stream/a/multivariant.m3u8?t=playback-token')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    await firstStarted.promise

    await act(async () => vi.advanceTimersByTimeAsync(30_000))
    vi.useRealTimers()
    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(firstAborted).toBe(true)
    expect(attempts).toEqual(['a'])
    await user.click(screen.getByRole('button', { name: 'Retry playback' }))
    await recoveryStarted.promise
    expect(activeSessions).toEqual(new Set(['playback-sess-a']))
    recoveryResponse.resolve()

    await waitFor(() =>
      expect(hls.loadSource).toHaveBeenLastCalledWith(
        '/api/stream/b/multivariant.m3u8?t=playback-token',
      ),
    )
    expect(activeSessions).toEqual(new Set(['playback-sess-b']))
    firstResponse.resolve()
    unmount()
    await waitFor(() => expect(activeSessions.size).toBe(0))
  })

  it('shouldReleaseASessionCreatedAfterTimeoutBeforeAllowingRetryToCreateAnother', async () => {
    const creationStarted = deferred()
    const creationResponse = deferred()
    const attempts: string[] = []
    const activeSessions = serveSingleWorkerSlot({
      onCreateAttempt: (mediaFileId) => attempts.push(mediaFileId),
      beforeCreated: async () => {
        if (attempts.length === 1) {
          creationStarted.resolve()
          await creationResponse.promise
        }
      },
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { user, unmount } = renderWithProviders(
      <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
    )
    await act(async () => vi.advanceTimersByTimeAsync(0))
    await creationStarted.promise

    await act(async () => vi.advanceTimersByTimeAsync(30_000))
    vi.useRealTimers()
    expect(screen.getByRole('alert')).toHaveTextContent('Playback is taking too long to start.')
    expect(hls.attachMedia).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Retry playback' }))
    expect(attempts).toEqual(['abcd'])
    creationResponse.resolve()

    await attachedVideo()
    expect(hls.attachMedia).toHaveBeenCalledOnce()
    expect(attempts).toEqual(['abcd', 'abcd'])
    expect(activeSessions).toEqual(new Set(['playback-sess-abcd']))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    unmount()
    await waitFor(() => expect(activeSessions.size).toBe(0))
  })

  it('shouldWaitForThePreviousMountToReleaseItsSessionBeforeReturningToPlayback', async () => {
    const destructionStarted = deferred()
    const destructionResponse = deferred()
    const activeSessions = serveSingleWorkerSlot({
      beforeDestroyed: async () => {
        destructionStarted.resolve()
        await destructionResponse.promise
      },
    })
    const { user, unmount } = renderWithProviders(<RemountHarness />)
    await attachedVideo()

    await user.click(screen.getByRole('button', { name: 'Leave playback' }))
    await destructionStarted.promise
    await user.click(screen.getByRole('button', { name: 'Return to playback' }))
    destructionResponse.resolve()

    await waitFor(() => expect(hls.attachMedia).toHaveBeenCalledTimes(2))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(activeSessions).toEqual(new Set(['playback-sess-abcd']))
    unmount()
    await waitFor(() => expect(activeSessions.size).toBe(0))
  })

  it('shouldStartPlaybackWithOneWorkerSlotWhenStrictModeRestartsTheEffect', async () => {
    configure({ reactStrictMode: true })
    const started = deferred()
    const response = deferred()
    const activeSessions = serveSingleWorkerSlot({
      beforeCreated: async () => {
        started.resolve()
        await response.promise
      },
    })

    const { unmount } = renderWithProviders(
      <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
    )
    await started.promise
    await act(async () => response.resolve())

    await attachedVideo()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(activeSessions).toEqual(new Set(['playback-sess-abcd']))

    unmount()
    await waitFor(() => expect(activeSessions.size).toBe(0))
  })

  it('shouldWaitForCancelledCreationAndDestructionBeforeStartingTheNextMediaFile', async () => {
    const creationStarted = deferred()
    const creationResponse = deferred()
    const destructionStarted = deferred()
    const destructionResponse = deferred()
    const activeSessions = serveSingleWorkerSlot({
      beforeCreated: async (mediaFileId) => {
        if (mediaFileId === 'a') {
          creationStarted.resolve()
          await creationResponse.promise
        }
      },
      beforeDestroyed: async () => {
        destructionStarted.resolve()
        await destructionResponse.promise
      },
    })
    const { user, unmount } = renderWithProviders(<Harness />)
    await creationStarted.promise

    await user.click(screen.getByRole('button', { name: 'Next' }))
    creationResponse.resolve()
    await destructionStarted.promise
    expect(hls.loadSource).not.toHaveBeenCalled()
    destructionResponse.resolve()

    await waitFor(() =>
      expect(hls.loadSource).toHaveBeenCalledExactlyOnceWith(
        '/api/stream/b/multivariant.m3u8?t=playback-token',
      ),
    )
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(activeSessions).toEqual(new Set(['playback-sess-b']))

    unmount()
    await waitFor(() => expect(activeSessions.size).toBe(0))
  })

  it('shouldNeverCreateASessionForAMediaFileWhenTheViewerLeftWhileTheBrowserWasStillAnswering', async () => {
    const probing = deferred()
    const answers = deferred()
    const decodingInfo = () => {
      probing.resolve()
      return answers.promise.then(() => ({ supported: true, smooth: true, powerEfficient: true }))
    }
    const creationAttempts: string[] = []
    const activeSessions = serveSingleWorkerSlot({
      onCreateAttempt: (mediaFileId) => creationAttempts.push(mediaFileId),
    })

    const { user, unmount } = renderWithProviders(
      <Harness playbackPlatform={() => playbackPlatformFixture({ decodingInfo })} />,
    )
    await probing.promise
    await user.click(screen.getByRole('button', { name: 'Next' }))
    answers.resolve()

    await waitFor(() =>
      expect(hls.loadSource).toHaveBeenCalledExactlyOnceWith(
        '/api/stream/b/multivariant.m3u8?t=playback-token',
      ),
    )
    expect(creationAttempts).toEqual(['b'])

    unmount()
    await waitFor(() => expect(activeSessions.size).toBe(0))
  })

  it('shouldStartTheNextMediaFileWithoutWaitingWhenTheLeftMediaFilesProbesGoUnanswered', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const probing = deferred()
    const leftPlatform = playbackPlatformFixture({
      decodingInfo: () => {
        probing.resolve()
        return new Promise(() => {})
      },
    })
    const platforms = [leftPlatform]
    const creationAttempts: string[] = []
    serveSingleWorkerSlot({
      onCreateAttempt: (mediaFileId) => creationAttempts.push(mediaFileId),
    })

    renderWithProviders(
      <Harness playbackPlatform={() => platforms.shift() ?? withoutDecodingInfo()} />,
    )
    await probing.promise
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    // Short of the probe deadline: the left media file's probes are still unanswered.
    await act(async () => vi.advanceTimersByTimeAsync(2_999))
    vi.useRealTimers()

    await waitFor(() =>
      expect(hls.loadSource).toHaveBeenCalledExactlyOnceWith(
        '/api/stream/b/multivariant.m3u8?t=playback-token',
      ),
    )
    expect(creationAttempts).toEqual(['b'])
  })

  it('shouldReleaseThePlayingSessionAfterItsFinalReportBeforeStartingTheNextMediaFile', async () => {
    const reportStarted = deferred()
    const reportResponse = deferred()
    const destructionStarted = deferred()
    const destructionResponse = deferred()
    const saved: TimelineReport[] = []
    const activeSessions = serveSingleWorkerSlot({
      beforeDestroyed: async () => {
        destructionStarted.resolve()
        await destructionResponse.promise
      },
    })
    server.use(
      graphql.mutation('ReportStreamSessionTimeline', async ({ variables }) => {
        reportStarted.resolve()
        await reportResponse.promise
        saved.push(variables as unknown as TimelineReport)
        return HttpResponse.json({ data: { reportStreamSessionTimeline: true } })
      }),
    )
    const { user, unmount } = renderWithProviders(<Harness />)
    const video = await attachedVideo('/api/stream/a/multivariant.m3u8?t=playback-token')
    playheadAt(video, 5)

    await user.click(screen.getByRole('button', { name: 'Next' }))
    await reportStarted.promise
    expect(activeSessions).toEqual(new Set(['playback-sess-a']))
    reportResponse.resolve()
    await destructionStarted.promise
    expect(saved).toEqual([{ sessionId: 'sess-a', positionSeconds: 5, state: 'STOPPED' }])
    destructionResponse.resolve()

    await waitFor(() =>
      expect(hls.loadSource).toHaveBeenLastCalledWith(
        '/api/stream/b/multivariant.m3u8?t=playback-token',
      ),
    )
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(activeSessions).toEqual(new Set(['playback-sess-b']))

    unmount()
    await waitFor(() => expect(activeSessions.size).toBe(0))
  })

  it('shouldKeepTheFinalPositionWhenAnEarlierReportIsDelayed', async () => {
    const gate = deferred()
    const started = deferred()
    const persisted: TimelineReport[] = []
    serveSession()
    server.use(
      graphql.mutation('ReportStreamSessionTimeline', async ({ variables }) => {
        const report = variables as unknown as TimelineReport
        if (report.state === 'PLAYING') {
          started.resolve()
          await gate.promise
        }
        persisted.push(report)
        return HttpResponse.json({ data: { reportStreamSessionTimeline: true } })
      }),
    )
    const { unmount } = renderWithProviders(
      <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
    )
    const video = await attachedVideo()
    playheadAt(video, 12)
    await started.promise
    playheadAt(video, 15)
    await act(async () => unmount())
    gate.resolve()

    await waitFor(() => expect(persisted).toHaveLength(2))
    expect(persisted.at(-1)).toMatchObject({ state: 'STOPPED', positionSeconds: 15 })
  })

  it('shouldSaveTheFinalPositionAndReleaseTheSessionAfterAReportFails', async () => {
    const started = deferred()
    const saved: unknown[] = []
    let destroyed = false
    serveSession()
    server.use(
      graphql.mutation('ReportStreamSessionTimeline', ({ variables }) => {
        if (variables.state === 'PLAYING') {
          started.resolve()
          return HttpResponse.json({ errors: [{ message: 'Temporarily unavailable' }] })
        }
        saved.push(variables)
        return HttpResponse.json({ data: { reportStreamSessionTimeline: true } })
      }),
      graphql.mutation('DestroyPlaybackSession', ({ variables }) => {
        destroyed = true
        return HttpResponse.json({
          data: { destroyPlaybackSession: destroyedPlaybackSession(variables) },
        })
      }),
    )
    const { unmount } = renderWithProviders(
      <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
    )
    const video = await attachedVideo()
    playheadAt(video, 12)
    await started.promise
    playheadAt(video, 15)
    unmount()
    await waitFor(() => expect(destroyed).toBe(true))
    expect(saved).toEqual([{ sessionId: 'sess-1', state: 'STOPPED', positionSeconds: 15 }])
  })

  it('shouldCreateSessionAndFeedTokenedUrlToHls', async () => {
    let variables: unknown
    server.use(
      graphql.mutation('CreatePlaybackSession', ({ variables: v }) => {
        variables = v
        return HttpResponse.json({
          data: {
            createPlaybackSession: {
              playbackSession: readyPlaybackSession({ streamSession: SESSION }),
              userErrors: [],
            },
          },
        })
      }),
    )

    renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)

    await waitFor(() => expect(hls.loadSource).toHaveBeenCalledWith(STREAM_URL))
    expect(hls.attachMedia).toHaveBeenCalledOnce()
    expect(variables).toEqual({
      input: {
        playbackSessionId: expect.any(String) as string,
        mediaFileId: 'abcd',
        capabilities: { ...MINIMAL_DECLARATION, subtitleLayerFormats: [] },
        options: { quality: 'AUTO' },
      },
    })
  })

  it('shouldDestroyASessionThatFinishesCreatingAfterThePlayerLeaves', async () => {
    const gate = deferred()
    const started = deferred()
    const destroyed: unknown[] = []
    server.use(
      graphql.mutation('CreatePlaybackSession', async () => {
        started.resolve()
        await gate.promise
        return HttpResponse.json({
          data: {
            createPlaybackSession: {
              playbackSession: readyPlaybackSession({ streamSession: SESSION }),
              userErrors: [],
            },
          },
        })
      }),
      graphql.mutation('DestroyPlaybackSession', ({ variables }) => {
        destroyed.push(destroyedPlaybackSession(variables).playbackSessionId)
        return HttpResponse.json({
          data: { destroyPlaybackSession: destroyedPlaybackSession(variables) },
        })
      }),
    )
    const { unmount } = renderWithProviders(
      <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
    )
    await started.promise
    unmount()
    gate.resolve()

    await waitFor(() => expect(destroyed).toEqual(['playback-sess-1']))
    expect(hls.attachMedia).not.toHaveBeenCalled()
  })

  it('shouldReleaseTheSessionAfterReportingItsFinalPosition', async () => {
    const gate = deferred()
    const started = deferred()
    const completed: string[] = []
    serveSession()
    server.use(
      graphql.mutation('ReportStreamSessionTimeline', async () => {
        started.resolve()
        await gate.promise
        completed.push('STOPPED')
        return HttpResponse.json({ data: { reportStreamSessionTimeline: true } })
      }),
      graphql.mutation('DestroyPlaybackSession', ({ variables }) => {
        completed.push('DESTROYED')
        return HttpResponse.json({
          data: { destroyPlaybackSession: destroyedPlaybackSession(variables) },
        })
      }),
    )
    const { unmount } = renderWithProviders(
      <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
    )
    const video = await attachedVideo()
    playheadAt(video, 5)
    unmount()
    await started.promise
    gate.resolve()

    await waitFor(() => expect(completed).toEqual(['STOPPED', 'DESTROYED']))
  })

  it('shouldShowErrorWhenSessionCreationFails', async () => {
    failSessionCreation()

    renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)

    expect(await screen.findByRole('alert')).toBeInTheDocument()
  })

  it('shouldShowTheServersRefusalWhenTheSessionIsRefused', async () => {
    refuseSession()

    renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)

    expect(await screen.findByRole('alert')).toHaveTextContent(CAPACITY_REFUSAL)
    expect(hls.loadSource).not.toHaveBeenCalled()
  })

  it.each([
    'CapabilityValuesRequiredError',
    'HlsAacCapabilityRequiredError',
    'CapabilityListTooLongError',
    'CapabilityMaximumInvalidError',
    'CapabilityProfileMismatchError',
  ])('shouldShowThePlaybackFailureWhenTheServerRefusesTheDeclarationWith%s', async (typename) => {
    server.use(
      graphql.mutation('CreatePlaybackSession', () =>
        HttpResponse.json({
          data: {
            createPlaybackSession: {
              playbackSession: null,
              userErrors: [{ __typename: typename, message: DECLARATION_REFUSAL }],
            },
          },
        }),
      ),
    )

    renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Playback couldn't start. Try again.",
    )
    expect(screen.getByRole('alert')).not.toHaveTextContent(DECLARATION_REFUSAL)
  })

  it('shouldReportAFatalStreamErrorAndTearDownHls', async () => {
    server.use(
      graphql.mutation('CreatePlaybackSession', () =>
        HttpResponse.json({
          data: {
            createPlaybackSession: {
              playbackSession: readyPlaybackSession({ streamSession: SESSION }),
              userErrors: [],
            },
          },
        }),
      ),
    )
    renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
    await waitFor(() => expect(hls.loadSource).toHaveBeenCalledWith(STREAM_URL))

    raiseHlsFatalError()

    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(hls.destroy).toHaveBeenCalled()
  })

  it('shouldShowThePlaybackErrorWhenTheNativeElementCannotPlayTheStream', async () => {
    hls.supported = false
    serveSession()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
    const video = await nativeVideo()

    fireEvent(video, new Event('error'))
    await act(async () => vi.advanceTimersByTimeAsync(30_000))

    vi.useRealTimers()
    expect(screen.getByRole('alert')).toHaveTextContent("Playback couldn't start.")
    expect(screen.getByRole('button', { name: 'Retry playback' })).toBeInTheDocument()
  })

  it('shouldIgnoreTheFailedAttemptsNativeErrorsWhileRetrying', async () => {
    hls.supported = false
    const retryResponse = deferred()
    let creations = 0
    server.use(
      graphql.mutation('CreatePlaybackSession', async () => {
        creations += 1
        if (creations > 1) {
          await retryResponse.promise
        }
        return HttpResponse.json({
          data: {
            createPlaybackSession: {
              playbackSession: readyPlaybackSession({ streamSession: SESSION }),
              userErrors: [],
            },
          },
        })
      }),
    )
    const { user } = renderWithProviders(
      <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
    )
    const video = await nativeVideo()
    fireEvent(video, new Event('error'))
    await user.click(await screen.findByRole('button', { name: 'Retry playback' }))
    await waitFor(() => expect(creations).toBe(2))

    fireEvent(video, new Event('error'))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    retryResponse.resolve()

    await nativeVideo()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shouldReportTheLastPositionWhenLeavingAfterANativePlaybackError', async () => {
    hls.supported = false
    const reports = serveSession()
    const { unmount } = renderWithProviders(
      <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
    )
    const video = await nativeVideo()
    playheadAt(video, 25)
    fireEvent(video, new Event('error'))
    await screen.findByRole('alert')

    unmount()

    await waitFor(() => expect(reports.at(-1)?.state).toBe('STOPPED'))
    expect(reports).toEqual([
      { sessionId: 'sess-1', positionSeconds: 25, state: 'PLAYING' },
      { sessionId: 'sess-1', positionSeconds: 25, state: 'STOPPED' },
    ])
  })

  it.each(STREAM_PATHS)(
    'shouldTimeOutStartupWhenTheStreamNeverLoadsMetadataOnThe%s',
    async (_path, { supported, streamingVideo, failStream, expectStreamReleased }) => {
      hls.supported = supported
      const activeSessions = serveSingleWorkerSlot()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await streamingVideo()

      await act(async () => vi.advanceTimersByTimeAsync(30_000))
      vi.useRealTimers()

      expect(screen.getByRole('alert')).toHaveTextContent('Playback is taking too long to start.')
      expectStreamReleased(video)
      await waitFor(() => expect(activeSessions.size).toBe(0))
      failStream(video)
      expect(screen.getByRole('alert')).toHaveTextContent('Playback is taking too long to start.')
    },
  )

  it.each(STREAM_PATHS)(
    'shouldKeepTheStreamPastTheStartupDeadlineOnceItStartsOnThe%s',
    async (_path, { supported, streamingVideo, startStream }) => {
      hls.supported = supported
      serveSession()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await streamingVideo()

      startStream(video)
      await act(async () => vi.advanceTimersByTimeAsync(30_000))

      vi.useRealTimers()
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    },
  )

  describe('while the first segment loads', () => {
    const SEGMENT_BYTES = 15_000_000

    // hls.js loads the first segment of the higher of two variants. At the next check, 100 ms from
    // now, bytes have arrived for 3 s, and at their rate the rest needs `restMs`.
    async function stepsDownWhenTheFirstSegmentNeeds(restMs: number): Promise<boolean> {
      const firstByteAt = performance.now() - 2_900
      const stats = {
        loaded: (SEGMENT_BYTES * 3_000) / (3_000 + restMs),
        loading: { start: firstByteAt, first: firstByteAt, end: 0 },
      }
      hls.nextLoadLevel = -1
      hls.emit('hlsFragLoading', {
        frag: {
          type: 'main',
          sn: 0,
          duration: 6,
          byteLength: SEGMENT_BYTES,
          loader: {},
          stats,
        },
      })
      await act(async () => vi.advanceTimersByTimeAsync(100))
      return hls.nextLoadLevel === 0
    }

    // The player's clock stands at 10 s: 20 s are left of the startup limit.
    async function playForTenSeconds() {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'],
      })
      const variant = { codecSet: 'avc1,mp4a', videoRange: 'SDR', loadError: 0 }
      hls.levels = [
        { ...variant, height: 360, bitrate: 1_113_600 },
        { ...variant, height: 1080, bitrate: 20_000_000 },
      ]
      hls.loadLevelObj = hls.levels[1]
      serveSession()
      const openedAt = performance.now()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      await attachedVideo()
      const untilTenSeconds = openedAt + 10_000 - performance.now()
      await act(async () => vi.advanceTimersByTimeAsync(untilTenSeconds))
    }

    it.each([
      { limit: 'TheStartupLimit', reach: async () => {}, leftMs: 20_000 },
      {
        limit: 'TheRetryPeriodWhileTheServerMayRestart',
        reach: async () => {
          failASegmentRequest(503)
          await act(async () => vi.advanceTimersByTimeAsync(15_000))
        },
        leftMs: 45_000,
      },
      {
        limit: 'AFreshStartupLimitAfterTheRestart',
        reach: async () => {
          failASegmentRequest(503)
          await act(async () => vi.advanceTimersByTimeAsync(15_000))
          deliverASegment()
          await act(async () => vi.advanceTimersByTimeAsync(5_000))
        },
        leftMs: 25_000,
      },
    ])(
      'shouldStepDownWhenTheFirstSegmentNeedsLongerThanIsLeftOf$limit',
      async ({ reach, leftMs }) => {
        await playForTenSeconds()
        await reach()

        expect(await stepsDownWhenTheFirstSegmentNeeds(leftMs - 1_000)).toBe(false)
        expect(await stepsDownWhenTheFirstSegmentNeeds(leftMs + 1_000)).toBe(true)
      },
    )

    // The player asks for the playback's status before it starts again. A segment that arrives while
    // it waits for the answer keeps this start.
    it('shouldStepDownFromAnySlowFirstSegmentWhileTheStatusIsReadAfterTheRetryPeriod', async () => {
      await playForTenSeconds()
      server.use(graphql.query('PlaybackSession', () => new Promise<never>(() => undefined)))
      failASegmentRequest(503)
      await act(async () => vi.advanceTimersByTimeAsync(60_000))

      expect(await stepsDownWhenTheFirstSegmentNeeds(1_000)).toBe(true)
    })

    it('shouldKeepTheVariantHoweverLongItsSegmentNeedsOncePlaybackHasStarted', async () => {
      await playForTenSeconds()

      // Only the event, since the element's readyState would stop the rule without the deadline.
      fireEvent(renderedVideo(), new Event('loadedmetadata'))

      expect(await stepsDownWhenTheFirstSegmentNeeds(600_000)).toBe(false)
    })
  })

  it('shouldTimeOutStartupWhenTheNativeStreamLoadsMetadataButNoFrame', async () => {
    hls.supported = false
    const activeSessions = serveSingleWorkerSlot()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
    const video = await nativeVideo()

    loadMetadata(video)
    await act(async () => vi.advanceTimersByTimeAsync(30_000))

    vi.useRealTimers()
    expect(screen.getByRole('alert')).toHaveTextContent('Playback is taking too long to start.')
    expect(video).not.toHaveAttribute('src')
    await waitFor(() => expect(activeSessions.size).toBe(0))
  })

  it('shouldKeepTheResumePositionWhenTheNativeStreamTimesOutAfterSeeking', async () => {
    hls.supported = false
    const activeSessions = serveSingleWorkerSlot()
    const reports = recordTimelineReports()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    renderWithProviders(
      <Player
        playbackPlatform={withoutDecodingInfo}
        mediaFileId="abcd"
        startPositionSeconds={120}
      />,
    )
    const video = await nativeVideo()
    loadMetadata(video)

    await act(async () => vi.advanceTimersByTimeAsync(30_000))

    vi.useRealTimers()
    await waitFor(() => expect(activeSessions.size).toBe(0))
    expect(reports).toEqual([])
  })

  it.each(NATIVE_WAITING_POINTS)(
    'shouldHoldTheStartupDeadlineWhileTheNativeElementWaitsForTheViewer%s',
    async (_point, reachWaitingPoint) => {
      hls.supported = false
      const activeSessions = serveSingleWorkerSlot()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await nativeVideo()

      reachWaitingPoint(video)
      fireEvent(video, new Event('suspend'))
      await act(async () => vi.advanceTimersByTimeAsync(60_000))

      vi.useRealTimers()
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(video).toHaveAttribute('src', STREAM_URL)
      expect(activeSessions).toEqual(new Set(['playback-sess-abcd']))
    },
  )

  it.each(NATIVE_WAITING_POINTS)(
    'shouldRestartTheStartupDeadlineWhenTheViewerPlaysTheNativeElementWaiting%s',
    async (_point, reachWaitingPoint) => {
      hls.supported = false
      const activeSessions = serveSingleWorkerSlot()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await nativeVideo()
      reachWaitingPoint(video)
      fireEvent(video, new Event('suspend'))
      await act(async () => vi.advanceTimersByTimeAsync(60_000))

      pressPlay(video)
      await act(async () => vi.advanceTimersByTimeAsync(29_999))
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      await act(async () => vi.advanceTimersByTimeAsync(1))

      vi.useRealTimers()
      expect(screen.getByRole('alert')).toHaveTextContent('Playback is taking too long to start.')
      expect(video).not.toHaveAttribute('src')
      await waitFor(() => expect(activeSessions.size).toBe(0))
    },
  )

  it.each(NATIVE_WAITING_POINTS)(
    'shouldTimeOutStartupWhenTheNativeElementSuspendsAfterTheViewerPlaysWaiting%s',
    async (_point, reachWaitingPoint) => {
      hls.supported = false
      const activeSessions = serveSingleWorkerSlot()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await nativeVideo()
      reachWaitingPoint(video)
      fireEvent(video, new Event('suspend'))
      pressPlay(video)

      fireEvent(video, new Event('suspend'))
      await act(async () => vi.advanceTimersByTimeAsync(30_000))

      vi.useRealTimers()
      expect(screen.getByRole('alert')).toHaveTextContent('Playback is taking too long to start.')
      expect(video).not.toHaveAttribute('src')
      await waitFor(() => expect(activeSessions.size).toBe(0))
    },
  )

  it('shouldHoldTheStartupDeadlineWhenTheViewerPausesTheNativeElementBeforeItsFirstFrame', async () => {
    hls.supported = false
    const activeSessions = serveSingleWorkerSlot()
    recordTimelineReports()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
    const video = await nativeVideo()
    loadMetadata(video)
    pressPlay(video)
    pressPause(video)

    fireEvent(video, new Event('suspend'))
    await act(async () => vi.advanceTimersByTimeAsync(60_000))

    vi.useRealTimers()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(video).toHaveAttribute('src', STREAM_URL)
    expect(activeSessions).toEqual(new Set(['playback-sess-abcd']))
  })

  it('shouldNotRestartTheStartupDeadlineWhenTheViewerPlaysALoadedNativeStream', async () => {
    hls.supported = false
    serveSession()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
    const video = await nativeVideo()
    refuseToStartPlayback(video)

    loadMetadata(video)
    loadFirstFrame(video)
    fireEvent(video, new Event('suspend'))
    pressPlay(video)
    await act(async () => vi.advanceTimersByTimeAsync(60_000))

    vi.useRealTimers()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shouldNotTimeOutTheNextMediaFileWhenThePreviousOneNeverStarted', async () => {
    serveSingleWorkerSlot()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    renderWithProviders(<Harness />)
    await attachedVideo('/api/stream/a/multivariant.m3u8?t=playback-token')
    await act(async () => vi.advanceTimersByTimeAsync(10_000))
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    await attachedVideo('/api/stream/b/multivariant.m3u8?t=playback-token')

    await act(async () => vi.advanceTimersByTimeAsync(20_000))

    vi.useRealTimers()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it.each([
    ['Refusal', { serve: refuseSession, message: CAPACITY_REFUSAL }],
    ['FailedCreation', { serve: failSessionCreation, message: "Playback couldn't start." }],
  ] as const)(
    'shouldKeepTheFailureMessagePastTheStartupDeadlineAfterA%s',
    async (_outcome, { serve, message }) => {
      serve()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true })
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      expect(await screen.findByRole('alert')).toHaveTextContent(message)

      await act(async () => vi.advanceTimersByTimeAsync(30_000))

      vi.useRealTimers()
      expect(screen.getByRole('alert')).toHaveTextContent(message)
    },
  )

  it('shouldRecoverWhenTheNextMediaFileStartsAfterAFailedOne', async () => {
    server.use(
      graphql.mutation('CreatePlaybackSession', ({ variables }) =>
        (variables as { input: { mediaFileId: string } }).input.mediaFileId === 'a'
          ? HttpResponse.json({ errors: [{ message: 'boom' }] }, { status: 200 })
          : HttpResponse.json({
              data: {
                createPlaybackSession: {
                  playbackSession: readyPlaybackSession({ streamSession: SESSION }),
                  userErrors: [],
                },
              },
            }),
      ),
    )
    const { user } = renderWithProviders(<Harness />)
    await screen.findByRole('alert')

    await user.click(screen.getByRole('button', { name: 'Next' }))

    await waitFor(() => expect(hls.loadSource).toHaveBeenCalledWith(STREAM_URL))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shouldSeekToTheStartPositionOnceMetadataLoads', async () => {
    serveSession()
    renderWithProviders(
      <Player
        playbackPlatform={withoutDecodingInfo}
        mediaFileId="abcd"
        startPositionSeconds={120}
      />,
    )
    const video = await attachedVideo()

    loadMetadata(video)

    expect(video.currentTime).toBe(120)
  })

  it('shouldStartFromTheBeginningWhenNoStartPositionIsGiven', async () => {
    serveSession()
    renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
    const video = await attachedVideo()

    loadMetadata(video)

    expect(video.currentTime).toBe(0)
  })

  it('shouldAskTheServerToStartThePlaybackSessionAtTheStartPosition', async () => {
    const created = recordCreatedSessions()
    renderWithProviders(
      <Player
        playbackPlatform={withoutDecodingInfo}
        mediaFileId="abcd"
        startPositionSeconds={143.5}
      />,
    )

    await attachedVideo()

    expect(created.map((input) => input.startPositionSeconds)).toEqual([143.5])
  })

  it('shouldStartFromTheBeginningWhenTheServerRefusesTheStartPositionAsPastTheEnd', async () => {
    const created: CreatePlaybackSessionInput[] = []
    server.use(
      graphql.mutation('CreatePlaybackSession', ({ variables }) => {
        const { input } = variables as { input: CreatePlaybackSessionInput }
        created.push(input)
        const refused = input.startPositionSeconds != null
        return HttpResponse.json({
          data: {
            createPlaybackSession: {
              playbackSession: refused ? null : readyPlaybackSession({ streamSession: SESSION }),
              userErrors: refused
                ? [
                    {
                      __typename: 'StartPositionOutOfRangeError',
                      message:
                        'The start position lies before 0, or at or past the end of the media.',
                      inputPath: ['input', 'startPositionSeconds'],
                    },
                  ]
                : [],
            },
          },
        })
      }),
    )
    recordTimelineReports()
    // Watch progress belongs to the title, so a longer cut's progress can pass this file's end.
    renderWithProviders(
      <Player
        playbackPlatform={withoutDecodingInfo}
        mediaFileId="abcd"
        startPositionSeconds={9000}
      />,
    )

    const video = await attachedVideo()
    loadMetadata(video)

    expect(created.map((input) => input.startPositionSeconds)).toEqual([9000, undefined])
    expect(video.currentTime).toBe(0)
    expect(video.paused).toBe(false)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shouldNameNoStartPositionToTheServerWhenPlaybackStartsAtTheBeginning', async () => {
    const created = recordCreatedSessions()
    renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)

    await attachedVideo()

    expect(created).toHaveLength(1)
    expect(created[0]).not.toHaveProperty('startPositionSeconds')
  })

  it.each(STREAM_PATHS)(
    'shouldStartPlaybackOnceTheStreamLoadsOnThe%s',
    async (_path, { supported, streamingVideo }) => {
      hls.supported = supported
      serveSession()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await streamingVideo()

      loadMetadata(video)

      expect(video.paused).toBe(false)
      expect(screen.getByRole('button', { name: 'Pause' })).toBeInTheDocument()
    },
  )

  it('shouldStartPlaybackOnlyOnceTheStartPositionIsApplied', async () => {
    serveSession()
    renderWithProviders(
      <Player
        playbackPlatform={withoutDecodingInfo}
        mediaFileId="abcd"
        startPositionSeconds={120}
      />,
    )
    const video = await attachedVideo()
    const startedAt: number[] = []
    video.addEventListener('play', () => startedAt.push(video.currentTime))

    loadMetadata(video)

    expect(startedAt).toEqual([120])
  })

  it('shouldWaitOnPlayWithoutAnAlertWhenTheBrowserRefusesToStartPlayback', async () => {
    serveSession()
    renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
    const video = await attachedVideo()
    const play = refuseToStartPlayback(video)

    loadMetadata(video)
    await act(async () => {})

    expect(play.calls).toBe(1)
    expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(video.muted).toBe(false)
  })

  it.each(STREAM_PATHS)(
    'shouldStayPausedWhenTheViewerPausedBeforeTheStreamLoadedOnThe%s',
    async (_path, { supported, streamingVideo }) => {
      hls.supported = supported
      serveSession()
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      const video = await streamingVideo()
      await user.click(screen.getByRole('button', { name: 'Play' }))
      await user.click(screen.getByRole('button', { name: 'Pause' }))

      loadMetadata(video)

      expect(video.paused).toBe(true)
      expect(screen.getByRole('button', { name: 'Play' })).toBeInTheDocument()
    },
  )

  it('shouldStartPlaybackOnceARetriedStreamLoads', async () => {
    serveSession()
    const { user } = renderWithProviders(
      <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
    )
    await attachedVideo()
    raiseHlsFatalError()
    await user.click(await screen.findByRole('button', { name: 'Retry playback' }))
    await waitFor(() => expect(hls.loadSource).toHaveBeenCalledTimes(2))
    const video = await attachedVideo()

    loadMetadata(video)

    expect(screen.getByRole('button', { name: 'Pause' })).toBeInTheDocument()
  })

  it.each(STREAM_PATHS)(
    'shouldNotPlayTheStreamWhenItsMetadataLoadsAfterThePlayerLeavesOnThe%s',
    async (_path, { supported, streamingVideo }) => {
      hls.supported = supported
      serveSession()
      const { unmount } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      const video = await streamingVideo()
      const play = replacePlay(video, () => Promise.resolve())
      unmount()

      loadMetadata(video)

      expect(play.calls).toBe(0)
    },
  )

  it.each(STREAM_PATHS)(
    'shouldNotPlayTheStreamWhenItsMetadataLoadsAfterItFailedOnThe%s',
    async (_path, { supported, streamingVideo, failStream }) => {
      hls.supported = supported
      serveSession()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await streamingVideo()
      const play = replacePlay(video, () => Promise.resolve())
      failStream(video)
      await screen.findByRole('alert')

      loadMetadata(video)

      expect(play.calls).toBe(0)
    },
  )

  it.each(STREAM_PATHS)(
    'shouldNotPlayTheStreamWhenItsMetadataLoadsAfterStartupTimedOutOnThe%s',
    async (_path, { supported, streamingVideo }) => {
      hls.supported = supported
      serveSession()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await streamingVideo()
      const play = replacePlay(video, () => Promise.resolve())
      await act(async () => vi.advanceTimersByTimeAsync(30_000))
      vi.useRealTimers()
      expect(screen.getByRole('alert')).toHaveTextContent('Playback is taking too long to start.')

      loadMetadata(video)

      expect(play.calls).toBe(0)
    },
  )

  it('shouldReportPlayingTimelineEveryTenSecondsOfPlayback', async () => {
    const reports = serveSession()
    renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
    const video = await attachedVideo()

    playheadAt(video, 3)
    playheadAt(video, 12)
    await waitFor(() =>
      expect(reports).toEqual([{ sessionId: 'sess-1', positionSeconds: 12, state: 'PLAYING' }]),
    )

    playheadAt(video, 15)
    playheadAt(video, 25)
    await waitFor(() => expect(reports).toHaveLength(2))
    expect(reports[1]).toEqual({ sessionId: 'sess-1', positionSeconds: 25, state: 'PLAYING' })
  })

  it('shouldReportPausedStateOnPause', async () => {
    const reports = serveSession()
    renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
    const video = await attachedVideo()

    video.currentTime = 7
    fireEvent(video, new Event('pause'))

    await waitFor(() =>
      expect(reports).toEqual([{ sessionId: 'sess-1', positionSeconds: 7, state: 'PAUSED' }]),
    )
  })

  it('shouldReportStoppedStateAtTheLastKnownPositionOnUnmount', async () => {
    const reports = serveSession()
    const { unmount } = renderWithProviders(
      <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
    )
    const video = await attachedVideo()
    playheadAt(video, 42)
    await waitFor(() => expect(reports).toHaveLength(1))

    unmount()

    await waitFor(() => expect(reports).toHaveLength(2))
    expect(reports[1]).toEqual({ sessionId: 'sess-1', positionSeconds: 42, state: 'STOPPED' })
  })

  it('shouldReportStoppedOnceAtTheFinalPositionWhenPlaybackReachesTheEnd', async () => {
    const reports = serveSession()
    let destroyed = false
    server.use(
      graphql.mutation('DestroyPlaybackSession', ({ variables }) => {
        destroyed = true
        return HttpResponse.json({
          data: { destroyPlaybackSession: destroyedPlaybackSession(variables) },
        })
      }),
    )
    const { unmount } = renderWithProviders(
      <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
    )
    const video = await attachedVideo()

    playedToTheEnd(video, 5400)

    await waitFor(() =>
      expect(reports.at(-1)).toEqual({
        sessionId: 'sess-1',
        positionSeconds: 5400,
        state: 'STOPPED',
      }),
    )
    unmount()
    await waitFor(() => expect(destroyed).toBe(true))
    expect(reports.filter((report) => report.state === 'STOPPED')).toHaveLength(1)
  })

  it('shouldReportStoppedAgainOnLeavingWhenTheEndOfPlaybackReportFailed', async () => {
    const reports = serveSession()
    const stopRefused = refuseTheFirstStoppedReport(reports)
    const { unmount } = renderWithProviders(
      <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
    )
    const video = await attachedVideo()
    playedToTheEnd(video, 5400)
    await waitFor(() => expect(stopRefused()).toBe(true))

    unmount()

    await waitFor(() =>
      expect(reports.filter((report) => report.state === 'STOPPED')).toEqual([
        { sessionId: 'sess-1', positionSeconds: 5400, state: 'STOPPED' },
        { sessionId: 'sess-1', positionSeconds: 5400, state: 'STOPPED' },
      ]),
    )
  })

  it('shouldReportStoppedAtTheFinalPositionOnLeavingWhenTheEndOfPlaybackReportFailedBeforeAReplay', async () => {
    const reports = serveSession()
    const stopRefused = refuseTheFirstStoppedReport(reports)
    const { unmount } = renderWithProviders(
      <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
    )
    const video = await attachedVideo()
    playedToTheEnd(video, 5400)
    await waitFor(() => expect(stopRefused()).toBe(true))

    playheadAt(video, 30)
    unmount()

    await waitFor(() =>
      expect(reports.filter((report) => report.state === 'STOPPED')).toEqual([
        { sessionId: 'sess-1', positionSeconds: 5400, state: 'STOPPED' },
        { sessionId: 'sess-1', positionSeconds: 5400, state: 'STOPPED' },
        { sessionId: 'sess-1', positionSeconds: 30, state: 'STOPPED' },
      ]),
    )
  })

  it('shouldReportStoppedOnceWhenTheViewerLeavesBeforeTheEndOfPlaybackReportIsAcknowledged', async () => {
    const reports = serveSession()
    const acknowledgement = deferred()
    let destroyed = false
    server.use(
      graphql.mutation('ReportStreamSessionTimeline', async ({ variables }) => {
        reports.push(variables as unknown as TimelineReport)
        if (variables.state === 'STOPPED') await acknowledgement.promise
        return HttpResponse.json({ data: { reportStreamSessionTimeline: true } })
      }),
      graphql.mutation('DestroyPlaybackSession', ({ variables }) => {
        destroyed = true
        return HttpResponse.json({
          data: { destroyPlaybackSession: destroyedPlaybackSession(variables) },
        })
      }),
    )
    const { unmount } = renderWithProviders(
      <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
    )
    const video = await attachedVideo()
    playedToTheEnd(video, 5400)
    await waitFor(() => expect(reports.at(-1)?.state).toBe('STOPPED'))

    unmount()
    acknowledgement.resolve()

    await waitFor(() => expect(destroyed).toBe(true))
    expect(reports.filter((report) => report.state === 'STOPPED')).toHaveLength(1)
  })

  it('shouldReportStoppedAtTheReplayPositionWhenTheEndOfPlaybackReportIsAcknowledgedLate', async () => {
    const reports = serveSession()
    const acknowledgement = deferred()
    server.use(
      graphql.mutation('ReportStreamSessionTimeline', async ({ variables }) => {
        reports.push(variables as unknown as TimelineReport)
        if (variables.state === 'STOPPED' && variables.positionSeconds === 5400) {
          await acknowledgement.promise
        }
        return HttpResponse.json({ data: { reportStreamSessionTimeline: true } })
      }),
    )
    const { unmount } = renderWithProviders(
      <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
    )
    const video = await attachedVideo()
    playedToTheEnd(video, 5400)
    await waitFor(() => expect(reports.at(-1)?.state).toBe('STOPPED'))

    playheadAt(video, 30)
    unmount()
    acknowledgement.resolve()

    await waitFor(() =>
      expect(reports.at(-1)).toEqual({
        sessionId: 'sess-1',
        positionSeconds: 30,
        state: 'STOPPED',
      }),
    )
  })

  it('shouldReportStoppedAtTheFinalPositionWhenTheViewerReplaysBeforeTheEndOfPlaybackReportIsSent', async () => {
    const reports = serveSession()
    const pauseAcknowledgement = deferred()
    server.use(
      graphql.mutation('ReportStreamSessionTimeline', async ({ variables }) => {
        reports.push(variables as unknown as TimelineReport)
        if (variables.state === 'PAUSED') await pauseAcknowledgement.promise
        return HttpResponse.json({ data: { reportStreamSessionTimeline: true } })
      }),
    )
    renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
    const video = await attachedVideo()
    playedToTheEnd(video, 5400)
    await waitFor(() => expect(reports.at(-1)?.state).toBe('PAUSED'))

    playheadAt(video, 30)
    pauseAcknowledgement.resolve()

    await waitFor(() =>
      expect(reports.filter((report) => report.state === 'STOPPED')).toEqual([
        { sessionId: 'sess-1', positionSeconds: 5400, state: 'STOPPED' },
      ]),
    )
  })

  it('shouldReportStoppedAtTheLastKnownPositionWhenTheViewerReplaysAfterTheEndAndLeaves', async () => {
    const reports = serveSession()
    const { unmount } = renderWithProviders(
      <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
    )
    const video = await attachedVideo()
    playedToTheEnd(video, 5400)
    await waitFor(() => expect(reports.at(-1)?.state).toBe('STOPPED'))

    playheadAt(video, 30)
    unmount()

    await waitFor(() =>
      expect(reports.at(-1)).toEqual({
        sessionId: 'sess-1',
        positionSeconds: 30,
        state: 'STOPPED',
      }),
    )
  })

  describe('playback session ID', () => {
    const CANONICAL_LOWERCASE_UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/
    const IMAGE_TRACK: ImageSubtitleTrack = {
      position: 4,
      name: 'English · PGS',
      format: 'PGS',
      language: 'eng',
      forced: false,
      hearingImpaired: false,
    }

    it('shouldCreateThePlaybackSessionUnderACanonicalLowercaseUuid', async () => {
      const chosen = serveSessionsUnderTheirChosenIds()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)

      await attachedVideo()

      expect(chosen).toEqual([expect.stringMatching(CANONICAL_LOWERCASE_UUID)])
    })

    it('shouldSendEachPlaybackOperationAndNoOtherOperationWithThePlaybackSessionIdInPs', async () => {
      const chosen = serveSessionsUnderTheirChosenIds({ imageSubtitleTracks: [IMAGE_TRACK] })
      const psOfEachOperation = recordPsOfEachOperation()
      const sent = (operationName: string) =>
        waitFor(() => expect(psOfEachOperation.has(operationName)).toBe(true))
      serveOverrideStores()
      replaceTheRefusedStream({})
      server.use(
        graphql.mutation('SwitchPlaybackSubtitleTrack', ({ variables }) => {
          const { playbackSessionId } = (variables as { input: SwitchPlaybackSubtitleTrackInput })
            .input
          const playbackSession = readyPlaybackSession({
            id: String(playbackSessionId),
            streamSession: SESSION,
            imageSubtitleTracks: [IMAGE_TRACK],
          })
          return HttpResponse.json({
            data: { switchPlaybackSubtitleTrack: { playbackSession, userErrors: [] } },
          })
        }),
        graphql.query('PlaybackDecisions', ({ variables }) =>
          HttpResponse.json({
            data: {
              playbackSession: {
                __typename: 'PlaybackSession',
                id: String(variables.id),
                decisions: [],
              },
            },
          }),
        ),
      )
      const { user, unmount } = renderWithProviders(
        <Player
          playbackPlatform={withoutDecodingInfo}
          mediaFileId="abcd"
          mediaTitle={{ kind: 'episode', id: 'e1' }}
        />,
      )
      const video = await showingVideo(STREAM_URL)
      await sent('PlaybackSession')
      await sent('PlaybackSubtitleExtraction')

      pressPause(video)
      await sent('ReportStreamSessionTimeline')
      offerHlsTracks({
        audio: [
          { name: 'English', lang: 'en' },
          { name: 'Français', lang: 'fr' },
        ],
        audioTrack: 0,
      })
      await pickAudio(user, 'Français')
      await sent('SwitchPlaybackAudioTrack')
      const subtitles = await openPicker(user, subtitlesChip())
      await user.click(within(subtitles).getByRole('menuitemradio', { name: IMAGE_TRACK.name }))
      await sent('SwitchPlaybackSubtitleTrack')
      const settings = await openPicker(user, screen.getByRole('button', { name: 'Settings' }))
      await user.click(within(settings).getByRole('menuitemradio', { name: 'Playback data' }))
      await sent('PlaybackDecisions')
      refuseTheStreamsFormat()
      await attachedVideo(replacementStream(1).streamUrl)
      unmount()
      await sent('DestroyPlaybackSession')

      const [id] = chosen
      expect(psOfEachOperation).toEqual(
        new Map<string, Set<string | null>>([
          ['CreatePlaybackSession', new Set([id])],
          ['PlaybackSession', new Set([id])],
          ['PlaybackSubtitleExtraction', new Set([id])],
          ['ReportStreamSessionTimeline', new Set([id])],
          ['SwitchPlaybackAudioTrack', new Set([id])],
          ['SwitchPlaybackSubtitleTrack', new Set([id])],
          ['PlaybackDecisions', new Set([id])],
          ['ReportPlaybackFormatFailure', new Set([id])],
          ['DestroyPlaybackSession', new Set([id])],
          ['PlayerSubtitleModes', new Set([null])],
          ['SetLanguageOverride', new Set([null])],
        ]),
      )
    })

    it('shouldCreateTheNewPlaybackSessionUnderANewIdWhenTheViewerPicksAnotherQuality', async () => {
      const chosen = serveSessionsUnderTheirChosenIds()
      const psOfEachOperation = recordPsOfEachOperation()
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      await showingVideo(STREAM_URL)

      await pickQuality(user, '720p')

      await waitFor(() => expect(chosen).toHaveLength(2))
      const [first, second] = chosen
      expect(second).not.toBe(first)
      await waitFor(() =>
        expect(psOfEachOperation.get('CreatePlaybackSession')).toEqual(new Set([first, second])),
      )
      expect(psOfEachOperation.get('DestroyPlaybackSession')).toEqual(new Set([first]))
    })
  })

  describe('when the viewer leaves the page', () => {
    it('shouldCloseThePlaybackSessionWithARequestThatOutlivesThePageWhenThePageIsHidden', async () => {
      serveSession()
      const closed = recordClosedSessions()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      await attachedVideo()

      hideThePage({ persisted: false })

      await waitFor(() =>
        expect(closed).toEqual([{ playbackSessionId: 'playback-sess-1', keepalive: true }]),
      )
      expect(hls.destroy).toHaveBeenCalledOnce()
    })

    it('shouldCloseThePlaybackSessionWithoutWaitingForAnEarlierTimelineReportWhenThePageIsHidden', async () => {
      serveSession()
      const reportStarted = deferred()
      const reportHeld = deferred()
      server.use(
        graphql.mutation('ReportStreamSessionTimeline', async () => {
          reportStarted.resolve()
          await reportHeld.promise
          return HttpResponse.json({ data: { reportStreamSessionTimeline: true } })
        }),
      )
      const closed = recordClosedSessions()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await attachedVideo()
      playheadAt(video, 42)
      await reportStarted.promise

      hideThePage({ persisted: true })

      await waitFor(() =>
        expect(closed).toEqual([{ playbackSessionId: 'playback-sess-1', keepalive: true }]),
      )
      reportHeld.resolve()
    })

    it('shouldStartANewPlaybackSessionWhereTheViewerLeftWhenThePageReturnsFromTheBackForwardCache', async () => {
      const created = recordCreatedSessions()
      const closed = recordClosedSessions()
      renderWithProviders(
        <Player
          playbackPlatform={withoutDecodingInfo}
          mediaFileId="abcd"
          startPositionSeconds={10}
        />,
      )
      const video = await attachedVideo()
      loadMetadata(video)
      playheadAt(video, 42)

      hideThePage({ persisted: true })
      restoreThePage()

      await waitFor(() => expect(hls.loadSource).toHaveBeenCalledTimes(2))
      loadMetadata(video)
      expect(created.map((input) => input.startPositionSeconds)).toEqual([10, 42])
      expect(closed).toEqual([{ playbackSessionId: 'playback-sess-1', keepalive: true }])
      expect(video.currentTime).toBe(42)
      expect(video.paused).toBe(false)
    })

    it('shouldKeepAPausedVideoPausedWhenThePageReturnsFromTheBackForwardCache', async () => {
      recordCreatedSessions()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await attachedVideo()
      loadMetadata(video)
      playheadAt(video, 42)
      video.pause()

      hideThePage({ persisted: true })
      restoreThePage()

      await waitFor(() => expect(hls.loadSource).toHaveBeenCalledTimes(2))
      loadMetadata(video)
      expect(video.currentTime).toBe(42)
      expect(video.paused).toBe(true)
    })

    it('shouldKeepAPausedVideoPausedWhenThePageReturnsFromTheBackForwardCacheASecondTime', async () => {
      recordCreatedSessions()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await attachedVideo()
      loadMetadata(video)
      playheadAt(video, 42)
      video.pause()
      hideThePage({ persisted: true })
      restoreThePage()
      await waitFor(() => expect(hls.loadSource).toHaveBeenCalledTimes(2))
      loadMetadata(video)

      hideThePage({ persisted: true })
      restoreThePage()

      await waitFor(() => expect(hls.loadSource).toHaveBeenCalledTimes(3))
      loadMetadata(video)
      expect(video.currentTime).toBe(42)
      expect(video.paused).toBe(true)
    })

    it('shouldStayPausedOnASecondReturnWhenTheBrowserRefusedToPlayOnTheFirst', async () => {
      recordCreatedSessions()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await attachedVideo()
      hls.destroy.mockImplementation(() => video.load())
      loadMetadata(video)
      playheadAt(video, 42)
      hideThePage({ persisted: true })
      restoreThePage()
      await waitFor(() => expect(hls.loadSource).toHaveBeenCalledTimes(2))
      const refused = refuseToStartPlayback(video)
      loadMetadata(video)

      hls.loadSource.mockClear()
      hideThePage({ persisted: true })
      restoreThePage()
      await attachedVideo()
      loadMetadata(video)

      expect(refused.calls).toBe(1)
      expect(video).toMatchObject({ currentTime: 42, paused: true })
    })

    it('shouldCloseTheSessionThePlayerIsStillReleasingWhenThePageIsHidden', async () => {
      recordTimelineReports()
      server.use(
        graphql.mutation('CreatePlaybackSession', ({ variables }) => {
          const { mediaFileId } = variables.input as { mediaFileId: string }
          const streamSession = { ...SESSION, id: `sess-${mediaFileId}` }
          return HttpResponse.json({
            data: {
              createPlaybackSession: {
                playbackSession: readyPlaybackSession({ streamSession }),
                userErrors: [],
              },
            },
          })
        }),
      )
      const reportStarted = deferred()
      const reportHeld = deferred()
      server.use(
        graphql.mutation('ReportStreamSessionTimeline', async () => {
          reportStarted.resolve()
          await reportHeld.promise
          return HttpResponse.json({ data: { reportStreamSessionTimeline: true } })
        }),
      )
      const closed = recordClosedSessions()
      renderWithProviders(<Harness />)
      const video = await attachedVideo()
      playheadAt(video, 42)
      await reportStarted.promise
      fireEvent.click(screen.getByRole('button', { name: 'Next' }))

      hideThePage({ persisted: false })

      await waitFor(() =>
        expect(closed).toEqual([{ playbackSessionId: 'playback-sess-a', keepalive: true }]),
      )
      reportHeld.resolve()
    })

    it('shouldCloseTheSessionTheLeftPlayerIsStillReleasingWhenThePageIsHidden', async () => {
      serveSession()
      const reportStarted = deferred()
      const reportHeld = deferred()
      server.use(
        graphql.mutation('ReportStreamSessionTimeline', async () => {
          reportStarted.resolve()
          await reportHeld.promise
          return HttpResponse.json({ data: { reportStreamSessionTimeline: true } })
        }),
      )
      const closed = recordClosedSessions()
      renderWithProviders(<RemountHarness />)
      const video = await attachedVideo()
      playheadAt(video, 42)
      await reportStarted.promise
      fireEvent.click(screen.getByRole('button', { name: 'Leave playback' }))

      hideThePage({ persisted: false })

      await waitFor(() =>
        expect(closed).toEqual([{ playbackSessionId: 'playback-sess-1', keepalive: true }]),
      )
      reportHeld.resolve()
    })

    it('shouldCloseASessionThatFinishesCreatingAfterThePageIsHiddenBeforeStartingAnother', async () => {
      const gate = deferred()
      const started = deferred()
      const createAttempts: string[] = []
      let firstCreation = true
      const activeSessions = serveSingleWorkerSlot({
        onCreateAttempt: (mediaFileId) => {
          createAttempts.push(mediaFileId)
          started.resolve()
        },
        beforeCreated: async () => {
          if (firstCreation) {
            firstCreation = false
            await gate.promise
          }
        },
      })
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      await started.promise

      hideThePage({ persisted: true })
      restoreThePage()
      gate.resolve()

      await waitFor(() => expect(hls.loadSource).toHaveBeenCalledOnce())
      expect(createAttempts).toEqual(['abcd', 'abcd'])
      expect(activeSessions).toEqual(new Set(['playback-sess-abcd']))
    })

    it('shouldStartTheRestoredSessionWithoutWaitingForATimelineReportHeldWhenThePageWasHidden', async () => {
      const created = recordCreatedSessions()
      const reportStarted = deferred()
      const reportHeld = deferred()
      server.use(
        graphql.mutation('ReportStreamSessionTimeline', async () => {
          reportStarted.resolve()
          await reportHeld.promise
          return HttpResponse.json({ data: { reportStreamSessionTimeline: true } })
        }),
      )
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await attachedVideo()
      playheadAt(video, 42)
      await reportStarted.promise

      hideThePage({ persisted: true })
      restoreThePage()

      await waitFor(() => expect(hls.loadSource).toHaveBeenCalledTimes(2))
      expect(created).toHaveLength(2)
      reportHeld.resolve()
    })

    it('shouldResumeWhereTheViewerLeftWhenThePageIsHiddenWhileAnotherFormatStarts', async () => {
      hls.supported = false
      recordCreatedSessions()
      const formatReported = deferred()
      server.use(
        graphql.mutation('ReportPlaybackFormatFailure', async () => {
          formatReported.resolve()
          return new Promise<never>(() => undefined)
        }),
      )
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await nativeVideo()
      loadMetadata(video)
      playheadAt(video, 42)
      Object.defineProperty(video, 'error', { configurable: true, value: { code: 3 } })
      fireEvent(video, new Event('error'))
      await formatReported.promise
      // Releasing the failed format rewound the element, as a browser does.
      expect(video.currentTime).toBe(0)

      hideThePage({ persisted: true })
      restoreThePage()

      await nativeVideo()
      loadMetadata(video)
      expect(video.currentTime).toBe(42)
      expect(video.paused).toBe(false)
    })

    it('shouldClearAnEarlierFailureWhileTheRestoredPageStartsAgain', async () => {
      refuseSession()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      expect(await screen.findByRole('alert')).toHaveTextContent(CAPACITY_REFUSAL)
      const creationHeld = deferred()
      server.use(
        graphql.mutation('CreatePlaybackSession', async () => {
          await creationHeld.promise
          return HttpResponse.json({
            data: {
              createPlaybackSession: {
                playbackSession: readyPlaybackSession({ streamSession: SESSION }),
                userErrors: [],
              },
            },
          })
        }),
      )

      hideThePage({ persisted: true })
      restoreThePage()

      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      creationHeld.resolve()
      await attachedVideo()
    })

    it('shouldRetryAFailedCloseBeforeStartingAnotherSessionWhenThePageIsHidden', async () => {
      const calls: string[] = []
      recordTimelineReports()
      server.use(
        graphql.mutation('CreatePlaybackSession', () => {
          calls.push('create')
          return HttpResponse.json({
            data: {
              createPlaybackSession: {
                playbackSession: readyPlaybackSession({ streamSession: SESSION }),
                userErrors: [],
              },
            },
          })
        }),
        graphql.mutation('DestroyPlaybackSession', ({ variables, request }) => {
          if (request.keepalive) {
            calls.push('failed keepalive destroy')
            return HttpResponse.json({ errors: [{ message: 'Temporarily unavailable' }] })
          }
          calls.push('destroy')
          return HttpResponse.json({
            data: { destroyPlaybackSession: destroyedPlaybackSession(variables) },
          })
        }),
      )
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      await attachedVideo()

      hideThePage({ persisted: true })
      restoreThePage()

      await waitFor(() => expect(hls.loadSource).toHaveBeenCalledTimes(2))
      expect(calls).toEqual(['create', 'failed keepalive destroy', 'destroy', 'create'])
    })

    it('shouldOfferRetryRatherThanStartAgainWhenThePageReturnsAfterStartupTimedOut', async () => {
      const created = recordCreatedSessions()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      await attachedVideo()
      await act(async () => vi.advanceTimersByTimeAsync(30_000))
      vi.useRealTimers()
      expect(screen.getByRole('alert')).toHaveTextContent('Playback is taking too long to start.')

      hideThePage({ persisted: true })
      restoreThePage()

      expect(screen.getByRole('alert')).toHaveTextContent('Playback is taking too long to start.')
      expect(created).toHaveLength(1)
      expect(hls.loadSource).toHaveBeenCalledOnce()
    })

    it('shouldKeepPlayingWhenThePageIsShownWithoutHavingBeenHidden', async () => {
      const created = recordCreatedSessions()
      const closed = recordClosedSessions()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      await attachedVideo()

      restoreThePage()

      expect(created).toHaveLength(1)
      expect(closed).toEqual([])
      expect(hls.destroy).not.toHaveBeenCalled()
    })

    it('shouldStopWatchingThePageWhenThePlayerUnmounts', async () => {
      const created = recordCreatedSessions()
      const closed = recordClosedSessions()
      const { unmount } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      await attachedVideo()
      unmount()
      await waitFor(() =>
        expect(closed).toEqual([{ playbackSessionId: 'playback-sess-1', keepalive: false }]),
      )

      hideThePage({ persisted: true })
      restoreThePage()

      expect(closed).toHaveLength(1)
      expect(created).toHaveLength(1)
    })
  })

  describe('controls', () => {
    afterEach(() => {
      for (const property of ['fullscreenEnabled', 'fullscreenElement', 'exitFullscreen']) {
        Reflect.deleteProperty(document, property)
      }
    })

    it('shouldHandPlaybackToTheControlBarInsteadOfTheBrowserControls', async () => {
      serveSession()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled()

      const video = await attachedVideo()

      expect(video).not.toHaveAttribute('controls')
      expect(video).toHaveAttribute('playsinline')
      expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled()
    })

    it('shouldPlayAndPauseFromTheRoundButton', async () => {
      serveSession()
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      const video = await attachedVideo()

      await user.click(screen.getByRole('button', { name: 'Play' }))
      expect(video.paused).toBe(false)

      await user.click(screen.getByRole('button', { name: 'Pause' }))
      expect(video.paused).toBe(true)
      expect(screen.getByRole('button', { name: 'Play' })).toBeInTheDocument()
    })

    it('shouldPlayAndPauseWithSpace', async () => {
      serveSession()
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      const video = await attachedVideo()

      await user.keyboard(' ')
      expect(video.paused).toBe(false)
      expect(screen.getByRole('button', { name: 'Pause' })).toBeInTheDocument()

      await user.keyboard(' ')
      expect(video.paused).toBe(true)
      expect(screen.getByRole('button', { name: 'Play' })).toBeInTheDocument()
    })

    it('shouldPlayOnceWhileSpaceIsHeldDown', async () => {
      serveSession()
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      const video = await attachedVideo()

      await user.keyboard('[Space>2/]')

      expect(video.paused).toBe(false)
    })

    it.each(['Control', 'Alt', 'Meta'])(
      'shouldNeitherPlayNorPauseWhenSpaceIsPressedWith%s',
      async (modifier) => {
        serveSession()
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        const video = await attachedVideo()

        await user.keyboard(`{${modifier}>}[Space]{/${modifier}}`)

        expect(video.paused).toBe(true)
      },
    )

    it('shouldNeitherPlayNorPauseWithSpaceWhilePlayIsDisabled', async () => {
      serveSession()
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      const video = await attachedVideo()
      raiseHlsFatalError()
      expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled()

      await user.keyboard(' ')

      expect(video.paused).toBe(true)
    })

    it('shouldLeaveAClickedMuteAsItIsWhenSpaceIsPressedBeforeTheStreamAttaches', async () => {
      const creationResponse = deferred()
      serveSingleWorkerSlot({ beforeCreated: () => creationResponse.promise })
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      await user.click(screen.getByRole('button', { name: 'Mute' }))
      const unmute = screen.getByRole('button', { name: 'Unmute' })
      expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled()

      await user.keyboard(' ')

      expect(unmute).toHaveAccessibleName('Unmute')
      creationResponse.resolve()
      const video = await attachedVideo()
      expect(video.muted).toBe(true)
    })

    it('shouldPauseWithSpaceAndSkipNoFurtherAfterAClickOnForward', async () => {
      serveSession()
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      const video = await seekableVideo(2824)
      await act(() => video.play())
      await user.click(screen.getByRole('button', { name: 'Forward 10 seconds' }))
      expect(video.currentTime).toBe(10)

      await user.keyboard(' ')

      expect(video.paused).toBe(true)
      expect(video.currentTime).toBe(10)
    })

    it('shouldPauseAndShowTheFadedControlsOnSpace', async () => {
      serveSession()
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      const video = await attachedVideo()
      const player = screen.getByRole('region', { name: 'Player' })
      await playUntilFaded(video)
      expect(player).toHaveAttribute('data-idle')
      vi.useRealTimers()

      await user.keyboard(' ')

      expect(video.paused).toBe(true)
      expect(player).not.toHaveAttribute('data-idle')
    })

    it('shouldHoldSeekingUntilTheDurationIsKnown', async () => {
      serveSession()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await attachedVideo()
      expect(screen.getByRole('button', { name: 'Back 10 seconds' })).toBeDisabled()
      expect(screen.getByRole('button', { name: 'Forward 10 seconds' })).toBeDisabled()
      expect(screen.getByRole('slider', { name: 'Seek' })).toHaveAttribute('aria-disabled', 'true')

      loadDuration(video, 2824)

      expect(screen.getByRole('button', { name: 'Back 10 seconds' })).toBeEnabled()
      expect(screen.getByRole('button', { name: 'Forward 10 seconds' })).toBeEnabled()
      expect(screen.getByRole('slider', { name: 'Seek' })).toHaveAttribute('aria-disabled', 'false')
    })

    it('shouldSkipTenSecondsWithinTheVideo', async () => {
      serveSession()
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      const video = await seekableVideo(45)
      playheadAt(video, 30)

      await user.click(screen.getByRole('button', { name: 'Forward 10 seconds' }))
      expect(video.currentTime).toBe(40)
      await user.click(screen.getByRole('button', { name: 'Forward 10 seconds' }))
      expect(video.currentTime).toBe(45)

      playheadAt(video, 4)
      await user.click(screen.getByRole('button', { name: 'Back 10 seconds' }))
      expect(video.currentTime).toBe(0)
    })

    it('shouldSeekFromTheSeekSliderByKeyboardWithoutPausing', async () => {
      const reports = serveSession()
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      const video = await seekableVideo(2824)
      await user.click(screen.getByRole('button', { name: 'Play' }))
      playheadAt(video, 30)
      const seek = screen.getByRole('slider', { name: 'Seek' })
      expect(seek).toHaveAttribute('aria-valuetext', '0:30 of 47:04')

      act(() => seek.focus())
      await user.keyboard('{ArrowRight}')
      expect(video.currentTime).toBe(31)
      await user.keyboard('{End}')
      expect(video.currentTime).toBe(2824)

      expect(video.paused).toBe(false)
      expect(reports.filter((report) => report.state === 'PAUSED')).toEqual([])
    })

    it('shouldPauseWhileScrubbingAndSeekOnRelease', async () => {
      serveSession()
      layOutSeekTrack()
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      const video = await seekableVideo(2000)
      await user.click(screen.getByRole('button', { name: 'Play' }))
      const seek = screen.getByRole('slider', { name: 'Seek' })

      await user.pointer({ keys: '[MouseLeft>]', target: seek, coords: { clientX: 250 } })
      expect(video.paused).toBe(true)
      expect(await screen.findByText('8:20 / 33:20')).toBeInTheDocument()
      expect(video.currentTime).toBe(0)

      await user.pointer({ keys: '[/MouseLeft]', target: seek })
      await waitFor(() => expect(video.currentTime).toBe(500))
      expect(video.paused).toBe(false)
    })

    it('shouldKeepPlayingWhenAPressOnTheSeekSliderMissesItsTrack', async () => {
      const reports = serveSession()
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      const video = await seekableVideo(2824)
      await user.click(screen.getByRole('button', { name: 'Play' }))
      const seekRoot = screen.getByRole('slider', { name: 'Seek' }).closest('.mantine-Slider-root')
      assert(seekRoot)

      await user.pointer({ keys: '[MouseLeft]', target: seekRoot })
      playheadAt(video, 1200)

      expect(video.paused).toBe(false)
      expect(screen.getByText('20:00 / 47:04')).toBeInTheDocument()
      expect(reports.filter((report) => report.state === 'PAUSED')).toEqual([])
    })

    it('shouldResumePlaybackWhereItWasWhenATouchScrubIsCancelled', async () => {
      const reports = serveSession()
      layOutSeekTrack()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await seekableVideo(2000)
      await act(() => video.play())
      playheadAt(video, 30)
      const seek = screen.getByRole('slider', { name: 'Seek' })
      touchDown(seek, 250)
      await nextAnimationFrame()
      expect(screen.getByText('8:20 / 33:20')).toBeInTheDocument()

      cancelTouch(seek)

      expect(screen.getByRole('button', { name: 'Pause' })).toBeInTheDocument()
      expect(video.currentTime).toBe(30)
      playheadAt(video, 45)
      expect(screen.getByText('0:45 / 33:20')).toBeInTheDocument()
      await waitFor(() =>
        expect(reports).toEqual([
          { sessionId: 'sess-1', positionSeconds: 30, state: 'PLAYING' },
          { sessionId: 'sess-1', positionSeconds: 30, state: 'PAUSED' },
          { sessionId: 'sess-1', positionSeconds: 45, state: 'PLAYING' },
        ]),
      )
    })

    it('shouldSeekOnlyWhereTheViewerNextAsksWhenATouchScrubWasCancelled', async () => {
      serveSession()
      layOutSeekTrack()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await seekableVideo(2000)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      await act(() => video.play())
      playheadAt(video, 30)
      const seek = screen.getByRole('slider', { name: 'Seek' })
      touchDown(seek, 250)
      await nextAnimationFrame()
      expect(screen.getByText('8:20 / 33:20')).toBeInTheDocument()
      cancelTouch(seek)

      const forward = screen.getByRole('button', { name: 'Forward 10 seconds' })
      touchDown(forward)
      liftTouch(forward)
      fireEvent.click(forward)
      await act(async () => vi.advanceTimersByTimeAsync(0))
      expect(video.currentTime).toBe(40)

      touchDown(seek, 500)
      await nextAnimationFrame()
      expect(screen.getByText('16:40 / 33:20')).toBeInTheDocument()
      liftTouch(seek)
      await act(async () => vi.advanceTimersByTimeAsync(0))
      expect(video.currentTime).toBe(1000)
      expect(video.paused).toBe(false)
    })

    it('shouldLeaveAReleasedStreamStoppedWhenATouchScrubIsCancelled', async () => {
      serveSession()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await seekableVideo(2000)
      await act(() => video.play())
      const seek = screen.getByRole('slider', { name: 'Seek' })
      touchDown(seek)
      raiseHlsFatalError()

      cancelTouch(seek)

      expect(video.paused).toBe(true)
      expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled()
    })

    it('shouldLeaveAReleasedStreamStoppedWhenTheScrubEndsAfterTheStreamFails', async () => {
      serveSession()
      layOutSeekTrack()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await seekableVideo(2000)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      await act(() => video.play())
      const seek = screen.getByRole('slider', { name: 'Seek' })
      touchDown(seek, 250)
      await nextAnimationFrame()
      raiseHlsFatalError()

      liftTouch(seek)
      await act(async () => vi.advanceTimersByTimeAsync(0))

      expect(video.paused).toBe(true)
      expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled()
      expect(screen.queryByRole('progressbar', { name: 'Buffering' })).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Retry playback' })).toBeInTheDocument()
    })

    it('shouldMuteAndSetTheVolume', async () => {
      serveSession()
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      const video = await attachedVideo()
      const volume = screen.getByRole('slider', { name: 'Volume' })
      expect(volume).toHaveAttribute('aria-valuetext', '100%')

      await user.click(screen.getByRole('button', { name: 'Mute' }))
      expect(video.muted).toBe(true)
      expect(volume).toHaveAttribute('aria-valuetext', '0%')

      await user.click(screen.getByRole('button', { name: 'Unmute' }))
      expect(video.muted).toBe(false)
      act(() => volume.focus())
      await user.keyboard('{ArrowLeft}')
      expect(video.volume).toBe(0.95)
      expect(volume).toHaveAttribute('aria-valuetext', '95%')
    })

    it('shouldRestoreFullVolumeWhenUnmutingFromZero', async () => {
      serveSession()
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      const video = await attachedVideo()
      act(() => screen.getByRole('slider', { name: 'Volume' }).focus())

      await user.keyboard('{Home}')
      expect(video.volume).toBe(0)
      await user.click(screen.getByRole('button', { name: 'Unmute' }))

      expect(video.volume).toBe(1)
      expect(video.muted).toBe(false)
      expect(screen.getByRole('button', { name: 'Mute' })).toBeInTheDocument()
    })

    it.each([
      { picked: null, plays: 'AUTO', name: 'Quality: Auto · 720p', shown: 'Auto · 720p' },
      {
        picked: 'Original',
        plays: 'ORIGINAL',
        name: 'Quality: Original · 720p',
        shown: 'Original · 720p',
      },
      { picked: '720p', plays: 'HIGH_720P', name: 'Quality: 720p', shown: '720p' },
      { picked: 'Original', plays: 'EIGHT_K', name: 'Quality', shown: '' },
    ])(
      'shouldShowThePlayingChoiceOnTheQualityChipWithTheHeightItsNameLacks($plays)',
      async ({ picked, plays, name, shown }) => {
        servePlaybackChoices({
          playing: (requested) => (requested === 'AUTO' ? 'AUTO' : (plays as VideoQuality)),
        })
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        const video = await attachedVideo(choiceStreamUrl(1))
        if (picked) {
          await pickQuality(user, picked)
          await attachedVideo(choiceStreamUrl(2))
        }

        Object.defineProperty(video, 'videoHeight', { value: 720, configurable: true })
        fireEvent(video, new Event('resize'))

        expect(screen.getByRole('button', { name })).toHaveTextContent(new RegExp(`^${shown}$`))
      },
    )

    it('shouldShowTheStreamsOnlyAudioTrackAndSubtitlesOffOnChipsThatOpenNothing', async () => {
      serveSession()
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      await attachedVideo()

      offerHlsTracks({ audio: [{ name: 'Audio' }], audioTrack: 0 })

      const audio = screen.getByRole('button', { name: 'Audio: Audio' })
      const subtitles = screen.getByRole('button', { name: 'Subtitles: Off' })
      expect(audio).toHaveTextContent(/^Audio$/)
      expect(subtitles).toHaveTextContent(/^Off$/)
      for (const chip of [audio, subtitles]) {
        expect(chip).toHaveAttribute('aria-disabled', 'true')
        await user.click(chip)
      }
      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    })

    it('shouldKeepSubtitlesOffWhenHlsTurnsOnARenditionByItself', async () => {
      serveSession()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      await attachedVideo()

      offerHlsTracks({
        subtitles: [{ name: 'English' }, { name: 'English (SDH)' }],
        subtitleTrack: 1,
      })

      expect(hls.subtitleTrack).toBe(-1)
      expect(screen.getByRole('button', { name: 'Subtitles: Off' })).toHaveTextContent(/^Off$/)
    })

    it('shouldShowThePickedSubtitlesOnTheSubtitlesChip', async () => {
      serveSession()
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      await attachedVideo()
      offerHlsTracks({ subtitles: [{ name: 'English' }, { name: 'English (SDH)' }] })

      const menu = await openPicker(user, screen.getByRole('button', { name: 'Subtitles: Off' }))
      await user.click(within(menu).getByRole('menuitemradio', { name: 'English (SDH)' }))

      expect(screen.getByRole('button', { name: 'Subtitles: English (SDH)' })).toHaveTextContent(
        /^English \(SDH\)$/,
      )
    })

    it('shouldHoldTheTrackChipsPlacesBeforeTheStreamNamesItsTracks', async () => {
      serveSession()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)

      expect(screen.getByRole('button', { name: 'Audio' })).toHaveTextContent(/^$/)
      expect(screen.getByRole('button', { name: 'Subtitles: Off' })).toBeInTheDocument()
      await attachedVideo()
      expect(screen.getByRole('button', { name: 'Audio' })).toHaveTextContent(/^$/)
    })

    it('shouldForgetTheStreamsTracksOnceAFailureReleasesIt', async () => {
      serveSession()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      await attachedVideo()
      offerHlsTracks({
        audio: [{ name: 'English' }],
        audioTrack: 0,
        subtitles: [{ name: 'English' }],
        subtitleTrack: 0,
      })

      raiseHlsFatalError()

      expect(await screen.findByRole('alert')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Audio' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Subtitles: Off' })).toBeInTheDocument()
    })

    it('shouldShowTheElementsOwnTracksOnTheNativePath', async () => {
      hls.supported = false
      serveSession()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const english: FakeTextTrack = {
        kind: 'subtitles',
        label: 'English',
        language: 'en',
        mode: 'disabled',
      }
      giveElementTracks(renderedVideo(), {
        audio: [
          { label: '', language: 'fr', enabled: true },
          { label: 'Commentary', language: 'en', enabled: false },
        ],
        text: [english],
      })
      await nativeVideo()

      expect(screen.getByRole('button', { name: 'Audio: French' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Subtitles: Off' })).toBeInTheDocument()

      act(() => {
        english.mode = 'showing'
      })

      expect(screen.getByRole('button', { name: 'Subtitles: English' })).toBeInTheDocument()
    })

    it('shouldHideTheTrackTheElementShowsByItselfWhenTheViewerPicksOffOnTheNativePath', async () => {
      hls.supported = false
      serveSession()
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      const english: FakeTextTrack = {
        kind: 'subtitles',
        label: 'English',
        language: 'en',
        mode: 'disabled',
      }
      giveElementTracks(renderedVideo(), { text: [english] })
      await nativeVideo()
      act(() => {
        english.mode = 'showing'
      })

      await user.click(screen.getByRole('button', { name: 'Subtitles: English' }))
      await user.click(screen.getByRole('menuitemradio', { name: 'Off' }))

      expect(english.mode).toBe('disabled')
      expect(screen.getByRole('button', { name: 'Subtitles: Off' })).toBeInTheDocument()
    })

    it.each([
      { picked: 'Off', elementShows: 'showing', chip: 'Subtitles: English' },
      { picked: 'English', elementShows: 'disabled', chip: 'Subtitles: Off' },
    ] as const)(
      'shouldApplyAPickAgainAfterTheElementChangedItOnTheNativePath $picked',
      async ({ picked, elementShows, chip }) => {
        hls.supported = false
        serveSession()
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        const english: FakeTextTrack = {
          kind: 'subtitles',
          label: 'English',
          language: 'en',
          mode: 'disabled',
        }
        giveElementTracks(renderedVideo(), { text: [english] })
        await nativeVideo()
        await user.click(screen.getByRole('button', { name: /^Subtitles/ }))
        await user.click(screen.getByRole('menuitemradio', { name: picked }))
        act(() => {
          english.mode = elementShows
        })

        await user.click(screen.getByRole('button', { name: chip }))
        await user.click(screen.getByRole('menuitemradio', { name: picked }))

        expect(english.mode).toBe(picked === 'Off' ? 'disabled' : 'showing')
        expect(screen.getByRole('button', { name: `Subtitles: ${picked}` })).toBeInTheDocument()
      },
    )

    // WebKit's own Off turns off the full track and shows the forced track in the audio's language.
    it('shouldLeaveTheTracksThatTheViewerPicksOffInTheElementsOwnMenuOnTheNativePath', async () => {
      hls.supported = false
      serveSession()
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      const english: FakeTextTrack = {
        kind: 'subtitles',
        label: 'English',
        language: 'en',
        mode: 'disabled',
      }
      const forced: FakeTextTrack = {
        kind: 'forced',
        label: 'English Forced',
        language: 'en',
        mode: 'disabled',
      }
      giveElementTracks(renderedVideo(), { text: [english, forced] })
      await nativeVideo()
      await user.click(screen.getByRole('button', { name: /^Subtitles/ }))
      await user.click(screen.getByRole('menuitemradio', { name: 'English' }))

      act(() => {
        english.mode = 'disabled'
        forced.mode = 'showing'
      })

      expect([english.mode, forced.mode]).toEqual(['disabled', 'showing'])
      expect(screen.getByRole('button', { name: 'Subtitles: English Forced' })).toBeInTheDocument()
    })

    it('shouldKeepTheTrackTheElementShowsByItselfWhenTimedMetadataArrivesOnTheNativePath', async () => {
      hls.supported = false
      serveSession()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const english: FakeTextTrack = {
        kind: 'subtitles',
        label: 'English',
        language: 'en',
        mode: 'disabled',
      }
      const { textTracks } = giveElementTracks(renderedVideo(), { text: [english] })
      await nativeVideo()
      act(() => {
        english.mode = 'showing'
      })

      act(() =>
        listTracks(textTracks, [{ kind: 'metadata', label: '', language: '', mode: 'hidden' }]),
      )

      expect(english.mode).toBe('showing')
      expect(screen.getByRole('button', { name: 'Subtitles: English' })).toBeInTheDocument()
    })

    it('shouldShowTheTrackTheStreamSessionStartsWithOnTheNativePath', async () => {
      hls.supported = false
      serveSession({ ...SESSION, startingSubtitleRendition: { name: 'English', language: 'en' } })
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const english: FakeTextTrack = {
        kind: 'subtitles',
        label: 'English',
        language: 'en',
        mode: 'disabled',
      }
      giveElementTracks(renderedVideo(), { text: [english] })
      await nativeVideo()

      await waitFor(() => expect(english.mode).toBe('showing'))
      expect(screen.getByRole('button', { name: 'Subtitles: English' })).toBeInTheDocument()
    })

    it('shouldSwitchSubtitlesFromThePicker', async () => {
      serveSession()
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      await attachedVideo()
      offerHlsTracks({ subtitles: [{ name: 'English' }, { name: 'English (SDH)' }] })
      const chip = screen.getByRole('button', { name: 'Subtitles: Off' })
      expect(within(chip).queryByTestId('active-track')).not.toBeInTheDocument()

      const menu = await openPicker(user, chip)

      expect(chip).toHaveAttribute('aria-expanded', 'true')
      expect(menu).toHaveAccessibleName('Subtitles')
      expect(
        within(menu)
          .getAllByRole('menuitemradio')
          .map((row) => row.textContent),
      ).toEqual(['Off', 'English', 'English (SDH)'])
      expect(within(menu).getByRole('menuitemradio', { checked: true })).toHaveTextContent('Off')

      await user.click(within(menu).getByRole('menuitemradio', { name: 'English (SDH)' }))

      expect(hls.subtitleTrack).toBe(1)
      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
      const switched = screen.getByRole('button', { name: 'Subtitles: English (SDH)' })
      expect(switched).toHaveFocus()
      expect(within(switched).getByTestId('active-track')).toBeInTheDocument()
    })

    it('shouldMoveThroughTheAudioPickerByKeyboardAndChooseWithEnter', async () => {
      serveSession()
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      await attachedVideo()
      offerHlsTracks({
        audio: [{ name: 'English' }, { name: 'Français' }, { name: 'Commentary' }],
        audioTrack: 0,
      })
      act(() => screen.getByRole('button', { name: 'Audio: English' }).focus())

      await user.keyboard('{Enter}')
      expect(screen.getByRole('menuitemradio', { name: 'English' })).toHaveFocus()
      for (const [key, row] of [
        ['{ArrowUp}', 'Commentary'],
        ['{ArrowDown}', 'English'],
        ['{End}', 'Commentary'],
        ['{Home}', 'English'],
        ['{ArrowDown}', 'Français'],
      ]) {
        await user.keyboard(key)
        expect(screen.getByRole('menuitemradio', { name: row })).toHaveFocus()
      }
      await user.keyboard('{Enter}')

      expect(hls.audioTrack).toBe(1)
      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Audio: Français' })).toHaveFocus()
    })

    it('shouldStartThePickersFocusOnTheTrackInUse', async () => {
      serveSession()
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      await attachedVideo()
      offerHlsTracks({ audio: [{ name: 'English' }, { name: 'Français' }], audioTrack: 1 })

      await openPicker(user, screen.getByRole('button', { name: 'Audio: Français' }))

      expect(screen.getByRole('menuitemradio', { name: 'Français' })).toHaveFocus()
    })

    it('shouldMoveFocusToTheTrackInUseWhenTheFocusedTrackGoes', async () => {
      serveSession()
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      await attachedVideo()
      offerHlsTracks({
        audio: [{ name: 'English' }, { name: 'Français' }, { name: 'Commentary' }],
        audioTrack: 0,
      })
      act(() => screen.getByRole('button', { name: 'Audio: English' }).focus())
      await user.keyboard('{Enter}{End}')

      offerHlsTracks({ audio: [{ name: 'English' }, { name: 'Français' }], audioTrack: 0 })

      expect(screen.getByRole('menuitemradio', { name: 'English' })).toHaveFocus()
      await user.keyboard('{ArrowDown}')
      expect(screen.getByRole('menuitemradio', { name: 'Français' })).toHaveFocus()
      await user.keyboard('{Enter}')
      expect(hls.audioTrack).toBe(1)
      expect(screen.getByRole('button', { name: 'Audio: Français' })).toHaveFocus()
    })

    it('shouldMoveFocusToTheNearestTrackWhenTheFocusedTrackGoesAndNoneIsInUse', async () => {
      serveSession()
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      await attachedVideo()
      offerHlsTracks({ audio: [{ name: 'English' }, { name: 'Français' }, { name: 'Commentary' }] })
      act(() => screen.getByRole('button', { name: 'Audio' }).focus())
      await user.keyboard('{Enter}{End}')

      offerHlsTracks({ audio: [{ name: 'English' }, { name: 'Français' }] })

      expect(screen.getByRole('menuitemradio', { name: 'Français' })).toHaveFocus()
    })

    it('shouldKeepFocusOnTheFocusedTrackWhenAnotherTrackGoes', async () => {
      serveSession()
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      await attachedVideo()
      offerHlsTracks({
        audio: [{ name: 'English' }, { name: 'Français' }, { name: 'Commentary' }],
        audioTrack: 0,
      })
      act(() => screen.getByRole('button', { name: 'Audio: English' }).focus())
      await user.keyboard('{Enter}{ArrowDown}')

      offerHlsTracks({ audio: [{ name: 'English' }, { name: 'Français' }], audioTrack: 0 })

      expect(screen.getByRole('menuitemradio', { name: 'Français' })).toHaveFocus()
    })

    it('shouldCloseThePickerWithoutChoosingOnEscapeAnOutsidePressOrItsChip', async () => {
      serveSession()
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      const video = await attachedVideo()
      offerHlsTracks({ audio: [{ name: 'English' }, { name: 'Français' }], audioTrack: 0 })
      const chip = screen.getByRole('button', { name: 'Audio: English' })

      await openPicker(user, chip)
      await user.keyboard('{ArrowDown}{Escape}')
      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
      expect(chip).toHaveFocus()

      await openPicker(user, chip)
      await user.click(video)
      expect(screen.queryByRole('menu')).not.toBeInTheDocument()

      await openPicker(user, chip)
      await user.click(chip)
      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
      expect(chip).toHaveAttribute('aria-expanded', 'false')
      expect(hls.audioTrack).toBe(0)
    })

    it('shouldCloseThePickerWhenTabMovesFocusOn', async () => {
      serveSession()
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      await attachedVideo()
      offerHlsTracks({ audio: [{ name: 'English' }, { name: 'Français' }], audioTrack: 0 })
      await openPicker(user, screen.getByRole('button', { name: 'Audio: English' }))

      await user.tab()

      expect(screen.getByRole('button', { name: 'Subtitles: Off' })).toHaveFocus()
      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    })

    it('shouldCloseThePickerWhenShiftTabReturnsFocusToItsChip', async () => {
      serveSession()
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      await attachedVideo()
      offerHlsTracks({ audio: [{ name: 'English' }, { name: 'Français' }], audioTrack: 0 })
      const chip = screen.getByRole('button', { name: 'Audio: English' })
      await openPicker(user, chip)

      await user.tab({ shift: true })

      expect(chip).toHaveFocus()
      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
      expect(chip).toHaveAttribute('aria-expanded', 'false')
    })

    it('shouldSwitchTheElementsOwnTracksFromThePickersOnTheNativePath', async () => {
      hls.supported = false
      serveSession()
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      const audio: FakeAudioTrack[] = [
        { label: 'English', language: 'en', enabled: true },
        { label: 'Commentary', language: 'en', enabled: false },
      ]
      const text: FakeTextTrack[] = [
        { kind: 'subtitles', label: 'English', language: 'en', mode: 'disabled' },
      ]
      giveElementTracks(renderedVideo(), { audio, text })
      await nativeVideo()

      await user.click(screen.getByRole('button', { name: 'Audio: English' }))
      await user.click(screen.getByRole('menuitemradio', { name: 'Commentary' }))
      await user.click(screen.getByRole('button', { name: 'Subtitles: Off' }))
      await user.click(screen.getByRole('menuitemradio', { name: 'English' }))

      expect(audio.map((track) => track.enabled)).toEqual([false, true])
      expect(text.map((track) => track.mode)).toEqual(['showing'])
      expect(screen.getByRole('button', { name: 'Audio: Commentary' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Subtitles: English' })).toBeInTheDocument()
    })

    it('shouldCloseAnOpenPickerWhenPlaybackFailsAndKeepItClosedAfterRetry', async () => {
      serveSession()
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      await attachedVideo()
      const tracks = { audio: [{ name: 'English' }, { name: 'Français' }], audioTrack: 0 }
      offerHlsTracks(tracks)
      await openPicker(user, screen.getByRole('button', { name: 'Audio: English' }))

      raiseHlsFatalError()

      expect(await screen.findByRole('alert')).toBeInTheDocument()
      expect(screen.queryByRole('menu')).not.toBeInTheDocument()

      await user.click(screen.getByRole('button', { name: 'Retry playback' }))
      await waitFor(() => expect(hls.loadSource).toHaveBeenCalledTimes(2))
      offerHlsTracks(tracks)

      expect(screen.getByRole('button', { name: 'Audio: English' })).toHaveAttribute(
        'aria-expanded',
        'false',
      )
      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    })

    it('shouldKeepAPickerClosedOnceItsChoicesGoAndReturn', async () => {
      serveSession()
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      await attachedVideo()
      const choices = { audio: [{ name: 'English' }, { name: 'Français' }], audioTrack: 0 }
      offerHlsTracks(choices)
      await openPicker(user, screen.getByRole('button', { name: 'Audio: English' }))

      offerHlsTracks({ audio: [{ name: 'English' }], audioTrack: 0 })
      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
      offerHlsTracks(choices)

      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Audio: English' })).toHaveAttribute(
        'aria-expanded',
        'false',
      )
    })

    it('shouldMoveFocusToTheChipWhenTheOpenPickerLosesItsChoices', async () => {
      serveSession()
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      await attachedVideo()
      offerHlsTracks({ audio: [{ name: 'English' }, { name: 'Français' }], audioTrack: 0 })
      await openPicker(user, audioChip())

      offerHlsTracks({ audio: [{ name: 'English' }], audioTrack: 0 })

      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
      expect(audioChip()).toHaveFocus()
    })

    // Each press takes the focus out of the menu to the page's body. A finger that presses and then
    // scrolls sends no mouse event, which would move the focus once more.
    it.each([
      {
        pressed: "the menu's name",
        press: (user: UserEvent) => user.click(screen.getByText('Audio')),
      },
      {
        pressed: 'outside the menu, with a finger',
        press: () => fireEvent.pointerDown(renderedVideo(), { pointerType: 'touch' }),
      },
    ])(
      'shouldLeaveFocusWhereAPressPutItWhenThePickerLosesItsChoices(pressed: $pressed)',
      async ({ press }) => {
        serveSession()
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        await attachedVideo()
        offerHlsTracks({ audio: [{ name: 'English' }, { name: 'Français' }], audioTrack: 0 })
        await openPicker(user, audioChip())
        await press(user)
        expect(document.body).toHaveFocus()

        offerHlsTracks({ audio: [{ name: 'English' }], audioTrack: 0 })

        expect(screen.queryByRole('menu')).not.toBeInTheDocument()
        expect(document.body).toHaveFocus()
      },
    )

    it('shouldEnterAndLeaveFullScreenOnThePlayer', async () => {
      serveSession()
      const exitFullscreen = vi.fn(() => Promise.resolve())
      Object.defineProperty(document, 'fullscreenEnabled', { configurable: true, value: true })
      Object.defineProperty(document, 'exitFullscreen', {
        configurable: true,
        value: exitFullscreen,
      })
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      const player = screen.getByRole('region', { name: 'Player' })
      const requestFullscreen = vi.fn(() => Promise.resolve())
      Object.defineProperty(player, 'requestFullscreen', { value: requestFullscreen })

      await user.click(screen.getByRole('button', { name: 'Full screen' }))
      expect(requestFullscreen).toHaveBeenCalledOnce()

      Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: player })
      fireEvent(document, new Event('fullscreenchange'))
      await user.click(screen.getByRole('button', { name: 'Exit full screen' }))
      expect(exitFullscreen).toHaveBeenCalledOnce()
    })

    it('shouldOfferNoFullScreenWhereTheBrowserCannotGiveIt', async () => {
      serveSession()
      Object.defineProperty(document, 'fullscreenEnabled', { configurable: true, value: false })
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      await attachedVideo()

      expect(screen.getByRole('region', { name: 'Player' })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Full screen' })).not.toBeInTheDocument()
    })

    it('shouldFadeTheControlsAfterThreeSecondsOfPlaybackUntilThePointerOrKeyboardWakesThem', async () => {
      serveSession()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await attachedVideo()
      const player = screen.getByRole('region', { name: 'Player' })
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      await act(() => video.play())

      await act(async () => vi.advanceTimersByTimeAsync(2_999))
      expect(player).not.toHaveAttribute('data-idle')
      await act(async () => vi.advanceTimersByTimeAsync(1))
      expect(player).toHaveAttribute('data-idle')

      fireEvent.pointerMove(document)
      expect(player).not.toHaveAttribute('data-idle')
      await act(async () => vi.advanceTimersByTimeAsync(3_000))
      expect(player).toHaveAttribute('data-idle')

      fireEvent.keyDown(document, { key: 'Shift' })
      expect(player).not.toHaveAttribute('data-idle')
    })

    it.each(['Mute', 'Back'])(
      'shouldWakeTheFadedControlsWhenFocusLandsOn%sWithoutAKeyPress',
      async (control) => {
        serveSession()
        renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
        const video = await attachedVideo()
        const player = screen.getByRole('region', { name: 'Player' })
        await playUntilFaded(video)
        expect(player).toHaveAttribute('data-idle')

        act(() => screen.getByRole('button', { name: control }).focus())

        expect(player).not.toHaveAttribute('data-idle')
      },
    )

    it('shouldFadeTheControlsAgainThreeSecondsAfterFocusLandsWhileFocusStaysOnThem', async () => {
      serveSession()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await attachedVideo()
      const player = screen.getByRole('region', { name: 'Player' })
      await playUntilFaded(video)
      const mute = screen.getByRole('button', { name: 'Mute' })

      act(() => mute.focus())
      await act(async () => vi.advanceTimersByTimeAsync(2_999))
      expect(player).not.toHaveAttribute('data-idle')
      await act(async () => vi.advanceTimersByTimeAsync(1))

      expect(player).toHaveAttribute('data-idle')
      expect(mute).toHaveFocus()
    })

    it('shouldRestartTheFadeWhenFocusMovesBetweenTheShownControls', async () => {
      serveSession()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await attachedVideo()
      const player = screen.getByRole('region', { name: 'Player' })
      await playUntilFaded(video)
      act(() => screen.getByRole('button', { name: 'Mute' }).focus())
      await act(async () => vi.advanceTimersByTimeAsync(2_000))

      act(() => screen.getByRole('button', { name: 'Back' }).focus())
      await act(async () => vi.advanceTimersByTimeAsync(2_999))
      expect(player).not.toHaveAttribute('data-idle')
      await act(async () => vi.advanceTimersByTimeAsync(1))

      expect(player).toHaveAttribute('data-idle')
    })

    it('shouldLeaveTheControlsFadedWhenFocusLandsOutsideThem', async () => {
      serveSession()
      renderWithProviders(
        <>
          <button type="button">Elsewhere</button>
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />
        </>,
      )
      const video = await attachedVideo()
      await playUntilFaded(video)

      act(() => screen.getByRole('button', { name: 'Elsewhere' }).focus())

      expect(screen.getByRole('region', { name: 'Player' })).toHaveAttribute('data-idle')
    })

    it('shouldKeepTheControlsWhilePausedOrWhileTheMouseRestsOnTheBar', async () => {
      serveSession()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await attachedVideo()
      const player = screen.getByRole('region', { name: 'Player' })
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      await act(async () => vi.advanceTimersByTimeAsync(10_000))
      expect(player).not.toHaveAttribute('data-idle')

      moveMouse(screen.getByRole('button', { name: 'Play' }), video)
      await act(() => video.play())
      await act(async () => vi.advanceTimersByTimeAsync(10_000))
      expect(player).not.toHaveAttribute('data-idle')

      moveMouse(video, screen.getByRole('button', { name: 'Pause' }))
      await act(async () => vi.advanceTimersByTimeAsync(3_000))
      expect(player).toHaveAttribute('data-idle')
    })

    it('shouldKeepTheControlsWhileTheMouseRestsOnBack', async () => {
      serveSession()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await attachedVideo()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      moveMouse(screen.getByRole('button', { name: 'Back' }), video)
      await act(() => video.play())

      await act(async () => vi.advanceTimersByTimeAsync(10_000))

      expect(screen.getByRole('region', { name: 'Player' })).not.toHaveAttribute('data-idle')
    })

    it('shouldKeepTheControlsWhileAPickerIsOpen', async () => {
      serveSession()
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      const video = await attachedVideo()
      const player = screen.getByRole('region', { name: 'Player' })
      offerHlsTracks({ audio: [{ name: 'English' }, { name: 'Français' }], audioTrack: 0 })
      const menu = await openPicker(user, screen.getByRole('button', { name: 'Audio: English' }))
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      moveMouse(video, menu)
      await act(() => video.play())

      await act(async () => vi.advanceTimersByTimeAsync(10_000))
      expect(player).not.toHaveAttribute('data-idle')

      fireEvent.keyDown(document, { key: 'Escape' })
      await act(async () => vi.advanceTimersByTimeAsync(3_000))
      expect(player).toHaveAttribute('data-idle')
    })

    it('shouldFadeTheControlsOnceTheOpenPickersChoicesAreGone', async () => {
      serveSession()
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      const video = await attachedVideo()
      const player = screen.getByRole('region', { name: 'Player' })
      offerHlsTracks({ audio: [{ name: 'English' }, { name: 'Français' }], audioTrack: 0 })
      const menu = await openPicker(user, screen.getByRole('button', { name: 'Audio: English' }))
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      moveMouse(video, menu)
      await act(() => video.play())

      offerHlsTracks({ audio: [{ name: 'English' }], audioTrack: 0 })
      await act(async () => vi.advanceTimersByTimeAsync(3_000))

      expect(player).toHaveAttribute('data-idle')
    })

    it('shouldLetTheTapThatWakesTheFadedControlsPressNothing', async () => {
      serveSession()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await attachedVideo()
      await playUntilFaded(video)
      const pause = screen.getByRole('button', { name: 'Pause' })

      tap(pause)
      expect(video.paused).toBe(false)
      expect(screen.getByRole('region', { name: 'Player' })).not.toHaveAttribute('data-idle')

      tap(pause)
      expect(video.paused).toBe(true)
    })

    it('shouldLetTheTapThatWakesTheFadedControlsMoveNoSlider', async () => {
      serveSession()
      layOutSeekTrack()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await seekableVideo(2000)
      await playUntilFaded(video)
      const seekTrack = screen
        .getByRole('slider', { name: 'Seek' })
        .closest('.mantine-Slider-trackContainer')
      assert(seekTrack)

      tap(video, { mouseTarget: seekTrack, clientX: 750 })
      await nextAnimationFrame()
      await act(async () => vi.advanceTimersByTimeAsync(0))

      expect(video.currentTime).toBe(0)
    })

    it('shouldPressOnTheNextTapWhenTheTouchThatWokeTheControlsMadeNoClick', async () => {
      serveSession()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await attachedVideo()
      await playUntilFaded(video)
      const pause = screen.getByRole('button', { name: 'Pause' })

      fireEvent.pointerDown(pause, { pointerType: 'touch' })
      fireEvent.pointerCancel(pause, { pointerType: 'touch' })
      tap(pause)

      expect(video.paused).toBe(true)
    })

    it('shouldPlayOnATapWhenTheControlsHaveBeenHeldPastThreeSeconds', async () => {
      serveSession()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await attachedVideo()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      await act(() => video.play())
      act(() => video.pause())

      await act(async () => vi.advanceTimersByTimeAsync(10_000))
      tap(screen.getByRole('button', { name: 'Play' }))

      expect(video.paused).toBe(false)
    })

    it('shouldChooseATrackOnATapWhenAPickerHasHeldTheControlsPastThreeSeconds', async () => {
      serveSession()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await attachedVideo()
      offerHlsTracks({ audio: [{ name: 'English' }, { name: 'Français' }], audioTrack: 0 })
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      tap(screen.getByRole('button', { name: 'Audio: English' }))
      await act(() => video.play())

      await act(async () => vi.advanceTimersByTimeAsync(10_000))
      tap(screen.getByRole('menuitemradio', { name: 'Français' }))

      expect(hls.audioTrack).toBe(1)
    })

    it('shouldFadeTheControlsWhileATouchRestsOnTheBar', async () => {
      serveSession()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await attachedVideo()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      await act(() => video.play())

      fireEvent.pointerMove(screen.getByRole('button', { name: 'Pause' }), { pointerType: 'touch' })
      await act(async () => vi.advanceTimersByTimeAsync(3_000))

      expect(screen.getByRole('region', { name: 'Player' })).toHaveAttribute('data-idle')
    })

    it('shouldFadeTheControlsOnceTheMouseLeavesTheBarAfterTheGlyphUnderItWasReplaced', async () => {
      serveSession()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await attachedVideo()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const playGlyph = screen.getByRole('button', { name: 'Play' }).querySelector('svg')
      assert(playGlyph)
      moveMouse(playGlyph, video)
      await act(() => video.play())
      expect(playGlyph.isConnected).toBe(false)

      moveMouse(video, playGlyph)
      await act(async () => vi.advanceTimersByTimeAsync(3_000))

      expect(screen.getByRole('region', { name: 'Player' })).toHaveAttribute('data-idle')
    })

    it('shouldFadeTheControlsOnceTheMouseLeavesTheWindowFromTheBar', async () => {
      serveSession()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await attachedVideo()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      moveMouse(screen.getByRole('button', { name: 'Play' }), video)
      await act(() => video.play())
      await act(async () => vi.advanceTimersByTimeAsync(3_000))

      fireEvent.pointerOut(screen.getByRole('button', { name: 'Pause' }), {
        pointerType: 'mouse',
        relatedTarget: null,
      })
      await act(async () => vi.advanceTimersByTimeAsync(3_000))

      expect(screen.getByRole('region', { name: 'Player' })).toHaveAttribute('data-idle')
    })

    it('shouldKeepBackOnScreenWhileAPlaybackFailureShows', async () => {
      serveSession()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await attachedVideo()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      await act(() => video.play())
      raiseHlsFatalError()

      await act(async () => vi.advanceTimersByTimeAsync(10_000))

      expect(screen.getByRole('alert')).toBeInTheDocument()

      expect(screen.getByRole('region', { name: 'Player' })).not.toHaveAttribute('data-idle')
      expect(screen.getByRole('button', { name: 'Back' })).toBeEnabled()
    })

    it('shouldShowTheBufferingRingWhileThePlayingVideoWaitsForData', async () => {
      serveSession()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await attachedVideo()
      setReadyState(video, HTMLMediaElement.HAVE_FUTURE_DATA)
      await act(() => video.play())
      expect(screen.queryByRole('progressbar', { name: 'Buffering' })).not.toBeInTheDocument()

      setReadyState(video, HTMLMediaElement.HAVE_CURRENT_DATA)
      fireEvent(video, new Event('waiting'))
      expect(screen.getByRole('progressbar', { name: 'Buffering' })).toBeInTheDocument()

      setReadyState(video, HTMLMediaElement.HAVE_ENOUGH_DATA)
      fireEvent(video, new Event('playing'))
      expect(screen.queryByRole('progressbar', { name: 'Buffering' })).not.toBeInTheDocument()

      setReadyState(video, HTMLMediaElement.HAVE_CURRENT_DATA)
      fireEvent(video, new Event('waiting'))
      act(() => video.pause())
      expect(screen.queryByRole('progressbar', { name: 'Buffering' })).not.toBeInTheDocument()
    })

    it('shouldShowTheVideoStoppedOnceAFailureReleasesTheStream', async () => {
      hls.supported = false
      serveSession()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await nativeVideo()
      await act(() => video.play())
      fireEvent(video, new Event('waiting'))
      expect(screen.getByRole('progressbar', { name: 'Buffering' })).toBeInTheDocument()

      fireEvent(video, new Event('error'))

      expect(await screen.findByRole('alert')).toBeInTheDocument()
      expect(screen.queryByRole('progressbar', { name: 'Buffering' })).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled()
    })

    it('shouldShowTheSkippedToPositionAsSoonAsTheSeekStarts', async () => {
      serveSession()
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      const video = await seekableVideo(2824)

      await user.click(screen.getByRole('button', { name: 'Forward 10 seconds' }))
      fireEvent(video, new Event('seeking'))

      expect(screen.getByText('0:10 / 47:04')).toBeInTheDocument()
    })

    it('shouldShowTheTimecodeAndTitleInTheTitleLine', async () => {
      serveSession()
      renderWithProviders(
        <Player
          playbackPlatform={withoutDecodingInfo}
          mediaFileId="abcd"
          title={{ heading: 'Northern Line', detail: 'S2 E5 — Breakage' }}
        />,
      )
      const video = await seekableVideo(2824)

      playheadAt(video, 1392)

      expect(screen.getByRole('heading', { level: 1, name: 'Northern Line' })).toBeInTheDocument()
      expect(screen.getByText(wholeText('S2 E5 — Breakage · 23:12 / 47:04'))).toBeInTheDocument()
    })

    it('shouldShowTheTimecodeAloneOnceTheDurationIsKnownWithoutATitle', async () => {
      serveSession()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await attachedVideo()
      expect(screen.queryByText(/ \/ /)).not.toBeInTheDocument()

      loadDuration(video, 2824)

      expect(screen.getByText('0:00 / 47:04')).toBeInTheDocument()
    })
  })

  describe('language switches', () => {
    const EPISODE = { kind: 'episode', id: 'e1' } as const
    const MOVIE = { kind: 'movie', id: 'm1' } as const

    // As the server keeps them: a stored subtitle mode becomes the title's own mode.
    function serveOverrides(modes: SubtitleModes = {}) {
      const inputs: SetLanguageOverrideInput[] = []
      let stored = modes
      server.use(
        graphql.mutation<SetLanguageOverrideMutation, SetLanguageOverrideMutationVariables>(
          'SetLanguageOverride',
          ({ variables: { input } }) => {
            inputs.push(input)
            stored = { ...stored, titleMode: input.subtitleMode ?? stored.titleMode }
            return HttpResponse.json({
              data: { setLanguageOverride: { item: null, userErrors: [] } },
            })
          },
        ),
        graphql.query<PlayerSubtitleModesQuery, PlayerSubtitleModesQueryVariables>(
          'PlayerSubtitleModes',
          ({ variables: { movie } }) =>
            HttpResponse.json({ data: subtitleModesAnswer(movie, stored) }),
        ),
      )
      return inputs
    }

    async function pickTrack(user: UserEvent, chip: RegExp, row: string) {
      const menu = await openPicker(user, screen.getByRole('button', { name: chip }))
      await user.click(within(menu).getByRole('menuitemradio', { name: row }))
    }

    it('shouldStoreTheAudioLanguageForThatEpisodeOnlyWhenTheViewerSwitchesAudio', async () => {
      serveSession()
      const inputs = serveOverrides()
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" mediaTitle={EPISODE} />,
      )
      await attachedVideo()
      offerHlsTracks({
        audio: [
          { name: 'English', lang: 'en' },
          { name: 'Français', lang: 'fre' },
        ],
        audioTrack: 0,
      })

      await pickTrack(user, /^Audio/, 'Français')

      expect(hls.audioTrack).toBe(1)
      await waitFor(() => expect(inputs).toEqual([{ itemId: 'e1', audioLanguage: 'FR' }]))
    })

    const FRENCH_BESIDE_ENGLISH = {
      audio: [
        { name: 'English', lang: 'en' },
        { name: 'Français', lang: 'fre' },
      ],
      audioTrack: 0,
    }

    it('shouldStartAnotherQualityInTheAudioLanguageThatPlaysWhileItsSwitchIsStillStoring', async () => {
      servePlaybackChoices()
      const requested = recordRequestedOptions()
      const stored = deferred()
      server.use(
        graphql.mutation('SetLanguageOverride', async () => {
          await stored.promise
          return HttpResponse.json({
            data: { setLanguageOverride: { item: null, userErrors: [] } },
          })
        }),
      )
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" mediaTitle={EPISODE} />,
      )
      await attachedVideo(choiceStreamUrl(1))
      offerHlsTracks(FRENCH_BESIDE_ENGLISH)
      await pickTrack(user, /^Audio/, 'Français')

      await pickQuality(user, '720p')

      await attachedVideo(choiceStreamUrl(2))
      expect(requested).toEqual([
        { quality: 'AUTO' },
        { quality: 'HIGH_720P', audioLanguage: 'FR' },
      ])
      stored.resolve()
    })

    it('shouldRetryAFailedQualityInTheAudioLanguageThatPlayedWhileItsSwitchIsStillStoring', async () => {
      servePlaybackChoices()
      const requested = recordRequestedOptions()
      const stored = deferred()
      server.use(
        graphql.mutation('SetLanguageOverride', async () => {
          await stored.promise
          return HttpResponse.json({
            data: { setLanguageOverride: { item: null, userErrors: [] } },
          })
        }),
      )
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" mediaTitle={EPISODE} />,
      )
      await attachedVideo(choiceStreamUrl(1))
      offerHlsTracks(FRENCH_BESIDE_ENGLISH)
      await pickTrack(user, /^Audio/, 'Français')
      await pickQuality(user, '720p')
      await attachedVideo(choiceStreamUrl(2))

      raiseHlsFatalError()
      await user.click(await screen.findByRole('button', { name: 'Retry playback' }))

      await attachedVideo(choiceStreamUrl(3))
      expect(requested).toEqual([
        { quality: 'AUTO' },
        { quality: 'HIGH_720P', audioLanguage: 'FR' },
        { quality: 'HIGH_720P', audioLanguage: 'FR' },
      ])
      stored.resolve()
    })

    it('shouldRestoreThePageInTheAudioLanguageTheViewerSwitchedToAfterPickingAQuality', async () => {
      servePlaybackChoices()
      const requested = recordRequestedOptions()
      serveOverrides()
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" mediaTitle={EPISODE} />,
      )
      await attachedVideo(choiceStreamUrl(1))
      offerHlsTracks(FRENCH_BESIDE_ENGLISH)
      await pickQuality(user, '720p')
      await attachedVideo(choiceStreamUrl(2))
      offerHlsTracks(FRENCH_BESIDE_ENGLISH)
      await pickTrack(user, /^Audio/, 'Français')

      hideThePage({ persisted: true })
      restoreThePage()

      await attachedVideo(choiceStreamUrl(3))
      expect(requested).toEqual([
        { quality: 'AUTO' },
        { quality: 'HIGH_720P', audioLanguage: 'EN' },
        { quality: 'HIGH_720P', audioLanguage: 'FR' },
      ])
    })

    it('shouldAskForNoAudioLanguageWhenTheNextMediaFileStarts', async () => {
      servePlaybackChoices()
      const requested = recordRequestedOptions()
      const { user } = renderWithProviders(<Harness />)
      await attachedVideo(choiceStreamUrl(1))
      offerHlsTracks(FRENCH_BESIDE_ENGLISH)
      await screen.findByRole('button', { name: /^Audio/ })

      await user.click(screen.getByRole('button', { name: 'Next' }))

      await attachedVideo(choiceStreamUrl(2))
      expect(requested).toEqual([{ quality: 'AUTO' }, { quality: 'AUTO' }])
    })

    it('shouldAskForNoAudioLanguageWhenTheStartPositionChanges', async () => {
      servePlaybackChoices()
      const requested = recordRequestedOptions()
      const { user } = renderWithProviders(<StartPositionHarness />)
      await attachedVideo(choiceStreamUrl(1))
      offerHlsTracks(FRENCH_BESIDE_ENGLISH)
      await screen.findByRole('button', { name: /^Audio/ })

      await user.click(screen.getByRole('button', { name: 'Start at 120' }))

      await attachedVideo(choiceStreamUrl(2))
      expect(requested).toEqual([{ quality: 'AUTO' }, { quality: 'AUTO' }])
    })

    it('shouldStoreTheAudioLanguageForTheMovieWhenTheViewerSwitchesAudio', async () => {
      serveSession()
      const inputs = serveOverrides()
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" mediaTitle={MOVIE} />,
      )
      await attachedVideo()
      offerHlsTracks({
        audio: [
          { name: 'English', lang: 'en' },
          { name: 'Português', lang: 'pt-BR' },
        ],
        audioTrack: 0,
      })

      await pickTrack(user, /^Audio/, 'Português')

      await waitFor(() => expect(inputs).toEqual([{ itemId: 'm1', audioLanguage: 'PT_BR' }]))
    })

    it('shouldStoreNothingForATrackThatNamesNoLanguage', async () => {
      serveSession()
      const inputs = serveOverrides()
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" mediaTitle={EPISODE} />,
      )
      await attachedVideo()
      offerHlsTracks({
        audio: [
          { name: 'English', lang: 'en' },
          { name: 'Mystery' },
          { name: 'Deutsch', lang: 'de' },
        ],
        audioTrack: 0,
      })

      await pickTrack(user, /^Audio/, 'Mystery')
      await pickTrack(user, /^Audio/, 'Deutsch')

      await waitFor(() => expect(inputs).toEqual([{ itemId: 'e1', audioLanguage: 'DE' }]))
    })

    it('shouldStoreSubtitlesAlwaysInTheirLanguageWhenTheViewerTurnsThemOn', async () => {
      serveSession()
      const inputs = serveOverrides()
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" mediaTitle={EPISODE} />,
      )
      await attachedVideo()
      offerHlsTracks({ subtitles: [{ name: 'English', lang: 'en' }] })

      await pickTrack(user, /^Subtitles/, 'English')

      await waitFor(() =>
        expect(inputs).toEqual([{ itemId: 'e1', subtitleLanguage: 'EN', subtitleMode: 'ALWAYS' }]),
      )
    })

    it('shouldStoreNothingWhenTheWiderModeCannotBeReadAsTheViewerTurnsSubtitlesOff', async () => {
      serveSession()
      const inputs = serveOverrides()
      server.use(graphql.query('PlayerSubtitleModes', () => networkFailure()))
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" mediaTitle={EPISODE} />,
      )
      await attachedVideo()
      offerHlsTracks({
        audio: [
          { name: 'English', lang: 'en' },
          { name: 'Deutsch', lang: 'de' },
        ],
        audioTrack: 0,
        subtitles: [{ name: 'English', lang: 'en' }],
      })

      await pickTrack(user, /^Subtitles/, 'English')
      await pickTrack(user, /^Subtitles/, 'Off')
      await pickTrack(user, /^Audio/, 'Deutsch')

      await waitFor(() =>
        expect(inputs).toEqual([
          { itemId: 'e1', subtitleLanguage: 'EN', subtitleMode: 'ALWAYS' },
          { itemId: 'e1', audioLanguage: 'DE' },
        ]),
      )
    })

    it('shouldStoreSwitchesInTheOrderTheViewerMadeThemWhenAnEarlierOneWaits', async () => {
      serveSession()
      const inputs = serveOverrides()
      const wider = deferred()
      server.use(
        graphql.query<PlayerSubtitleModesQuery>('PlayerSubtitleModes', async () => {
          await wider.promise
          return HttpResponse.json({ data: subtitleModesAnswer(false) })
        }),
      )
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" mediaTitle={EPISODE} />,
      )
      await attachedVideo()
      offerHlsTracks({ subtitles: [{ name: 'English', lang: 'en' }] })
      await pickTrack(user, /^Subtitles/, 'English')
      await waitFor(() => expect(inputs).toHaveLength(1))

      await pickTrack(user, /^Subtitles/, 'Off')
      await pickTrack(user, /^Subtitles/, 'English')
      wider.resolve()

      await waitFor(() =>
        expect(inputs).toEqual([
          { itemId: 'e1', subtitleLanguage: 'EN', subtitleMode: 'ALWAYS' },
          { itemId: 'e1', subtitleMode: 'FORCED' },
          { itemId: 'e1', subtitleLanguage: 'EN', subtitleMode: 'ALWAYS' },
        ]),
      )
    })

    async function playAcrossProfiles() {
      const audio = [
        { name: 'English', lang: 'en' },
        { name: 'Français', lang: 'fr' },
        { name: 'Deutsch', lang: 'de' },
      ]
      let reset: () => Promise<void>
      function ProfilePlayer() {
        const client = useApolloClient()
        const [profile, setProfile] = useState('first')
        useEffect(() => {
          reset = async () => {
            await client.resetStore()
            setProfile('second')
          }
        }, [client])
        return (
          <Player
            key={profile}
            playbackPlatform={withoutDecodingInfo}
            mediaFileId="abcd"
            mediaTitle={EPISODE}
          />
        )
      }
      const { user } = renderWithProviders(<ProfilePlayer />)
      await attachedVideo()
      offerHlsTracks({ audio, audioTrack: 0 })
      const nextProfile = async () => {
        const next = replacementStream(2)
        serveSession(next)
        await act(() => reset())
        await attachedVideo(next.streamUrl)
        expect(hls.destroy).toHaveBeenCalledOnce()
        offerHlsTracks({ audio, audioTrack: 1 })
      }
      return { user, nextProfile }
    }

    it('shouldDropASwitchStillWaitingWhenTheStoreResetsForAnotherProfile', async () => {
      serveSession()
      const inputs = serveOverrides()
      const first = deferred()
      server.use(
        graphql.mutation('SetLanguageOverride', async ({ variables }) => {
          inputs.push(variables.input as SetLanguageOverrideInput)
          if (inputs.length === 1) {
            await first.promise
          }
          return HttpResponse.json({
            data: { setLanguageOverride: { item: null, userErrors: [] } },
          })
        }),
      )
      const { user, nextProfile } = await playAcrossProfiles()

      await pickTrack(user, /^Audio/, 'Français')
      await waitFor(() => expect(inputs).toHaveLength(1))
      await pickTrack(user, /^Audio/, 'Deutsch')
      await nextProfile()
      first.resolve()
      await pickTrack(user, /^Audio/, 'English')

      await waitFor(() =>
        expect(inputs).toEqual([
          { itemId: 'e1', audioLanguage: 'FR' },
          { itemId: 'e1', audioLanguage: 'EN' },
        ]),
      )
    })

    it('shouldDropASwitchStillQueuedWhenTheStoreResetsAfterThePlayerCloses', async () => {
      serveSession()
      const inputs = serveOverrides()
      const first = deferred()
      server.use(
        graphql.mutation('SetLanguageOverride', async ({ variables }) => {
          inputs.push(variables.input as SetLanguageOverrideInput)
          if (inputs.length === 1) {
            await first.promise
          }
          return HttpResponse.json({
            data: { setLanguageOverride: { item: null, userErrors: [] } },
          })
        }),
      )
      let resetStore: (() => Promise<unknown>) | undefined
      let closePlayer: (() => void) | undefined
      function Playing() {
        const client = useApolloClient()
        const [open, setOpen] = useState(true)
        useEffect(() => {
          resetStore = () => client.resetStore()
          closePlayer = () => setOpen(false)
        }, [client])
        return open ? (
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" mediaTitle={EPISODE} />
        ) : null
      }
      const { user } = renderWithProviders(<Playing />)
      await attachedVideo()
      offerHlsTracks({
        audio: [
          { name: 'English', lang: 'en' },
          { name: 'Français', lang: 'fr' },
          { name: 'Deutsch', lang: 'de' },
        ],
        audioTrack: 0,
      })

      await pickTrack(user, /^Audio/, 'Français')
      await waitFor(() => expect(inputs).toHaveLength(1))
      await pickTrack(user, /^Audio/, 'Deutsch')
      act(() => closePlayer?.())
      await act(async () => {
        await resetStore?.()
      })
      const firstAnswered = answerDelivered('SetLanguageOverride')
      first.resolve()
      await firstAnswered
      // A queued switch that was not dropped is sent as soon as the first store settles.
      await new Promise((resolve) => setTimeout(resolve))

      expect(inputs).toEqual([{ itemId: 'e1', audioLanguage: 'FR' }])
    })

    it('shouldStoreTheNextProfilesSwitchWhenTheEarlierProfilesStoreStillWaits', async () => {
      serveSession()
      const inputs = serveOverrides()
      const first = deferred()
      server.use(
        graphql.mutation('SetLanguageOverride', async ({ variables }) => {
          inputs.push(variables.input as SetLanguageOverrideInput)
          if (inputs.length === 1) {
            await first.promise
          }
          return HttpResponse.json({
            data: { setLanguageOverride: { item: null, userErrors: [] } },
          })
        }),
      )
      const { user, nextProfile } = await playAcrossProfiles()

      await pickTrack(user, /^Audio/, 'Français')
      await waitFor(() => expect(inputs).toHaveLength(1))
      await nextProfile()
      await pickTrack(user, /^Audio/, 'Deutsch')

      await waitFor(() =>
        expect(inputs).toEqual([
          { itemId: 'e1', audioLanguage: 'FR' },
          { itemId: 'e1', audioLanguage: 'DE' },
        ]),
      )
      first.resolve()
    })

    it('shouldStoreSwitchesInOrderAcrossAPlayerThatClosesAndOpensAgain', async () => {
      serveSession()
      const inputs = serveOverrides()
      const first = deferred()
      server.use(
        graphql.mutation('SetLanguageOverride', async ({ variables }) => {
          inputs.push(variables.input as SetLanguageOverrideInput)
          if (inputs.length === 1) {
            await first.promise
          }
          return HttpResponse.json({
            data: { setLanguageOverride: { item: null, userErrors: [] } },
          })
        }),
      )
      let setOpen: ((open: boolean) => void) | undefined
      function Playing() {
        const [open, setPlaying] = useState(true)
        useEffect(() => {
          setOpen = setPlaying
        }, [])
        return open ? (
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" mediaTitle={EPISODE} />
        ) : null
      }
      const tracks = {
        audio: [
          { name: 'English', lang: 'en' },
          { name: 'Français', lang: 'fr' },
          { name: 'Deutsch', lang: 'de' },
          { name: 'Español', lang: 'es' },
        ],
        audioTrack: 0,
      }
      const { user } = renderWithProviders(<Playing />)
      await attachedVideo()
      offerHlsTracks(tracks)
      await pickTrack(user, /^Audio/, 'Français')
      await waitFor(() => expect(inputs).toHaveLength(1))
      await pickTrack(user, /^Audio/, 'Deutsch')

      act(() => setOpen?.(false))
      act(() => setOpen?.(true))
      await waitFor(() => expect(hls.loadSource).toHaveBeenCalledTimes(2))
      offerHlsTracks(tracks)
      await pickTrack(user, /^Audio/, 'Español')
      first.resolve()

      await waitFor(() =>
        expect(inputs).toEqual([
          { itemId: 'e1', audioLanguage: 'FR' },
          { itemId: 'e1', audioLanguage: 'DE' },
          { itemId: 'e1', audioLanguage: 'ES' },
        ]),
      )
    })

    const COMMENTARY_IN_JAPANESE = {
      position: 2,
      name: 'Commentary',
      language: 'ja',
      mediaEndSeconds: 600,
    }
    // The stream session that a switch to the commentary starts plays it as its default rendition.
    const COMMENTARY_BESIDE_ENGLISH_AND_FRENCH = {
      audio: [...FRENCH_BESIDE_ENGLISH.audio, { name: 'Commentary', lang: 'ja' }],
      audioTrack: 2,
    }

    async function playBesideTheCommentary({
      next,
      switchAnswered,
    }: {
      next: ReturnType<typeof chosenAudio>
      switchAnswered?: Promise<void>
    }) {
      serveSession({ ...SESSION, replacementAudioTracks: [COMMENTARY_IN_JAPANESE] })
      const inputs = serveOverrides()
      const commentary = fileSwitch({ id: 'playback-sess-1', from: SESSION.id, to: 1, position: 2 })
      const replies = [
        commentary,
        {
          playbackSession: { ...commentary.playbackSession, audioSelection: next },
          userErrors: [],
        },
      ]
      const switches = serveAudioTrackSwitch({
        answered: switchAnswered,
        answer: () => replies.shift() ?? expect.fail('Unexpected audio switch'),
      })
      const rendered = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" mediaTitle={EPISODE} />,
      )
      await attachedVideo()
      offerHlsTracks(FRENCH_BESIDE_ENGLISH)
      return { ...rendered, inputs, switches }
    }

    it('shouldStoreTheFinalAudioWhenThePlayerReappliesARenditionAfterTheReplacementFrame', async () => {
      const answered = deferred()
      const { user, inputs, switches } = await playBesideTheCommentary({
        next: chosenAudio({ position: 1, renditionName: 'Français' }),
        switchAnswered: answered.promise,
      })
      await pickTrack(user, /^Audio/, 'Commentary')
      await waitFor(() => expect(switches).toHaveLength(1))
      await pickTrack(user, /^Audio/, 'Français')
      expect(hls.audioTrack).toBe(1)

      answered.resolve()
      const video = await attachedVideo(replacementStream(1).streamUrl)
      offerHlsTracks(COMMENTARY_BESIDE_ENGLISH_AND_FRENCH)

      expect(hls.audioTrack).toBe(2)
      expect(screen.getByRole('button', { name: 'Audio: Commentary' })).toBeInTheDocument()
      loadFirstFrame(video)

      await screen.findByRole('button', { name: 'Audio: Français' })
      await waitFor(() =>
        expect(inputs).toEqual([
          { itemId: 'e1', audioLanguage: 'JA' },
          { itemId: 'e1', audioLanguage: 'FR' },
        ]),
      )
    })

    it('shouldStoreARenditionPickedBeforeTheReplacementsFirstFrameAfterTheReplacementAudioTrack', async () => {
      const { user, inputs } = await playBesideTheCommentary({
        next: chosenAudio({ position: 0, renditionName: 'English' }),
      })
      await pickTrack(user, /^Audio/, 'Commentary')
      const video = await attachedVideo(replacementStream(1).streamUrl)
      offerHlsTracks(COMMENTARY_BESIDE_ENGLISH_AND_FRENCH)

      await pickTrack(user, /^Audio/, 'English')
      loadFirstFrame(video)

      expect(hls.audioTrack).toBe(0)
      await waitFor(() =>
        expect(inputs).toEqual([
          { itemId: 'e1', audioLanguage: 'JA' },
          { itemId: 'e1', audioLanguage: 'EN' },
        ]),
      )
    })

    it('shouldKeepPlayingTheSwitchedTrackWhenTheServerCannotStoreIt', async () => {
      serveSession()
      serveOverrides()
      let attempts = 0
      server.use(
        graphql.mutation('SetLanguageOverride', () => {
          attempts++
          return networkFailure()
        }),
      )
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" mediaTitle={EPISODE} />,
      )
      await attachedVideo()
      offerHlsTracks({
        audio: [
          { name: 'English', lang: 'en' },
          { name: 'Français', lang: 'fr' },
        ],
        audioTrack: 0,
      })

      await pickTrack(user, /^Audio/, 'Français')

      await waitFor(() => expect(attempts).toBe(1))
      expect(hls.audioTrack).toBe(1)
      expect(screen.getByRole('button', { name: 'Audio: Français' })).toBeInTheDocument()
      expect(screen.queryByRole('alert')).toBeNull()
    })

    it.each<{ title: typeof EPISODE | typeof MOVIE; modes: SubtitleModes; stored: SubtitleMode }>([
      { title: EPISODE, modes: { seasonMode: 'FORCED' }, stored: 'FORCED' },
      { title: EPISODE, modes: { seasonMode: 'OFF' }, stored: 'OFF' },
      { title: MOVIE, modes: { seasonMode: 'OFF', profileMode: 'FORCED' }, stored: 'FORCED' },
      { title: MOVIE, modes: { profileMode: 'OFF' }, stored: 'OFF' },
      { title: EPISODE, modes: { titleMode: 'ALWAYS', seasonMode: 'FORCED' }, stored: 'FORCED' },
      { title: EPISODE, modes: { titleMode: 'OFF', seasonMode: 'OFF' }, stored: 'OFF' },
      { title: EPISODE, modes: { seasonMode: 'ALWAYS' }, stored: 'FORCED' },
      { title: MOVIE, modes: { profileMode: 'ALWAYS' }, stored: 'FORCED' },
    ])(
      'shouldStoreTheWiderLevelsOffOrElseForcedWhenTheViewerTurnsSubtitlesOff $title.kind $stored',
      async ({ title, modes, stored }) => {
        serveSession()
        const inputs = serveOverrides(modes)
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" mediaTitle={title} />,
        )
        await attachedVideo()
        offerHlsTracks({ subtitles: [{ name: 'English', lang: 'en' }] })
        await pickTrack(user, /^Subtitles/, 'English')

        await pickTrack(user, /^Subtitles/, 'Off')

        expect(hls.subtitleTrack).toBe(-1)
        await waitFor(() =>
          expect(inputs).toEqual([
            { itemId: title.id, subtitleLanguage: 'EN', subtitleMode: 'ALWAYS' },
            { itemId: title.id, subtitleMode: stored },
          ]),
        )
      },
    )

    const TITLES_OWN_OFF = [
      { title: EPISODE, modes: { titleMode: 'OFF', seasonMode: 'FORCED' } },
      { title: MOVIE, modes: { titleMode: 'OFF', profileMode: 'ALWAYS' } },
    ] satisfies { title: typeof EPISODE | typeof MOVIE; modes: SubtitleModes }[]

    async function playTitleWithAudioInTwoLanguages(
      title: typeof EPISODE | typeof MOVIE,
      modes: SubtitleModes,
    ) {
      serveSession()
      const inputs = serveOverrides(modes)
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" mediaTitle={title} />,
      )
      await attachedVideo()
      offerHlsTracks({
        audio: [
          { name: 'English', lang: 'en' },
          { name: 'Deutsch', lang: 'de' },
        ],
        audioTrack: 0,
        subtitles: [{ name: 'English', lang: 'en' }],
      })
      return { user, inputs }
    }

    it.each(TITLES_OWN_OFF)(
      'shouldKeepTheTitlesOwnOffWhenTheViewerTurnsSubtitlesOff $title.kind',
      async ({ title, modes }) => {
        const { user, inputs } = await playTitleWithAudioInTwoLanguages(title, modes)

        await pickTrack(user, /^Subtitles/, 'Off')
        await pickTrack(user, /^Audio/, 'Deutsch')

        expect(hls.subtitleTrack).toBe(-1)
        await waitFor(() => expect(inputs).toEqual([{ itemId: title.id, audioLanguage: 'DE' }]))
      },
    )

    it.each(TITLES_OWN_OFF)(
      'shouldStoreForcedWhenTheViewerTurnsOffASubtitleTheyTurnedOnOverTheTitlesOwnOff $title.kind',
      async ({ title, modes }) => {
        const { user, inputs } = await playTitleWithAudioInTwoLanguages(title, modes)
        await pickTrack(user, /^Subtitles/, 'English')

        await pickTrack(user, /^Subtitles/, 'Off')
        await pickTrack(user, /^Audio/, 'Deutsch')

        expect(hls.subtitleTrack).toBe(-1)
        await waitFor(() =>
          expect(inputs).toEqual([
            { itemId: title.id, subtitleLanguage: 'EN', subtitleMode: 'ALWAYS' },
            { itemId: title.id, subtitleMode: 'FORCED' },
            { itemId: title.id, audioLanguage: 'DE' },
          ]),
        )
      },
    )

    describe('subtitle renditions', () => {
      const AUDIO_IN_TWO_LANGUAGES: FakeHlsTrack[] = [
        { name: 'English', lang: 'en' },
        { name: 'Français', lang: 'fr' },
      ]
      const ENGLISH: FakeHlsTrack = { name: 'English', lang: 'en' }
      const ENGLISH_FORCED: FakeHlsTrack = { name: 'English Forced', lang: 'eng', forced: true }
      const FRENCH_FORCED: FakeHlsTrack = { name: 'French Forced', lang: 'fr-FR', forced: true }
      const RENDITIONS = [ENGLISH, ENGLISH_FORCED, FRENCH_FORCED]

      // As hls.js lists a stream's renditions, with English audio playing. hls.js turns on a
      // rendition by itself at `turnedOn`, as it does one that carries DEFAULT=YES.
      function offerRenditions({
        subtitles = RENDITIONS,
        turnedOn = -1,
      }: { subtitles?: FakeHlsTrack[]; turnedOn?: number } = {}) {
        offerHlsTracks({
          audio: AUDIO_IN_TWO_LANGUAGES,
          audioTrack: 0,
          subtitles,
          subtitleTrack: turnedOn,
        })
      }

      // The NAME of the rendition whose cues show; none while every rendition is off.
      function shownRendition(): string | undefined {
        return hls.subtitleTracks[hls.subtitleTrack]?.name
      }

      async function playEpisodeIn({
        streamSession = SESSION,
        ...modes
      }: SubtitleModes & { streamSession?: StreamSessionFields }) {
        serveSession(streamSession)
        const inputs = serveOverrides(modes)
        const rendered = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" mediaTitle={EPISODE} />,
        )
        const video = await attachedVideo()
        offerRenditions()
        return { ...rendered, inputs, video }
      }

      it.each<{ title: typeof EPISODE | typeof MOVIE; modes: SubtitleModes }>([
        { title: EPISODE, modes: { titleMode: 'FORCED' } },
        { title: EPISODE, modes: { seasonMode: 'ALWAYS' } },
        { title: MOVIE, modes: { profileMode: 'ALWAYS' } },
      ])(
        'shouldShowTheForcedRenditionInTheAudiosLanguageWhenTheStreamStarts $title.kind $modes',
        async ({ title, modes }) => {
          serveSession()
          serveOverrides(modes)
          renderWithProviders(
            <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" mediaTitle={title} />,
          )
          await attachedVideo()

          offerRenditions({ turnedOn: 0 })

          await waitFor(() => expect(shownRendition()).toBe('English Forced'))
          expect(screen.getByRole('button', { name: 'Subtitles: Off' })).toBeInTheDocument()
        },
      )

      it('shouldShowNoForcedRenditionUnderTheModeOffBeforeOrAfterAnAudioSwitch', async () => {
        serveSession()
        const inputs = serveOverrides({ seasonMode: 'OFF' })
        const modesRead = answerDelivered('PlayerSubtitleModes')
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" mediaTitle={EPISODE} />,
        )
        await attachedVideo()
        await modesRead
        offerRenditions()

        await pickTrack(user, /^Audio/, 'Français')

        await waitFor(() => expect(inputs).toEqual([{ itemId: 'e1', audioLanguage: 'FR' }]))
        expect(shownRendition()).toBeUndefined()
      })

      it('shouldMoveTheForcedRenditionToTheNewAudioLanguageAfterAnAudioSwitch', async () => {
        const { user } = await playEpisodeIn({ titleMode: 'FORCED' })
        await waitFor(() => expect(shownRendition()).toBe('English Forced'))

        await pickTrack(user, /^Audio/, 'Français')

        await waitFor(() => expect(shownRendition()).toBe('French Forced'))
        expect(screen.getByRole('button', { name: 'Subtitles: Off' })).toBeInTheDocument()
      })

      describe('when the chosen audio needs a new stream session', () => {
        const streamSession = {
          ...SESSION,
          replacementAudioTracks: [
            COMMENTARY_IN_JAPANESE,
            { position: 3, name: 'French commentary', language: 'fr', mediaEndSeconds: 600 },
          ],
        }
        const playingEnglish = readyPlaybackSession({ streamSession })
        const kept = () => ({ playbackSession: playingEnglish, userErrors: [] })

        async function playWithForcedEnglish() {
          const { user, video } = await playEpisodeIn({ titleMode: 'FORCED', streamSession })
          loadMetadata(video)
          loadFirstFrame(video)
          await waitFor(() => expect(shownRendition()).toBe('English Forced'))
          return user
        }

        it('shouldKeepTheForcedRenditionWhenTheServerRefusesTheAudioSwitch', async () => {
          serveAudioTrackSwitch({
            answer: () => ({
              playbackSession: playingEnglish,
              userErrors: [
                { __typename: 'TranscodeCapacityUnavailableError', message: CAPACITY_REFUSAL },
              ],
            }),
          })
          const user = await playWithForcedEnglish()

          await pickTrack(user, /^Audio/, 'French commentary')

          await waitFor(() => expectCaution(audioChip(), CAPACITY_REFUSAL))
          expect(shownRendition()).toBe('English Forced')
        })

        it('shouldKeepTheForcedRenditionWhenTheServerKeepsTheStreamSession', async () => {
          serveAudioTrackSwitch({ answer: kept })
          const user = await playWithForcedEnglish()
          const delivered = answerDelivered('SwitchPlaybackAudioTrack')

          await pickTrack(user, /^Audio/, 'French commentary')
          await act(() => delivered)

          expect(shownRendition()).toBe('English Forced')
        })

        it('shouldKeepTheForcedRenditionWhenTheAudioSwitchTimesOutAndTheStatusShowsNoChange', async () => {
          server.use(
            graphql.mutation('SwitchPlaybackAudioTrack', () => new Promise(() => undefined)),
            graphql.query('PlaybackSession', () =>
              HttpResponse.json({ data: { playbackSession: playingEnglish } }),
            ),
          )
          const user = await playWithForcedEnglish()
          const statusRead = answerDelivered('PlaybackSession')
          vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout'] })

          await pickTrack(user, /^Audio/, 'French commentary')
          expect(shownRendition()).toBe('English Forced')
          await act(() => vi.advanceTimersByTimeAsync(PLAYBACK_START_TIMEOUT_MS))
          await statusRead
          await act(() => vi.advanceTimersByTimeAsync(PLAYBACK_START_TIMEOUT_MS))
          vi.useRealTimers()

          await waitFor(() => expectCaution(audioChip(), AUDIO_SWITCH_LOST))
          expect(shownRendition()).toBe('English Forced')
        })

        it('shouldKeepTheForcedRenditionWhenAnotherAudioPickWaitsForTheFirstSwitch', async () => {
          const answered = deferred()
          const switches = serveAudioTrackSwitch({ answer: kept, answered: answered.promise })
          const requestedPositions = () => switches.map(({ selection }) => selection.position)
          const user = await playWithForcedEnglish()
          await pickTrack(user, /^Audio/, 'Commentary')
          await waitFor(() => expect(switches).toHaveLength(1))
          const delivered = answerDelivered('SwitchPlaybackAudioTrack')

          await pickTrack(user, /^Audio/, 'French commentary')
          expect(requestedPositions()).toEqual([2])
          expect(shownRendition()).toBe('English Forced')
          answered.resolve()
          await act(() => delivered)

          await waitFor(() => expect(requestedPositions()).toEqual([2, 3]))
          expect(shownRendition()).toBe('English Forced')
        })
      })

      it('shouldKeepTheFullSubtitleTheViewerPickedOnAcrossAnAudioSwitch', async () => {
        const { user, inputs } = await playEpisodeIn({ titleMode: 'FORCED' })
        await pickTrack(user, /^Subtitles/, 'English')

        await pickTrack(user, /^Audio/, 'Français')

        await waitFor(() =>
          expect(inputs).toEqual([
            { itemId: 'e1', subtitleLanguage: 'EN', subtitleMode: 'ALWAYS' },
            { itemId: 'e1', audioLanguage: 'FR' },
          ]),
        )
        expect(shownRendition()).toBe('English')
        expect(screen.getByRole('button', { name: 'Subtitles: English' })).toBeInTheDocument()
      })

      it('shouldMarkOffInThePickerWhileOnlyAForcedRenditionShows', async () => {
        const { user } = await playEpisodeIn({ titleMode: 'FORCED' })
        await waitFor(() => expect(shownRendition()).toBe('English Forced'))
        const chip = screen.getByRole('button', { name: 'Subtitles: Off' })
        expect(within(chip).queryByTestId('active-track')).not.toBeInTheDocument()

        const menu = await openPicker(user, chip)

        expect(
          within(menu)
            .getAllByRole('menuitemradio')
            .map((row) => row.textContent),
        ).toEqual(['Off', 'English', 'English Forced', 'French Forced'])
        expect(within(menu).getByRole('menuitemradio', { checked: true })).toHaveTextContent('Off')
      })

      it('shouldHideTheFullSubtitleAndShowTheForcedRenditionWhenTheViewerPicksOff', async () => {
        const { user } = await playEpisodeIn({ titleMode: 'FORCED' })
        await pickTrack(user, /^Subtitles/, 'English')
        expect(shownRendition()).toBe('English')
        expect(screen.getByRole('button', { name: 'Subtitles: English' })).toBeInTheDocument()

        await pickTrack(user, /^Subtitles/, 'Off')

        await waitFor(() => expect(shownRendition()).toBe('English Forced'))
        expect(screen.getByRole('button', { name: 'Subtitles: Off' })).toBeInTheDocument()
      })

      it('shouldStoreOffWhenTheViewerPicksOffWhileOnlyAForcedRenditionShows', async () => {
        const { user, inputs } = await playEpisodeIn({ seasonMode: 'ALWAYS' })
        await waitFor(() => expect(shownRendition()).toBe('English Forced'))

        await pickTrack(user, /^Subtitles/, 'Off')

        await waitFor(() => expect(inputs).toEqual([{ itemId: 'e1', subtitleMode: 'FORCED' }]))
        expect(shownRendition()).toBe('English Forced')
      })

      it('shouldStoreNothingMoreWhenTheViewerPicksTheSubtitleChoiceInUseAgain', async () => {
        const { user, inputs } = await playEpisodeIn({ seasonMode: 'ALWAYS' })
        await pickTrack(user, /^Subtitles/, 'English')
        await pickTrack(user, /^Subtitles/, 'English')
        await pickTrack(user, /^Subtitles/, 'Off')

        await pickTrack(user, /^Subtitles/, 'Off')

        await waitFor(() =>
          expect(inputs).toEqual([
            { itemId: 'e1', subtitleLanguage: 'EN', subtitleMode: 'ALWAYS' },
            { itemId: 'e1', subtitleMode: 'FORCED' },
          ]),
        )
        expect(shownRendition()).toBe('English Forced')
      })

      it('shouldStoreNothingWhileTheForcedRuleTurnsForcedRenditionsOnAndOff', async () => {
        const { user, inputs } = await playEpisodeIn({ titleMode: 'FORCED' })
        await waitFor(() => expect(shownRendition()).toBe('English Forced'))

        await pickTrack(user, /^Audio/, 'Français')

        await waitFor(() => expect(shownRendition()).toBe('French Forced'))
        await waitFor(() => expect(inputs).toEqual([{ itemId: 'e1', audioLanguage: 'FR' }]))
      })

      it('shouldStoreForcedEvenUnderAWiderOffWhenTheViewerPicksTheForcedRenditionInTheAudiosLanguage', async () => {
        serveSession()
        const inputs = serveOverrides({ seasonMode: 'OFF' })
        const modesRead = answerDelivered('PlayerSubtitleModes')
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" mediaTitle={EPISODE} />,
        )
        await attachedVideo()
        await modesRead
        offerRenditions()

        await pickTrack(user, /^Subtitles/, 'English Forced')

        await waitFor(() => expect(inputs).toEqual([{ itemId: 'e1', subtitleMode: 'FORCED' }]))
        expect(shownRendition()).toBe('English Forced')
      })

      it('shouldStoreForcedOverTheFullSubtitleStoredBeforeWhenTheViewerPicksTheForcedRenditionInTheAudiosLanguage', async () => {
        const { user, inputs } = await playEpisodeIn({ seasonMode: 'ALWAYS' })
        await pickTrack(user, /^Subtitles/, 'English')

        await pickTrack(user, /^Subtitles/, 'English Forced')

        await waitFor(() =>
          expect(inputs).toEqual([
            { itemId: 'e1', subtitleLanguage: 'EN', subtitleMode: 'ALWAYS' },
            { itemId: 'e1', subtitleMode: 'FORCED' },
          ]),
        )
      })

      it('shouldKeepAForcedRenditionInAnotherLanguageThanTheAudioAndStoreNothingForIt', async () => {
        const { user, inputs } = await playEpisodeIn({ titleMode: 'FORCED' })
        await waitFor(() => expect(shownRendition()).toBe('English Forced'))

        await pickTrack(user, /^Subtitles/, 'French Forced')
        await pickTrack(user, /^Audio/, 'Français')
        await pickTrack(user, /^Audio/, 'English')

        await waitFor(() =>
          expect(inputs).toEqual([
            { itemId: 'e1', audioLanguage: 'FR' },
            { itemId: 'e1', audioLanguage: 'EN' },
          ]),
        )
        expect(shownRendition()).toBe('French Forced')
        expect(screen.getByRole('button', { name: 'Subtitles: French Forced' })).toBeInTheDocument()
      })

      it('shouldStoreForcedWhenTheViewerPicksTheForcedRenditionAgainAfterSwitchingToItsAudiosLanguage', async () => {
        const { user, inputs } = await playEpisodeIn({ seasonMode: 'OFF' })
        await pickTrack(user, /^Subtitles/, 'French Forced')
        await pickTrack(user, /^Audio/, 'Français')

        await pickTrack(user, /^Subtitles/, 'French Forced')

        await waitFor(() =>
          expect(inputs).toEqual([
            { itemId: 'e1', audioLanguage: 'FR' },
            { itemId: 'e1', subtitleMode: 'FORCED' },
          ]),
        )
      })

      it('shouldStoreForcedOnceWhenTheViewerPicksTheForcedRenditionInTheAudiosLanguageAgain', async () => {
        const { user, inputs } = await playEpisodeIn({ seasonMode: 'OFF' })
        await pickTrack(user, /^Subtitles/, 'English Forced')
        await pickTrack(user, /^Subtitles/, 'English Forced')

        await pickTrack(user, /^Audio/, 'Français')

        await waitFor(() =>
          expect(inputs).toEqual([
            { itemId: 'e1', subtitleMode: 'FORCED' },
            { itemId: 'e1', audioLanguage: 'FR' },
          ]),
        )
      })

      it('shouldStoreForcedOnceWhenTheViewerPicksTheForcedRenditionAgainAfterAQualityChangeTagsTheSameAudioAnotherWay', async () => {
        servePlaybackChoices()
        const inputs = serveOverrides({ titleMode: 'OFF' })
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" mediaTitle={EPISODE} />,
        )
        await showingVideo(choiceStreamUrl(1))
        offerRenditions()
        await pickTrack(user, /^Subtitles/, 'English Forced')
        await pickQuality(user, '720p')
        await showingVideo(choiceStreamUrl(2))
        offerHlsTracks({
          audio: [{ name: 'English', lang: 'eng' }],
          audioTrack: 0,
          subtitles: RENDITIONS,
        })

        await pickTrack(user, /^Subtitles/, 'English Forced')
        await pickTrack(user, /^Subtitles/, 'English')

        await waitFor(() =>
          expect(inputs).toEqual([
            { itemId: 'e1', subtitleMode: 'FORCED' },
            { itemId: 'e1', subtitleLanguage: 'EN', subtitleMode: 'ALWAYS' },
          ]),
        )
      })

      it('shouldStartNoNewStreamSessionWhenTheViewerTurnsSubtitlesOnAndOff', async () => {
        const log = servePlaybackChoices()
        serveOverrides({ titleMode: 'FORCED' })
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" mediaTitle={EPISODE} />,
        )
        await showingVideo(choiceStreamUrl(1))
        offerRenditions()

        await pickTrack(user, /^Subtitles/, 'English')
        await pickTrack(user, /^Subtitles/, 'Off')

        await waitFor(() => expect(shownRendition()).toBe('English Forced'))
        expect(log).toEqual(['create AUTO'])
        expect(hls.loadSource).toHaveBeenCalledOnce()
      })

      async function playOriginalThatTheServerReplaces(
        replacement: StreamSessionFields = replacementStream(1),
      ) {
        servePlaybackChoices()
        replaceTheRefusedStream(ORIGINAL_CHANGED_TO_AUTO, replacement)
        serveOverrides({ titleMode: 'FORCED' })
        const rendered = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" mediaTitle={EPISODE} />,
        )
        await showingVideo(choiceStreamUrl(1))
        await pickQuality(rendered.user, 'Original')
        await showingVideo(choiceStreamUrl(2))
        offerRenditions()
        return rendered
      }

      async function replaceTheStreamSession() {
        refuseTheStreamsFormat()
        await showingVideo(replacementStream(1).streamUrl)
        offerRenditions({ subtitles: [FRENCH_FORCED, ENGLISH_FORCED, ENGLISH], turnedOn: 0 })
      }

      it('shouldTurnOnTheFullSubtitleTheViewerPickedInTheStreamSessionThatReplacesARefusedOne', async () => {
        const { user } = await playOriginalThatTheServerReplaces()
        await pickTrack(user, /^Subtitles/, 'English')

        await replaceTheStreamSession()

        await waitFor(() => expect(shownRendition()).toBe('English'))
        expect(screen.getByRole('button', { name: 'Subtitles: English' })).toBeInTheDocument()
      })

      it('shouldKeepFullSubtitlesOffInTheStreamSessionThatReplacesARefusedOne', async () => {
        const { user } = await playOriginalThatTheServerReplaces()
        await pickTrack(user, /^Subtitles/, 'English')
        await pickTrack(user, /^Subtitles/, 'Off')

        await replaceTheStreamSession()

        await waitFor(() => expect(shownRendition()).toBe('English Forced'))
        expect(screen.getByRole('button', { name: 'Subtitles: Off' })).toBeInTheDocument()
      })

      it('shouldTurnOnTheFullSubtitleTheViewerPickedInThePlaybackOfAnotherQuality', async () => {
        servePlaybackChoices()
        serveOverrides({ titleMode: 'FORCED' })
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" mediaTitle={EPISODE} />,
        )
        await showingVideo(choiceStreamUrl(1))
        offerRenditions()
        await pickTrack(user, /^Subtitles/, 'English')

        await pickQuality(user, '720p')
        await showingVideo(choiceStreamUrl(2))
        offerRenditions({ subtitles: [ENGLISH_FORCED, ENGLISH, FRENCH_FORCED] })

        await waitFor(() => expect(shownRendition()).toBe('English'))
      })

      // As the server names the full rendition that its subtitle mode and language start.
      const STARTS_ENGLISH = { name: 'English', language: 'en' }

      async function playEpisodeThatStartsEnglish() {
        serveSession({ ...SESSION, startingSubtitleRendition: STARTS_ENGLISH })
        const inputs = serveOverrides({ seasonMode: 'ALWAYS' })
        const rendered = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" mediaTitle={EPISODE} />,
        )
        await attachedVideo()
        offerRenditions()
        await waitFor(() => expect(shownRendition()).toBe('English'))
        return { ...rendered, inputs }
      }

      it('shouldShowTheRenditionTheStreamSessionStartsWithAndMarkIt', async () => {
        const { user } = await playEpisodeThatStartsEnglish()

        const menu = await openPicker(
          user,
          screen.getByRole('button', { name: 'Subtitles: English' }),
        )

        expect(within(menu).getByRole('menuitemradio', { checked: true })).toHaveTextContent(
          'English',
        )
      })

      it('shouldShowTheStartingRenditionWhenItsNameIsItsLanguageCode', async () => {
        serveSession({ ...SESSION, startingSubtitleRendition: { name: 'en', language: 'en' } })
        serveOverrides({ seasonMode: 'ALWAYS' })
        renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" mediaTitle={EPISODE} />,
        )
        await attachedVideo()

        offerRenditions({ subtitles: [{ name: 'en', lang: 'en' }, ENGLISH_FORCED, FRENCH_FORCED] })

        await waitFor(() => expect(shownRendition()).toBe('en'))
        expect(screen.getByRole('button', { name: 'Subtitles: English' })).toBeInTheDocument()
      })

      it('shouldStoreNothingWhenTheViewerPicksTheRenditionTheStreamSessionStartedWith', async () => {
        const { user, inputs } = await playEpisodeThatStartsEnglish()

        await pickTrack(user, /^Subtitles/, 'English')
        await pickTrack(user, /^Audio/, 'Français')

        await waitFor(() => expect(inputs).toEqual([{ itemId: 'e1', audioLanguage: 'FR' }]))
        expect(shownRendition()).toBe('English')
      })

      it('shouldStoreNothingWhenTheViewerPicksTheForcedRenditionTheStreamSessionStartedWith', async () => {
        serveSession({
          ...SESSION,
          startingSubtitleRendition: { name: 'English Forced', language: 'eng' },
        })
        const inputs = serveOverrides({ seasonMode: 'FORCED' })
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" mediaTitle={EPISODE} />,
        )
        await attachedVideo()
        offerRenditions()
        await waitFor(() =>
          expect(
            screen.getByRole('button', { name: 'Subtitles: English Forced' }),
          ).toBeInTheDocument(),
        )

        await pickTrack(user, /^Subtitles/, 'English Forced')
        await pickTrack(user, /^Audio/, 'Français')

        await waitFor(() => expect(inputs).toEqual([{ itemId: 'e1', audioLanguage: 'FR' }]))
      })

      it('shouldShowTheForcedRenditionAndStoreForcedWhenTheViewerTurnsOffTheStartingRendition', async () => {
        const { user, inputs } = await playEpisodeThatStartsEnglish()

        await pickTrack(user, /^Subtitles/, 'Off')

        await waitFor(() => expect(inputs).toEqual([{ itemId: 'e1', subtitleMode: 'FORCED' }]))
        expect(shownRendition()).toBe('English Forced')
        expect(screen.getByRole('button', { name: 'Subtitles: Off' })).toBeInTheDocument()
      })

      it('shouldKeepTheStartingRenditionTheViewerPickedInTheStreamSessionOfAnotherQualityThatStartsNone', async () => {
        servePlaybackChoices({
          startingSubtitleRendition: (creation) => (creation === 1 ? STARTS_ENGLISH : null),
        })
        serveOverrides({ seasonMode: 'ALWAYS' })
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" mediaTitle={EPISODE} />,
        )
        await showingVideo(choiceStreamUrl(1))
        offerRenditions()
        await waitFor(() => expect(shownRendition()).toBe('English'))
        await pickTrack(user, /^Subtitles/, 'English')

        await pickQuality(user, '720p')
        await showingVideo(choiceStreamUrl(2))
        offerRenditions({ subtitles: [ENGLISH_FORCED, ENGLISH, FRENCH_FORCED] })

        await waitFor(() => expect(shownRendition()).toBe('English'))
        expect(screen.getByRole('button', { name: 'Subtitles: English' })).toBeInTheDocument()
      })

      it('shouldShowTheRenditionTheViewerPicksAmongTwoWithTheSameLabel', async () => {
        serveSession()
        serveOverrides({ titleMode: 'FORCED' })
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" mediaTitle={EPISODE} />,
        )
        await attachedVideo()
        offerRenditions({ subtitles: [{ name: 'en', lang: 'en' }, ENGLISH, ENGLISH_FORCED] })
        const rows = within(
          await openPicker(user, screen.getByRole('button', { name: /^Subtitles/ })),
        ).getAllByRole('menuitemradio', { name: 'English' })

        await user.click(rows[1])

        await waitFor(() => expect(shownRendition()).toBe('English'))
        const menu = await openPicker(user, screen.getByRole('button', { name: /^Subtitles/ }))
        expect(within(menu).getAllByRole('menuitemradio', { name: 'English' })[1]).toBeChecked()
      })

      it('shouldTurnOnTheRenditionThatTheStreamSessionReplacingARefusedOneStartsWith', async () => {
        await playOriginalThatTheServerReplaces({
          ...replacementStream(1),
          startingSubtitleRendition: STARTS_ENGLISH,
        })
        await waitFor(() => expect(shownRendition()).toBe('English Forced'))

        await replaceTheStreamSession()

        await waitFor(() => expect(shownRendition()).toBe('English'))
        expect(screen.getByRole('button', { name: 'Subtitles: English' })).toBeInTheDocument()
      })

      it('shouldKeepFullSubtitlesOffInAStreamSessionThatStartsWithARenditionAfterTheViewerPickedOff', async () => {
        const { user } = await playOriginalThatTheServerReplaces({
          ...replacementStream(1),
          startingSubtitleRendition: STARTS_ENGLISH,
        })
        await pickTrack(user, /^Subtitles/, 'Off')

        await replaceTheStreamSession()

        await waitFor(() => expect(shownRendition()).toBe('English Forced'))
        expect(screen.getByRole('button', { name: 'Subtitles: Off' })).toBeInTheDocument()
      })

      describe('when the chosen rendition cannot load', () => {
        const DELIVERY_FAILED =
          "The subtitle track you chose couldn't load, so its subtitles aren't showing."

        // hls.js gives up on rendition `rendition` as it reports doing so: an error that stops
        // playback, or a segment it could not read, after which it loads none of the rendition.
        const GIVE_UPS = [
          {
            on: 'its playlist',
            giveUp: (rendition: number) =>
              hls.reportError({
                type: 'networkError',
                details: 'subtitleTrackLoadError',
                fatal: false,
                context: { type: 'subtitleTrack', id: rendition },
                errorAction: { action: 2, flags: 1 },
              }),
          },
          {
            on: 'a segment',
            giveUp: (rendition: number) =>
              hls.reportError({
                type: 'networkError',
                details: 'fragLoadError',
                fatal: false,
                frag: { type: 'subtitle', level: rendition },
                errorAction: { action: 2, flags: 0 },
              }),
          },
          {
            on: "a segment's text",
            giveUp: (rendition: number) =>
              hls.emit('hlsSubtitleFragProcessed', { success: false, frag: { level: rendition } }),
          },
        ]

        function subtitleSegmentLoaded(rendition: number) {
          act(() =>
            hls.emit('hlsSubtitleFragProcessed', { success: true, frag: { level: rendition } }),
          )
        }

        it.each(GIVE_UPS)(
          'shouldCautionOnSubtitlesAndKeepThePickWhileHlsStopsLoadingTheRendition(gives up on: $on)',
          async ({ giveUp }) => {
            const { user } = await playEpisodeIn({ seasonMode: 'OFF' })
            await pickTrack(user, /^Subtitles/, 'English')
            const announced = watchAnnouncements()

            act(() => giveUp(0))

            await waitFor(() => expectCaution(subtitlesChip(), DELIVERY_FAILED))
            expect(await settledAnnouncements(announced)).toEqual([DELIVERY_FAILED])
            expect(shownRendition()).toBeUndefined()
            expect(screen.getByRole('button', { name: 'Subtitles: English' })).toBeInTheDocument()
            expect(screen.queryByRole('alert')).not.toBeInTheDocument()
            expect(hls.destroy).not.toHaveBeenCalled()
            const menu = await openPicker(user, subtitlesChip())
            expectCautionInHeading(menu, DELIVERY_FAILED)
            expect(marksIn(menu)).toEqual([])
          },
        )

        it('shouldLoadTheRenditionAgainAndTakeDownTheCautionWhenTheViewerPicksItAgain', async () => {
          const { user } = await playEpisodeIn({ seasonMode: 'OFF' })
          await pickTrack(user, /^Subtitles/, 'English')
          act(() => GIVE_UPS[0]?.giveUp(0))
          await waitFor(() => expectCaution(subtitlesChip(), DELIVERY_FAILED))

          await pickTrack(user, /^Subtitles/, 'English')

          expect(shownRendition()).toBe('English')
          expectNoCaution(subtitlesChip())
        })

        it.each(GIVE_UPS)(
          'shouldRaiseNoCautionWhenHlsGivesUpOnARenditionTheViewerNoLongerChose(gives up on: $on)',
          async ({ giveUp }) => {
            const { user } = await playEpisodeIn({ seasonMode: 'OFF' })
            await pickTrack(user, /^Subtitles/, 'English')
            await pickTrack(user, /^Subtitles/, 'French Forced')
            const announced = watchAnnouncements()

            act(() => giveUp(0))

            expect(await settledAnnouncements(announced)).toEqual([])
            expectNoCaution(subtitlesChip())
            expect(shownRendition()).toBe('French Forced')
          },
        )

        it('shouldTakeDownTheCautionOnceASegmentOfTheRenditionLoadsInAStreamSessionThatReplacesTheFailedOne', async () => {
          const { user } = await playOriginalThatTheServerReplaces()
          await pickTrack(user, /^Subtitles/, 'English')
          act(() => GIVE_UPS[1]?.giveUp(0))
          await waitFor(() => expectCaution(subtitlesChip(), DELIVERY_FAILED))

          await replaceTheStreamSession()
          await waitFor(() => expect(shownRendition()).toBe('English'))
          subtitleSegmentLoaded(0)
          expectCaution(subtitlesChip(), DELIVERY_FAILED)

          subtitleSegmentLoaded(2)

          expectNoCaution(subtitlesChip())
          expect(screen.getByRole('button', { name: 'Subtitles: English' })).toBeInTheDocument()
        })
      })
    })

    describe('subtitle layer', () => {
      const SIGNS: FakeHlsTrack = { name: 'Signs', lang: 'en' }
      const DIALOGUE: FakeHlsTrack = { name: 'English', lang: 'en' }
      const SIGNS_FORCED: FakeHlsTrack = { name: 'Signs Forced', lang: 'en', forced: true }

      function originalUrl(session: string, track: number) {
        return `/api/stream/${session}/subtitles/${track}/original?t=playback-token`
      }

      function fontUrl(session: string, attachment: number) {
        return `/api/stream/${session}/fonts/${attachment}?t=playback-token`
      }

      // As the server lists a session's tracks: SubRip dialogue, and full and forced ASS signs.
      function subtitlesOf(session: string): SessionSubtitles {
        return {
          subtitleTracks: [
            {
              position: 0,
              name: 'English',
              language: 'en',
              forced: false,
              originalDocument: { format: 'SUBRIP', url: originalUrl(session, 0) },
            },
            {
              position: 1,
              name: 'Signs',
              language: 'en',
              forced: false,
              originalDocument: { format: 'ASS', url: originalUrl(session, 1) },
            },
            {
              position: 2,
              name: 'Signs Forced',
              language: 'en',
              forced: true,
              originalDocument: { format: 'ASS', url: originalUrl(session, 2) },
            },
          ],
          fonts: [{ url: fontUrl(session, 3) }, { url: fontUrl(session, 4) }],
        }
      }

      // The original document that the server answers for `track` of `session`.
      function originalDocument(session: string, track: number | string): string {
        return `[Script Info]\nTitle: ${session} track ${track}\n`
      }

      function drawing(session: string, track: number): LayerSubtitle {
        return {
          document: originalDocument(session, track),
          fontUrls: [fontUrl(session, 3), fontUrl(session, 4)],
        }
      }

      beforeEach(() => {
        server.use(
          http.get('/api/stream/:session/subtitles/:track/original', ({ params }) =>
            HttpResponse.text(originalDocument(String(params.session), String(params.track))),
          ),
        )
      })

      type LayerStartingRendition = { name: string; language: string | null } | null

      function serveLayerSession(startingSubtitleRendition: LayerStartingRendition): string[] {
        const log: string[] = []
        server.use(
          graphql.mutation('CreatePlaybackSession', () => {
            log.push('create')
            return HttpResponse.json({
              data: {
                createPlaybackSession: {
                  playbackSession: readyPlaybackSession({
                    streamSession: {
                      ...SESSION,
                      ...subtitlesOf(SESSION.id),
                      startingSubtitleRendition,
                    },
                  }),
                  userErrors: [],
                },
              },
            })
          }),
        )
        recordTimelineReports()
        return log
      }

      function offerLayerRenditions() {
        offerHlsTracks({
          audio: [{ name: 'English', lang: 'en' }],
          audioTrack: 0,
          subtitles: [DIALOGUE, SIGNS, SIGNS_FORCED],
        })
      }

      function shownRendition(): string | undefined {
        return hls.subtitleTracks[hls.subtitleTrack]?.name
      }

      async function playWithLayer(
        modes: SubtitleModes,
        layer?: SubtitleLayer,
        startingRendition: LayerStartingRendition = null,
      ) {
        const log = serveLayerSession(startingRendition)
        serveOverrides(modes)
        const modesRead = answerDelivered('PlayerSubtitleModes')
        const rendered = renderWithProviders(
          <Player
            playbackPlatform={withoutDecodingInfo}
            mediaFileId="abcd"
            mediaTitle={EPISODE}
            subtitleLayer={layer}
          />,
        )
        await attachedVideo()
        await modesRead
        offerLayerRenditions()
        return { ...rendered, log }
      }

      // On the native path, where the element lists the stream's renditions as its own tracks.
      async function playWithLayerOnTheNativePath(
        modes: SubtitleModes,
        layer: SubtitleLayer,
        tracks: Parameters<typeof giveElementTracks>[1],
      ) {
        hls.supported = false
        serveLayerSession(null)
        serveOverrides(modes)
        const modesRead = answerDelivered('PlayerSubtitleModes')
        const rendered = renderWithProviders(
          <Player
            playbackPlatform={withoutDecodingInfo}
            mediaFileId="abcd"
            mediaTitle={EPISODE}
            subtitleLayer={layer}
          />,
        )
        const lists = giveElementTracks(renderedVideo(), tracks)
        await nativeVideo()
        await modesRead
        return { ...rendered, ...lists }
      }

      it('shouldDeclareTheFormatsTheSubtitleLayerDrawsWhenPlaybackStarts', async () => {
        recordTimelineReports()
        const declarations = serveSessionRecordingDeclarations()

        renderWithProviders(
          <Player
            playbackPlatform={withoutDecodingInfo}
            mediaFileId="abcd"
            subtitleLayer={fakeSubtitleLayer().layer}
          />,
        )

        await attachedVideo()
        expect(declarations.map(({ subtitleLayerFormats }) => subtitleLayerFormats)).toEqual([
          ['ASS'],
        ])
      })

      it('shouldDeclareNoSubtitleLayerWhenThePlayerHasNone', async () => {
        recordTimelineReports()
        const declarations = serveSessionRecordingDeclarations()

        renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)

        await attachedVideo()
        expect(declarations.map(({ subtitleLayerFormats }) => subtitleLayerFormats)).toEqual([[]])
      })

      it('shouldDrawAnAssTrackTheViewerPicksFromItsOriginalDocumentWithEveryListedFont', async () => {
        const { layer, drawn } = fakeSubtitleLayer()
        const { user } = await playWithLayer({ seasonMode: 'OFF' }, layer)

        await pickTrack(user, /^Subtitles/, 'Signs')

        await waitFor(() => expect(drawn).toEqual([drawing('sess-1', 1)]))
        expect(shownRendition()).toBeUndefined()
        expect(screen.getByRole('button', { name: 'Subtitles: Signs' })).toBeInTheDocument()
      })

      it('shouldKeepTheRenditionOfTheTrackTheLayerDrawsOffWhenHlsJsTurnsItOnByItself', async () => {
        const { layer, drawn } = fakeSubtitleLayer()
        const { user } = await playWithLayer({ seasonMode: 'OFF' }, layer)
        await pickTrack(user, /^Subtitles/, 'Signs')
        await waitFor(() => expect(drawn).toEqual([drawing('sess-1', 1)]))

        hls.subtitleTrack = 1
        act(() => hls.emit('hlsSubtitleTrackSwitch'))

        expect(shownRendition()).toBeUndefined()
        expect(drawn).toEqual([drawing('sess-1', 1)])
      })

      it('shouldDrawTheForcedAssTrackInTheAudiosLanguageWhileTheViewerHasPickedNoFullSubtitle', async () => {
        const { layer, drawn } = fakeSubtitleLayer()
        await playWithLayer({ titleMode: 'FORCED' }, layer)

        await waitFor(() => expect(drawn).toEqual([drawing('sess-1', 2)]))
        expect(shownRendition()).toBeUndefined()
        expect(screen.getByRole('button', { name: 'Subtitles: Off' })).toBeInTheDocument()
      })

      it('shouldDrawTheAssTrackWhoseRenditionTheStreamSessionStartsWithAndMarkIt', async () => {
        const { layer, drawn } = fakeSubtitleLayer()
        await playWithLayer({ seasonMode: 'ALWAYS' }, layer, { name: 'Signs', language: 'en' })

        await waitFor(() => expect(drawn).toEqual([drawing('sess-1', 1)]))
        expect(shownRendition()).toBeUndefined()
        expect(screen.getByRole('button', { name: 'Subtitles: Signs' })).toBeInTheDocument()
      })

      it.each([
        { elementShows: 'English', chip: 'Subtitles: English' },
        { elementShows: 'Signs', chip: 'Subtitles: Signs' },
      ] as const)(
        'shouldStopDrawingWhenTheElementShowsARenditionByItselfOnTheNativePath $elementShows',
        async ({ elementShows, chip }) => {
          const { layer, drawn } = fakeSubtitleLayer()
          const renditions: Record<'English' | 'Signs', FakeTextTrack> = {
            English: { kind: 'subtitles', label: 'English', language: 'en', mode: 'disabled' },
            Signs: { kind: 'subtitles', label: 'Signs', language: 'en', mode: 'disabled' },
          }
          const { user } = await playWithLayerOnTheNativePath({ seasonMode: 'OFF' }, layer, {
            text: [renditions.English, renditions.Signs],
          })
          await pickTrack(user, /^Subtitles/, 'Signs')
          await waitFor(() => expect(drawn).toEqual([drawing('sess-1', 1)]))

          act(() => {
            renditions[elementShows].mode = 'showing'
          })

          expect(drawn).toEqual([])
          expect(renditions[elementShows].mode).toBe('showing')
          expect(screen.getByRole('button', { name: chip })).toBeInTheDocument()
        },
      )

      it('shouldTurnOffTheForcedRenditionThatWebKitShowsByItselfWhileTheLayerDrawsItsTrack', async () => {
        const { layer, drawn } = fakeSubtitleLayer()
        const forced: FakeTextTrack = {
          kind: 'forced',
          label: 'Signs Forced',
          language: 'en',
          mode: 'showing',
        }
        await playWithLayerOnTheNativePath({ titleMode: 'FORCED' }, layer, {
          audio: [{ label: 'English', language: 'en', enabled: true }],
          text: [
            { kind: 'subtitles', label: 'English', language: 'en', mode: 'disabled' },
            { kind: 'subtitles', label: 'Signs', language: 'en', mode: 'disabled' },
            forced,
          ],
        })

        await waitFor(() => expect(drawn).toEqual([drawing('sess-1', 2)]))
        expect(forced.mode).toBe('disabled')
      })

      it('shouldKeepDrawingAndTurnOffTheForcedRenditionThatWebKitShowsAsItListsItLater', async () => {
        const { layer, drawn } = fakeSubtitleLayer()
        const { textTracks } = await playWithLayerOnTheNativePath({ titleMode: 'FORCED' }, layer, {
          audio: [{ label: 'English', language: 'en', enabled: true }],
        })
        await waitFor(() => expect(drawn).toEqual([drawing('sess-1', 2)]))
        const forced: FakeTextTrack = {
          kind: 'forced',
          label: 'Signs Forced',
          language: 'en',
          mode: 'showing',
        }

        act(() => listTracks(textTracks, [forced]))

        expect(forced.mode).toBe('disabled')
        expect(drawn).toEqual([drawing('sess-1', 2)])
        expect(screen.getByRole('button', { name: 'Subtitles: Off' })).toBeInTheDocument()
      })

      it('shouldDrawNothingUnderTheModeOff', async () => {
        const { layer, drawn } = fakeSubtitleLayer()
        await playWithLayer({ seasonMode: 'OFF' }, layer)

        await waitFor(() =>
          expect(screen.getByRole('button', { name: 'Subtitles: Off' })).not.toHaveAttribute(
            'aria-disabled',
          ),
        )
        expect(drawn).toEqual([])
        expect(shownRendition()).toBeUndefined()
      })

      it('shouldDrawTheForcedTrackInsteadWhenTheViewerPicksOffAndStartNoNewStreamSession', async () => {
        const { layer, drawn } = fakeSubtitleLayer()
        const { user, log } = await playWithLayer({ titleMode: 'FORCED' }, layer)
        await pickTrack(user, /^Subtitles/, 'Signs')
        await waitFor(() => expect(drawn).toEqual([drawing('sess-1', 1)]))

        await pickTrack(user, /^Subtitles/, 'Off')

        await waitFor(() => expect(drawn).toEqual([drawing('sess-1', 2)]))
        expect(log).toEqual(['create'])
        expect(hls.loadSource).toHaveBeenCalledOnce()
      })

      it('shouldSwitchBetweenTwoAssTracksWithoutANewStreamSession', async () => {
        const { layer, drawn } = fakeSubtitleLayer()
        const { user, log } = await playWithLayer({ seasonMode: 'OFF' }, layer)
        await pickTrack(user, /^Subtitles/, 'Signs')

        await pickTrack(user, /^Subtitles/, 'Signs Forced')

        await waitFor(() => expect(drawn).toEqual([drawing('sess-1', 2)]))
        expect(screen.getByRole('button', { name: 'Subtitles: Signs Forced' })).toBeInTheDocument()
        expect(log).toEqual(['create'])
        expect(hls.loadSource).toHaveBeenCalledOnce()
      })

      it('shouldStopDrawingAndShowTheRenditionOfATrackWhoseFormatTheLayerDoesNotDraw', async () => {
        const { layer, drawn } = fakeSubtitleLayer()
        const { user } = await playWithLayer({ seasonMode: 'OFF' }, layer)
        await pickTrack(user, /^Subtitles/, 'Signs')

        await pickTrack(user, /^Subtitles/, 'English')

        await waitFor(() => expect(shownRendition()).toBe('English'))
        expect(drawn).toEqual([])
      })

      describe('when the original document fails to load', () => {
        const DELIVERY_FAILED =
          "The subtitle track you chose couldn't load, so its subtitles aren't showing."

        // Answers each read of an original document with the next of `answers`, then serves it.
        function answerTheDocuments(...answers: (() => Response | Promise<Response>)[]): string[] {
          const reads: string[] = []
          server.use(
            http.get('/api/stream/:session/subtitles/:track/original', ({ params }) => {
              const { session, track } = params as { session: string; track: string }
              reads.push(`${session}/${track}`)
              const answer = answers.shift()
              return answer ? answer() : HttpResponse.text(originalDocument(session, track))
            }),
          )
          return reads
        }

        const notFound = () => new HttpResponse(null, { status: 404 })

        it.each([
          { failedBy: 'a 404', answer: notFound },
          { failedBy: 'a network error', answer: () => HttpResponse.error() },
        ])(
          'shouldCautionOnSubtitlesAndKeepThePickWhenThePickedTracksDocumentFails(failed by: $failedBy)',
          async ({ answer }) => {
            const { layer, drawn } = fakeSubtitleLayer()
            answerTheDocuments(answer)
            const { user } = await playWithLayer({ seasonMode: 'OFF' }, layer)
            const announced = watchAnnouncements()

            await pickTrack(user, /^Subtitles/, 'Signs')

            await waitFor(() => expectCaution(subtitlesChip(), DELIVERY_FAILED))
            expect(await settledAnnouncements(announced)).toEqual([DELIVERY_FAILED])
            expect(drawn).toEqual([])
            expect(shownRendition()).toBeUndefined()
            expect(screen.getByRole('button', { name: 'Subtitles: Signs' })).toBeInTheDocument()
            expect(screen.queryByRole('alert')).not.toBeInTheDocument()
            expect(hls.loadSource).toHaveBeenCalledOnce()
            const menu = await openPicker(user, subtitlesChip())
            expectCautionInHeading(menu, DELIVERY_FAILED)
            expect(marksIn(menu)).toEqual([])
          },
        )

        it('shouldReadTheDocumentAgainWhenTheViewerPicksTheTrackAgain', async () => {
          const { layer, drawn } = fakeSubtitleLayer()
          const reads = answerTheDocuments(notFound)
          const { user } = await playWithLayer({ seasonMode: 'OFF' }, layer)
          await pickTrack(user, /^Subtitles/, 'Signs')
          await waitFor(() => expectCaution(subtitlesChip(), DELIVERY_FAILED))

          await pickTrack(user, /^Subtitles/, 'Signs')

          await waitFor(() => expect(drawn).toEqual([drawing('sess-1', 1)]))
          expectNoCaution(subtitlesChip())
          expect(reads).toEqual(['sess-1/1', 'sess-1/1'])
        })

        // The track's document loaded, the viewer picked a rendition the layer does not draw, and
        // then the track again, whose document `answer` answers.
        async function pickAgainAfterItLoaded(answer: () => Response | Promise<Response>) {
          const { layer, drawn } = fakeSubtitleLayer()
          const reads = answerTheDocuments(
            () => HttpResponse.text(originalDocument('sess-1', '1')),
            answer,
          )
          const { user } = await playWithLayer({ seasonMode: 'OFF' }, layer)
          await pickTrack(user, /^Subtitles/, 'Signs')
          await waitFor(() => expect(drawn).toEqual([drawing('sess-1', 1)]))
          await pickTrack(user, /^Subtitles/, 'English')
          await waitFor(() => expect(drawn).toEqual([]))
          await pickTrack(user, /^Subtitles/, 'Signs')
          return { user, drawn, reads }
        }

        it('shouldReadTheDocumentAgainWhenTheViewerPicksTheTrackAgainAfterItLoadedOnceAndThenFailed', async () => {
          const { user, drawn, reads } = await pickAgainAfterItLoaded(notFound)
          await waitFor(() => expectCaution(subtitlesChip(), DELIVERY_FAILED))

          await pickTrack(user, /^Subtitles/, 'Signs')

          await waitFor(() => expect(drawn).toEqual([drawing('sess-1', 1)]))
          expect(reads).toEqual(['sess-1/1', 'sess-1/1', 'sess-1/1'])
          expectNoCaution(subtitlesChip())
        })

        it('shouldRaiseNoCautionWhenAReadAfterAnEarlierLoadFailsAfterTheViewerPicksTheTrackAgain', async () => {
          const answered = deferred()
          const { user, drawn, reads } = await pickAgainAfterItLoaded(async () => {
            await answered.promise
            return notFound()
          })
          await waitFor(() => expect(reads).toHaveLength(2))
          const announced = watchAnnouncements()

          await pickTrack(user, /^Subtitles/, 'Signs')
          await waitFor(() => expect(reads).toHaveLength(3))
          answered.resolve()

          await waitFor(() => expect(drawn).toEqual([drawing('sess-1', 1)]))
          expect(await settledAnnouncements(announced)).toEqual([])
          expectNoCaution(subtitlesChip())
        })

        it('shouldReadTheDocumentOnceWhenTheViewerPicksTheDrawnTrackAgain', async () => {
          const { layer, drawn } = fakeSubtitleLayer()
          const reads = answerTheDocuments()
          const { user } = await playWithLayer({ seasonMode: 'OFF' }, layer)
          await pickTrack(user, /^Subtitles/, 'Signs')
          await waitFor(() => expect(drawn).toEqual([drawing('sess-1', 1)]))

          await pickTrack(user, /^Subtitles/, 'Signs')

          expect(drawn).toEqual([drawing('sess-1', 1)])
          expect(reads).toEqual(['sess-1/1'])
        })

        it.each([
          { pickedAgain: 'Signs', drawnAfter: 1 },
          { pickedAgain: 'Signs Forced', drawnAfter: 2 },
        ])(
          'shouldRaiseNoCautionWhenTheDocumentOfAnEarlierPickFailsAfterTheViewerPicksAgain(picked again: $pickedAgain)',
          async ({ pickedAgain, drawnAfter }) => {
            const { layer, drawn } = fakeSubtitleLayer()
            const firstAnswered = deferred()
            const secondAnswered = deferred()
            const reads = answerTheDocuments(
              async () => {
                await firstAnswered.promise
                return notFound()
              },
              async () => {
                await secondAnswered.promise
                return HttpResponse.text(originalDocument('sess-1', String(drawnAfter)))
              },
            )
            const { user } = await playWithLayer({ seasonMode: 'OFF' }, layer)
            await pickTrack(user, /^Subtitles/, 'Signs')
            await waitFor(() => expect(reads).toHaveLength(1))
            const announced = watchAnnouncements()

            await pickTrack(user, /^Subtitles/, pickedAgain)
            await waitFor(() => expect(reads).toHaveLength(2))
            firstAnswered.resolve()

            expect(await settledAnnouncements(announced)).toEqual([])
            expectNoCaution(subtitlesChip())
            secondAnswered.resolve()
            await waitFor(() => expect(drawn).toEqual([drawing('sess-1', drawnAfter)]))
          },
        )

        it('shouldTakeDownTheCautionOnceTheDocumentOfAStreamSessionThatReplacesTheFailedOneLoads', async () => {
          const { layer, drawn } = fakeSubtitleLayer()
          const replacement = replacementStream(1)
          server.use(
            http.get('/api/stream/:session/subtitles/:track/original', ({ params }) => {
              const { session, track } = params as { session: string; track: string }
              if (session === 'sess-1') return notFound()
              return HttpResponse.text(originalDocument(session, track))
            }),
          )
          const log = serveLayerSession(null)
          serveOverrides({ seasonMode: 'OFF' })
          replaceTheRefusedStream(ORIGINAL_CHANGED_TO_AUTO, {
            ...replacement,
            ...subtitlesOf(replacement.id),
          })
          const { user } = renderWithProviders(
            <Player
              playbackPlatform={withoutDecodingInfo}
              mediaFileId="abcd"
              mediaTitle={EPISODE}
              subtitleLayer={layer}
            />,
          )
          await showingVideo(SESSION.streamUrl)
          offerLayerRenditions()
          await pickTrack(user, /^Subtitles/, 'Signs')
          await waitFor(() => expectCaution(subtitlesChip(), DELIVERY_FAILED))

          refuseTheStreamsFormat()
          await showingVideo(replacement.streamUrl)
          offerLayerRenditions()

          await waitFor(() => expect(drawn).toEqual([drawing(replacement.id, 1)]))
          expectNoCaution(subtitlesChip())
          expect(log).toEqual(['create'])
        })
      })

      it('shouldShowTheRenditionOfAnAssTrackWhenThePlayerHasNoLayer', async () => {
        const { user } = await playWithLayer({ seasonMode: 'OFF' })

        await pickTrack(user, /^Subtitles/, 'Signs')

        await waitFor(() => expect(shownRendition()).toBe('Signs'))
      })

      it('shouldReadTheOriginalDocumentAndFontsAgainFromTheStreamSessionThatReplacesARefusedOne', async () => {
        const { layer, drawn } = fakeSubtitleLayer()
        servePlaybackChoices()
        const replacement = replacementStream(1)
        replaceTheRefusedStream(ORIGINAL_CHANGED_TO_AUTO, {
          ...replacement,
          ...subtitlesOf(replacement.id),
        })
        serveOverrides({ seasonMode: 'OFF' })
        const { user } = renderWithProviders(
          <Player
            playbackPlatform={withoutDecodingInfo}
            mediaFileId="abcd"
            mediaTitle={EPISODE}
            subtitleLayer={layer}
          />,
        )
        await showingVideo(choiceStreamUrl(1))
        await pickQuality(user, 'Original')
        await showingVideo(choiceStreamUrl(2))
        offerLayerRenditions()
        await pickTrack(user, /^Subtitles/, 'Signs')

        refuseTheStreamsFormat()
        await showingVideo(replacement.streamUrl)
        offerLayerRenditions()

        await waitFor(() => expect(drawn).toEqual([drawing(replacement.id, 1)]))
        expect(shownRendition()).toBeUndefined()
      })

      it('shouldOfferAndDrawAnAssTrackOfADirectPlayedFile', async () => {
        const { layer, drawn } = fakeSubtitleLayer()
        const source = { id: 'sess-1', streamUrl: '/api/stream/abcd/source.mkv?t=playback-token' }
        server.use(
          http.get('/api/stream/abcd/source.mkv', () => new HttpResponse(new Uint8Array([0]))),
          graphql.mutation('CreatePlaybackSession', () =>
            HttpResponse.json({
              data: {
                createPlaybackSession: {
                  playbackSession: readyDirectPlaySession({
                    streamSession: {
                      ...source,
                      sourceContainer: 'MATROSKA',
                      ...subtitlesOf(source.id),
                    },
                  }),
                  userErrors: [],
                },
              },
            }),
          ),
        )
        recordTimelineReports()
        serveOverrides({ seasonMode: 'OFF' })
        const { user } = renderWithProviders(
          <Player
            playbackPlatform={withoutDecodingInfo}
            mediaFileId="abcd"
            mediaTitle={EPISODE}
            subtitleLayer={layer}
          />,
        )
        const video = await nativeVideo(source.streamUrl)
        loadMetadata(video)
        loadFirstFrame(video)
        const menu = await openPicker(user, screen.getByRole('button', { name: /^Subtitles/ }))
        expect(
          within(menu)
            .getAllByRole('menuitemradio')
            .map((row) => row.textContent),
        ).toEqual(['Off', 'Signs', 'Signs Forced'])

        await user.click(within(menu).getByRole('menuitemradio', { name: 'Signs' }))

        await waitFor(() => expect(drawn).toEqual([drawing('sess-1', 1)]))
        expect(screen.getByRole('button', { name: 'Subtitles: Signs' })).toBeInTheDocument()
      })
    })
  })

  describe('replacement audio tracks', () => {
    const COMMENTARY = { position: 1, name: 'Commentary', language: 'en', mediaEndSeconds: 600 }
    const DESCRIBED = { position: 2, name: 'Described', language: 'en', mediaEndSeconds: 60 }
    const ENDED_REFUSAL = 'Commentary ends before this point.'

    // An HLS stream session that plays the first of its `renditions`, `seconds` in.
    async function playHlsAt(
      seconds: number,
      {
        replacementAudioTracks = [COMMENTARY],
        renditions = [{ name: 'English', lang: 'en' }],
        mediaTitle,
      }: {
        replacementAudioTracks?: (typeof COMMENTARY)[]
        renditions?: FakeHlsTrack[]
        mediaTitle?: { kind: 'episode'; id: string }
      } = {},
    ) {
      serveSession({ ...SESSION, replacementAudioTracks })
      const rendered = renderWithProviders(
        <Player
          playbackPlatform={withoutDecodingInfo}
          mediaFileId="abcd"
          mediaTitle={mediaTitle}
        />,
      )
      const video = await attachedVideo()
      loadMetadata(video)
      loadFirstFrame(video)
      offerHlsTracks({ audio: renditions, audioTrack: 0 })
      playheadAt(video, seconds)
      return { ...rendered, video }
    }

    const commentaryEnded = () => ({
      playbackSession: readyPlaybackSession({ streamSession: SESSION }),
      userErrors: [{ __typename: 'AudioTrackEndedError' as const, message: ENDED_REFUSAL }],
    })

    const sameAudioSession = () => ({
      playbackSession: readyPlaybackSession({
        id: 'playback-sess-1',
        streamSession: SESSION,
        audioSelection: chosenAudio({ position: 1, renditionName: 'Français' }),
      }),
      userErrors: [],
    })

    it('shouldListTheReplacementAudioTracksAfterTheAudioRenditions', async () => {
      const { user } = await playHlsAt(0)

      const menu = await openAudioMenu(user)

      expect(
        within(menu)
          .getAllByRole('menuitemradio')
          .map((row) => [row.textContent, row.ariaChecked]),
      ).toEqual([
        ['English', 'true'],
        ['Commentary', 'false'],
      ])
    })

    it('shouldStartTheReplacementAudioTrackAtThePlayheadWhenTheViewerPicksIt', async () => {
      const switches = serveAudioTrackSwitch({ answer: movedToCommentary })
      const { user, video } = await playHlsAt(73.25)
      hls.destroy.mockImplementationOnce(() => video.load())

      await pickAudio(user, 'Commentary')

      await attachedVideo(replacementStream(1).streamUrl)
      loadMetadata(video)
      expect(switches).toEqual([
        {
          playbackSessionId: 'playback-sess-1',
          streamSessionId: SESSION.id,
          selection: { position: 1 },
          positionSeconds: 73.25,
        },
      ])
      expect(video.currentTime).toBe(73.25)
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    it('shouldStartThePickedReplacementAudioTrackWhenTheStatusReadItWaitedForFindsNoPlaybackSession', async () => {
      const switches = serveAudioTrackSwitch({ answer: movedToCommentary })
      const { user, video } = await playHlsAt(73.25)
      hls.destroy.mockImplementationOnce(() => video.load())
      const read = deferred()
      server.use(
        graphql.query('PlaybackSession', async () => {
          await read.promise
          return HttpResponse.json({ data: { playbackSession: null } })
        }),
      )
      answerTheNextSegmentWith503({ fatal: false })

      await pickAudio(user, 'Commentary')
      expect(switches).toEqual([])
      await act(async () => read.resolve())

      await attachedVideo(replacementStream(1).streamUrl)
      expect(switches).toHaveLength(1)
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    const missingPlaybackSession = () => ({
      playbackSession: null,
      userErrors: [PLAYBACK_SESSION_CLOSED],
    })

    // Delivers segments until a delivery reaches what waits for the stream.
    async function deliverSegmentsUntil(assertion: () => void) {
      await waitFor(() => {
        hls.emit('hlsFragLoaded', { frag: { type: 'main' } })
        assertion()
      })
    }

    it('shouldSendTheReplacementAudioTrackAgainOnceTheStreamDeliversAfterTheServerFoundNoPlaybackSession', async () => {
      let answers = 0
      const switches = serveAudioTrackSwitch({
        answer: () => (++answers === 1 ? missingPlaybackSession() : movedToCommentary()),
      })
      const { user, video } = await playHlsAt(73.25)
      hls.destroy.mockImplementationOnce(() => video.load())

      await pickAudio(user, 'Commentary')
      await waitFor(() => expect(switches).toHaveLength(1))
      playheadAt(video, 80)

      await deliverSegmentsUntil(() => expect(switches).toHaveLength(2))
      await attachedVideo(replacementStream(1).streamUrl)
      expect(switches.map((sent) => sent.positionSeconds)).toEqual([73.25, 80])
      expectNoCaution(audioChip())
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    it('shouldSendTheReplacementAudioTrackAgainAfterTheRetryPeriodWhenTheStreamDeliversNothing', async () => {
      const answered = deferred()
      let answers = 0
      const switches = serveAudioTrackSwitch({
        answered: answered.promise,
        answer: () => (++answers === 1 ? missingPlaybackSession() : movedToCommentary()),
      })
      const { user, video } = await playHlsAt(73.25)
      hls.destroy.mockImplementationOnce(() => video.load())
      await pickAudio(user, 'Commentary')
      await waitFor(() => expect(switches).toHaveLength(1))
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      await act(async () => answered.resolve())
      await act(async () => vi.advanceTimersByTimeAsync(RETRY_PERIOD_MS - 1))
      expect(switches).toHaveLength(1)
      await act(async () => vi.advanceTimersByTimeAsync(1))
      vi.useRealTimers()

      await attachedVideo(replacementStream(1).streamUrl)
      expect(switches).toHaveLength(2)
      expectNoCaution(audioChip())
    })

    it('shouldShowThePlaybackFailureWithoutSendingTheReplacementAudioTrackAgainWhenTheStreamFailsWhileItWaits', async () => {
      const switches = serveAudioTrackSwitch({ answer: missingPlaybackSession })
      const { user } = await playHlsAt(73.25)
      await pickAudio(user, 'Commentary')
      await waitFor(() => expect(switches).toHaveLength(1))

      failTheNextSegment({ status: 500, fatal: true })

      expect(await screen.findByRole('alert')).toHaveTextContent("Playback couldn't start.")
      expect(switches).toHaveLength(1)
    })

    it('shouldShowThePlaybackFailureWithoutWaitingForTheStreamWhenItFailedBeforeTheServerFoundNoPlaybackSession', async () => {
      const answered = deferred()
      const switches = serveAudioTrackSwitch({
        answered: answered.promise,
        answer: missingPlaybackSession,
      })
      const { user } = await playHlsAt(73.25)
      await pickAudio(user, 'Commentary')
      await waitFor(() => expect(switches).toHaveLength(1))
      failTheNextSegment({ status: 500, fatal: true })

      await act(async () => answered.resolve())

      expect(await screen.findByRole('alert')).toHaveTextContent("Playback couldn't start.")
      expect(switches).toHaveLength(1)
    })

    it.each([
      { order: 'the server answers before playback ends', answersFirst: true },
      { order: 'playback ends before the server answers', answersFirst: false },
    ])(
      'shouldNotSendTheReplacementAudioTrackAgainOncePlaybackEndedAtTheRealEnd($order)',
      async ({ answersFirst }) => {
        const answered = deferred()
        const switches = serveAudioTrackSwitch({
          answered: answered.promise,
          answer: missingPlaybackSession,
        })
        const { user, video } = await playHlsAt(73.25)
        await pickAudio(user, 'Commentary')
        await waitFor(() => expect(switches).toHaveLength(1))
        server.use(
          graphql.query('PlaybackSession', () =>
            HttpResponse.json({
              data: {
                playbackSession: readyPlaybackSession({
                  streamSession: { ...SESSION, mediaEndSeconds: 76 },
                }),
              },
            }),
          ),
        )
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        if (answersFirst) await act(async () => answered.resolve())
        stallAt(video, 74)
        await act(async () => vi.advanceTimersByTimeAsync(1_000))
        expect(video.paused).toBe(true)
        await act(async () => answered.resolve())

        await act(async () => vi.advanceTimersByTimeAsync(RETRY_PERIOD_MS))

        expect(switches).toHaveLength(1)
      },
    )

    it('shouldSendOnlyTheLatestReplacementAudioTrackOnceTheStreamDeliversAfterTheServerFoundNoPlaybackSession', async () => {
      let answers = 0
      const switches = serveAudioTrackSwitch({
        answer: () =>
          ++answers === 1
            ? missingPlaybackSession()
            : fileSwitch({ id: 'playback-sess-1', from: SESSION.id, to: 2, position: 2 }),
      })
      const { user, video } = await playHlsAt(30, {
        replacementAudioTracks: [COMMENTARY, DESCRIBED],
      })
      hls.destroy.mockImplementationOnce(() => video.load())

      await pickAudio(user, 'Commentary')
      await waitFor(() => expect(switches).toHaveLength(1))
      await pickAudio(user, 'Described')

      await deliverSegmentsUntil(() => expect(switches).toHaveLength(2))
      await attachedVideo(replacementStream(2).streamUrl)
      expect(switches.map((sent) => sent.selection)).toEqual([{ position: 1 }, { position: 2 }])
      expectNoCaution(audioChip())
    })

    it('shouldShowACautionOnAudioAndKeepTheStreamWhenTheServerRefusesTheReplacementAudioTrack', async () => {
      const switches = serveAudioTrackSwitch({ answer: commentaryEnded })
      const { user } = await playHlsAt(599.5)

      await pickAudio(user, 'Commentary')

      await waitFor(() => expectCaution(audioChip(), ENDED_REFUSAL))
      expect(switches).toHaveLength(1)
      expect(hls.loadSource).toHaveBeenCalledTimes(1)
      expect(hls.destroy).not.toHaveBeenCalled()
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Audio: English' })).toBeInTheDocument()
    })

    it('shouldClearTheAudioCautionWhenTheViewerPicksTheRenditionThatPlaysAfterTheServerRefusesTheReplacementAudioTrack', async () => {
      const switches = serveAudioTrackSwitch({ answer: commentaryEnded })
      const { user } = await playHlsAt(599.5)
      await pickAudio(user, 'Commentary')
      await waitFor(() => expectCaution(audioChip(), ENDED_REFUSAL))

      await pickAudio(user, 'English')

      expectNoCaution(audioChip())
      expect(switches).toHaveLength(1)
    })

    it('shouldShowNoAudioCautionWhenTheViewerSwitchesToAnotherRenditionBeforeTheServerRefusesTheReplacementAudioTrack', async () => {
      const answered = deferred()
      const answers = [commentaryEnded, sameAudioSession]
      const switches = serveAudioTrackSwitch({
        answer: () => (answers.shift() ?? commentaryEnded)(),
        answered: answered.promise,
      })
      const overrides = serveOverrideStores()
      const { user } = await playHlsAt(599.5, {
        renditions: [
          { name: 'English', lang: 'en' },
          { name: 'Français', lang: 'fr' },
        ],
        mediaTitle: { kind: 'episode', id: 'e1' },
      })
      const announced = watchAnnouncements()
      await pickAudio(user, 'Commentary')
      await waitFor(() => expect(switches).toHaveLength(1))
      await pickAudio(user, 'Français')

      answered.resolve()

      // An audio switch stores once playback moves to its track: the rendition at once, and the
      // refused replacement audio track never.
      await waitFor(() => expect(overrides).toEqual([{ itemId: 'e1', audioLanguage: 'FR' }]))
      expect(await settledAnnouncements(announced)).toEqual([])
      expectNoCaution(audioChip())
      expect(hls.audioTrack).toBe(1)
    })

    it('shouldShowACautionOnAudioWhenTheSwitchsAnswerIsLostAfterAnotherStreamWithoutTheTrackTookOver', async () => {
      const lost = deferred()
      server.use(
        graphql.mutation('SwitchPlaybackAudioTrack', async () => {
          await lost.promise
          return HttpResponse.error()
        }),
      )
      const { user } = await playHlsAt(30)
      await pickAudio(user, 'Commentary')
      const earlierTrack = { ...replacementStream(2), replacementAudioTracks: [COMMENTARY] }
      moveToAnotherStream('playback-sess-1', {}, earlierTrack)
      await showingVideo(earlierTrack.streamUrl)
      expectNoCaution(audioChip())

      lost.resolve()

      await waitFor(() => expectCaution(audioChip(), AUDIO_SWITCH_LOST))
    })

    describe('when the stream that the switch started fails before its first segment', () => {
      const COMMENTARY_FAILED = "Commentary couldn't start. Choose the audio track again."
      const earlierTrack = { ...replacementStream(2), replacementAudioTracks: [COMMENTARY] }
      const failedSwitch = {
        trackSwitchFailure: { track: 'AUDIO' as const, message: COMMENTARY_FAILED },
      }

      async function failTheSwitchedStream(user: UserEvent) {
        serveAudioTrackSwitch({ answer: movedToCommentary })
        await pickAudio(user, 'Commentary')
        await attachedVideo(replacementStream(1).streamUrl)
        moveToAnotherStream('playback-sess-1', failedSwitch, earlierTrack)
        return attachedVideo(earlierTrack.streamUrl)
      }

      it('shouldShowACautionOnAudioWithTheServersWordsAtTheFirstFrameOfTheEarlierTrack', async () => {
        const { user } = await playHlsAt(30)
        const video = await failTheSwitchedStream(user)
        loadMetadata(video)
        expectNoCaution(audioChip())

        loadFirstFrame(video)

        await waitFor(() => expectCaution(audioChip(), COMMENTARY_FAILED))
      })

      it('shouldShowNoAudioCautionWhenTheViewerPicksAnotherReplacementTrackBeforeTheFirstFrame', async () => {
        const { user } = await playHlsAt(30, { replacementAudioTracks: [COMMENTARY, DESCRIBED] })
        serveAudioTrackSwitch({ answer: movedToCommentary })
        await pickAudio(user, 'Commentary')
        await attachedVideo(replacementStream(1).streamUrl)
        const bothTracks = { ...earlierTrack, replacementAudioTracks: [COMMENTARY, DESCRIBED] }
        moveToAnotherStream('playback-sess-1', failedSwitch, bothTracks)
        const video = await attachedVideo(bothTracks.streamUrl)
        loadMetadata(video)
        const switches = serveAudioTrackSwitch({
          answered: new Promise(() => {}),
          answer: movedToCommentary,
        })
        await pickAudio(user, 'Described')
        await waitFor(() => expect(switches).toHaveLength(1))

        loadFirstFrame(video)

        expectNoCaution(audioChip())
      })

      it('shouldShowACautionOnAudioWhenTheAnswerToAReplacementTrackPickedBeforeTheFirstFrameIsLost', async () => {
        const overrides = serveOverrideStores()
        const { user } = await playHlsAt(30, {
          replacementAudioTracks: [COMMENTARY, DESCRIBED],
          mediaTitle: { kind: 'episode', id: 'e1' },
        })
        serveAudioTrackSwitch({ answer: movedToCommentary })
        await pickAudio(user, 'Commentary')
        await attachedVideo(replacementStream(1).streamUrl)
        const bothTracks = { ...earlierTrack, replacementAudioTracks: [COMMENTARY, DESCRIBED] }
        moveToAnotherStream('playback-sess-1', failedSwitch, bothTracks)
        const video = await attachedVideo(bothTracks.streamUrl)
        loadMetadata(video)
        offerHlsTracks({
          audio: [{ name: 'English', lang: 'en' }],
          audioTrack: 0,
          subtitles: [{ name: 'English', lang: 'en' }],
        })
        server.use(
          graphql.mutation('SwitchPlaybackAudioTrack', () => HttpResponse.error()),
          graphql.query('PlaybackSession', () => HttpResponse.error()),
        )
        await pickAudio(user, 'Described')
        // The subtitles store once the lost answer to Described settled, as picks store in order.
        await user.click(screen.getByRole('button', { name: /^Subtitles/ }))
        await user.click(screen.getByRole('menuitemradio', { name: 'English' }))
        await waitFor(() =>
          expect(overrides).toContainEqual({
            itemId: 'e1',
            subtitleLanguage: 'EN',
            subtitleMode: 'ALWAYS',
          }),
        )

        loadFirstFrame(video)

        await waitFor(() => expectCaution(audioChip(), AUDIO_SWITCH_LOST))
      })

      it('shouldShowNoAudioCautionWhenTheViewerPicksAnotherRenditionBeforeTheFirstFrame', async () => {
        const { user } = await playHlsAt(30, {
          renditions: [
            { name: 'English', lang: 'en' },
            { name: 'Français', lang: 'fr' },
          ],
        })
        const video = await failTheSwitchedStream(user)
        loadMetadata(video)
        offerHlsTracks({
          audio: [
            { name: 'English', lang: 'en' },
            { name: 'Français', lang: 'fr' },
          ],
          audioTrack: 0,
        })
        await pickAudio(user, 'Français')

        loadFirstFrame(video)

        await waitFor(() => expect(hls.audioTrack).toBe(1))
        expectNoCaution(audioChip())
      })
    })

    it('shouldCautionInTheServersWordsWhenTheServerRefusesTheAudioSwitchForAReplacedStreamSession', async () => {
      const replaced = 'The stream session was replaced. Switch on the current stream session.'
      serveAudioTrackSwitch({
        answer: () => ({
          playbackSession: readyPlaybackSession({
            id: 'playback-sess-1',
            streamSession: replacementStream(1),
          }),
          userErrors: [{ __typename: 'StreamSessionReplacedError', message: replaced }],
        }),
      })
      const { user } = await playHlsAt(30)

      await pickAudio(user, 'Commentary')

      await waitFor(() => expectCaution(audioChip(), replaced))
    })

    it('shouldClearTheAudioCautionWhenTheServerMovesToAReplacementAudioTrackAfterARefusal', async () => {
      const answers = [commentaryEnded, movedToCommentary]
      serveAudioTrackSwitch({ answer: () => (answers.shift() ?? movedToCommentary)() })
      const { user } = await playHlsAt(30)
      await pickAudio(user, 'Commentary')
      await waitFor(() => expectCaution(audioChip(), ENDED_REFUSAL))

      await pickAudio(user, 'Commentary')

      expectNoCaution(audioChip())
      await attachedVideo(replacementStream(1).streamUrl)
      expectNoCaution(audioChip())
    })

    it('shouldSwitchTheRenditionInTheStreamWhenTheViewerPicksAnAudioRenditionBesideReplacementAudioTracks', async () => {
      const switches = serveAudioTrackSwitch({ answer: sameAudioSession })
      const { user } = await playHlsAt(30, {
        renditions: [
          { name: 'English', lang: 'en' },
          { name: 'Français', lang: 'fr' },
        ],
      })

      await pickAudio(user, 'Français')

      expect(hls.audioTrack).toBe(1)
      expect(screen.getByRole('button', { name: 'Audio: Français' })).toBeInTheDocument()
      await waitFor(() =>
        expect(switches).toEqual([
          {
            playbackSessionId: 'playback-sess-1',
            streamSessionId: SESSION.id,
            selection: { renditionName: 'Français' },
            positionSeconds: 30,
          },
        ]),
      )
      expect(hls.loadSource).toHaveBeenCalledTimes(1)
    })

    it('shouldStoreTheReplacementAudioTracksLanguageWhenTheFirstFramePlays', async () => {
      serveAudioTrackSwitch({ answer: movedToCommentary })
      const overrides = serveOverrideStores()
      const { user } = await playHlsAt(30, {
        replacementAudioTracks: [{ ...COMMENTARY, language: 'de' }],
        mediaTitle: { kind: 'episode', id: 'e1' },
      })

      await pickAudio(user, 'Commentary')

      const video = await attachedVideo(replacementStream(1).streamUrl)
      loadMetadata(video)
      expect(overrides).toEqual([])
      loadFirstFrame(video)
      await waitFor(() => expect(overrides).toEqual([{ itemId: 'e1', audioLanguage: 'DE' }]))
    })

    it.each([
      { playhead: 59.5, dimmed: null },
      { playhead: 60, dimmed: 'true' },
      { playhead: 61, dimmed: 'true' },
    ])(
      'shouldDimAReplacementAudioTrackWhoseMediaEndIsAtOrBeforeThePlayhead(playhead: $playhead)',
      async ({ playhead, dimmed }) => {
        const { user } = await playHlsAt(playhead, {
          replacementAudioTracks: [DESCRIBED, COMMENTARY],
        })

        const menu = await openAudioMenu(user)

        expect(
          within(menu)
            .getAllByRole('menuitemradio')
            .map((row) => [row.textContent, row.ariaDisabled]),
        ).toEqual([
          ['English', null],
          ['Described', dimmed],
          ['Commentary', null],
        ])
      },
    )

    it('shouldAskForNoSwitchWhenTheViewerPicksADimmedReplacementAudioTrack', async () => {
      const switches = serveAudioTrackSwitch({ answer: movedToCommentary })
      const { user } = await playHlsAt(61, { replacementAudioTracks: [DESCRIBED, COMMENTARY] })
      const menu = await openAudioMenu(user)

      await user.click(within(menu).getByRole('menuitemradio', { name: 'Described' }))
      await user.click(within(menu).getByRole('menuitemradio', { name: 'Commentary' }))

      await attachedVideo(replacementStream(1).streamUrl)
      expect(switches.map((input) => input.selection.position)).toEqual([1])
    })

    it('shouldNeitherSwitchNorPlayOrPauseWhenTheViewerPressesSpaceOnADimmedReplacementAudioTrack', async () => {
      const switches = serveAudioTrackSwitch({ answer: movedToCommentary })
      const { user, video } = await playHlsAt(61, { replacementAudioTracks: [DESCRIBED] })
      const paused = video.paused
      const menu = await openAudioMenu(user)
      await user.keyboard('{ArrowDown}')
      expect(within(menu).getByRole('menuitemradio', { name: 'Described' })).toHaveFocus()

      await user.keyboard(' ')

      expect(video.paused).toBe(paused)
      expect(switches).toEqual([])
    })

    it('shouldDimAReplacementAudioTrackThatEndsBeforeTheStartPositionWhileTheStreamLoads', async () => {
      serveSession({ ...SESSION, replacementAudioTracks: [DESCRIBED] })
      const { user } = renderWithProviders(
        <Player
          playbackPlatform={withoutDecodingInfo}
          mediaFileId="abcd"
          startPositionSeconds={120}
        />,
      )
      await attachedVideo()
      offerHlsTracks({ audio: [{ name: 'English', lang: 'en' }], audioTrack: 0 })

      const menu = await openAudioMenu(user)

      expect(within(menu).getByRole('menuitemradio', { name: 'Described' })).toHaveAttribute(
        'aria-disabled',
        'true',
      )
    })
  })

  describe('quality', () => {
    it('shouldStartInAutoWhenThePlayerOpens', async () => {
      const log = servePlaybackChoices()

      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      await attachedVideo(choiceStreamUrl(1))

      expect(log).toEqual(['create AUTO'])
    })

    it('shouldOfferTheChoicesThatTheServerListsInItsOrder', async () => {
      servePlaybackChoices()
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      await attachedVideo(choiceStreamUrl(1))

      const menu = await openPicker(user, screen.getByRole('button', { name: 'Quality: Auto' }))

      expect(
        within(menu)
          .getAllByRole('menuitemradio')
          .map((row) => row.textContent),
      ).toEqual(['Original', 'Auto', '1080p', '720p', '480p', '360p'])
      expect(within(menu).getByRole('menuitemradio', { checked: true })).toHaveTextContent('Auto')
    })

    it('shouldLeaveOutAChoiceThisPlayerCannotName', async () => {
      servePlaybackChoices({
        offered: ['ORIGINAL', 'AUTO', 'EIGHT_K' as VideoQuality, 'HIGH_720P'],
      })
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      await attachedVideo(choiceStreamUrl(1))

      const menu = await openPicker(user, screen.getByRole('button', { name: 'Quality: Auto' }))

      expect(
        within(menu)
          .getAllByRole('menuitemradio')
          .map((row) => row.textContent),
      ).toEqual(['Original', 'Auto', '720p'])
    })

    it('shouldOpenTheQualityMenuOnlyWhileAStreamIsAttached', async () => {
      servePlaybackChoices()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const chip = screen.getByRole('button', { name: 'Quality: Auto' })
      expect(chip).toHaveAttribute('aria-disabled', 'true')

      await attachedVideo(choiceStreamUrl(1))
      expect(chip).not.toHaveAttribute('aria-disabled')

      raiseHlsFatalError()
      expect(await screen.findByRole('alert')).toBeInTheDocument()
      expect(chip).toHaveAttribute('aria-disabled', 'true')
    })

    it('shouldDestroyTheCurrentPlaybackSessionBeforeCreatingThePickedChoice', async () => {
      const log = servePlaybackChoices()
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      await attachedVideo(choiceStreamUrl(1))

      await pickQuality(user, 'Original')

      await attachedVideo(choiceStreamUrl(2))
      expect(log).toEqual(['create AUTO', 'destroy playback-1', 'create ORIGINAL'])
    })

    it.each([true, false])(
      'shouldResumeAtThePlayheadWhenTheViewerPicksAnotherQuality(playing: %s)',
      async (playing) => {
        const log = servePlaybackChoices()
        const { user } = renderWithProviders(
          <Player
            playbackPlatform={withoutDecodingInfo}
            mediaFileId="abcd"
            startPositionSeconds={12}
          />,
        )
        const video = await attachedVideo(choiceStreamUrl(1))
        loadMetadata(video)
        playheadAt(video, 73.25)
        if (!playing) pressPause(video)
        hls.destroy.mockImplementationOnce(() => video.load())

        await pickQuality(user, '720p')

        await waitFor(() => expect(hls.loadSource).toHaveBeenCalledWith(choiceStreamUrl(2)))
        loadMetadata(video)
        expect(log).toEqual([
          'create AUTO at 12',
          'destroy playback-1',
          'create HIGH_720P at 73.25',
        ])
        expect(video.currentTime).toBe(73.25)
        expect(video.paused).toBe(!playing)
      },
    )

    it('shouldStartThePickedQualityFromTheBeginningWhenPlaybackHasEnded', async () => {
      const log = servePlaybackChoices()
      const { user } = renderWithProviders(
        <Player
          playbackPlatform={withoutDecodingInfo}
          mediaFileId="abcd"
          startPositionSeconds={12}
        />,
      )
      const video = await attachedVideo(choiceStreamUrl(1))
      loadMetadata(video)
      playedToTheEnd(video, 2824)
      hls.destroy.mockImplementationOnce(() => video.load())

      await pickQuality(user, '720p')

      await waitFor(() => expect(hls.loadSource).toHaveBeenCalledWith(choiceStreamUrl(2)))
      loadMetadata(video)
      expect(log).toEqual(['create AUTO at 12', 'destroy playback-1', 'create HIGH_720P'])
      expect(video.currentTime).toBe(0)
      expect(video.paused).toBe(true)
    })

    it('shouldStayPausedWhenTheViewerPicksAgainAfterPickingWhilePaused', async () => {
      servePlaybackChoices()
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      const video = await attachedVideo(choiceStreamUrl(1))
      loadMetadata(video)
      playheadAt(video, 73.25)
      pressPause(video)
      hls.destroy.mockImplementation(() => video.load())
      await pickQuality(user, 'Original')
      await waitFor(() => expect(hls.loadSource).toHaveBeenCalledWith(choiceStreamUrl(2)))
      loadMetadata(video)

      await pickQuality(user, '720p')

      await waitFor(() => expect(hls.loadSource).toHaveBeenCalledWith(choiceStreamUrl(3)))
      loadMetadata(video)
      expect(video.currentTime).toBe(73.25)
      expect(video.paused).toBe(true)
    })

    it.each([true, false])(
      'shouldRestoreThePickedQualityWhereTheViewerLeftWhenThePageReturnsAfterAPick(playing: %s)',
      async (playing) => {
        const log = servePlaybackChoices()
        const closed = recordClosedSessions()
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        const video = await attachedVideo(choiceStreamUrl(1))
        loadMetadata(video)
        playheadAt(video, 73.25)
        if (!playing) pressPause(video)
        hls.destroy.mockImplementation(() => video.load())
        await pickQuality(user, '720p')
        await waitFor(() => expect(hls.loadSource).toHaveBeenCalledWith(choiceStreamUrl(2)))
        loadMetadata(video)
        playheadAt(video, 80)

        hideThePage({ persisted: true })
        restoreThePage()

        await waitFor(() => expect(hls.loadSource).toHaveBeenCalledWith(choiceStreamUrl(3)))
        loadMetadata(video)
        expect(log.filter((entry) => entry.startsWith('create'))).toEqual([
          'create AUTO',
          'create HIGH_720P at 73.25',
          'create HIGH_720P at 80',
        ])
        expect(closed).toContainEqual({ playbackSessionId: 'playback-2', keepalive: true })
        expect(video.currentTime).toBe(80)
        expect(video.paused).toBe(!playing)
      },
    )

    it.each([
      { picked: 'Original', plays: 'AUTO', shown: 'Auto' },
      { picked: 'Original', plays: 'ORIGINAL', shown: 'Original' },
      { picked: '720p', plays: 'HIGH_720P', shown: '720p' },
    ] as const)(
      'shouldSelectThePlaybackChoiceThatTheServerNames(picked: $picked, plays: $plays)',
      async ({ picked, plays, shown }) => {
        servePlaybackChoices({ playing: (requested) => (requested === 'AUTO' ? 'AUTO' : plays) })
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        await attachedVideo(choiceStreamUrl(1))

        await pickQuality(user, picked)
        await attachedVideo(choiceStreamUrl(2))

        const chip = screen.getByRole('button', { name: `Quality: ${shown}` })
        const menu = await openPicker(user, chip)
        expect(within(menu).getByRole('menuitemradio', { checked: true })).toHaveTextContent(
          new RegExp(`^${shown}$`),
        )
      },
    )

    it('shouldKeepThePlaybackSessionWhenTheViewerPicksTheChoiceThatPlays', async () => {
      const log = servePlaybackChoices()
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      await attachedVideo(choiceStreamUrl(1))

      await pickQuality(user, 'Auto')

      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
      expect(log).toEqual(['create AUTO'])
      expect(hls.destroy).not.toHaveBeenCalled()
    })

    it('shouldRetryThePickedQualityFromTheStartPositionWhenItFailsAfterItPlayed', async () => {
      const log = servePlaybackChoices()
      const { user } = renderWithProviders(
        <Player
          playbackPlatform={withoutDecodingInfo}
          mediaFileId="abcd"
          startPositionSeconds={12}
        />,
      )
      const video = await attachedVideo(choiceStreamUrl(1))
      loadMetadata(video)
      playheadAt(video, 73.25)
      pressPause(video)
      hls.destroy.mockImplementation(() => video.load())
      await pickQuality(user, '720p')
      await showingVideo(choiceStreamUrl(2))

      raiseHlsFatalError()
      await user.click(await screen.findByRole('button', { name: 'Retry playback' }))

      await waitFor(() => expect(hls.loadSource).toHaveBeenCalledWith(choiceStreamUrl(3)))
      loadMetadata(video)
      expect(log.filter((entry) => entry.startsWith('create'))).toEqual([
        'create AUTO at 12',
        'create HIGH_720P at 73.25',
        'create HIGH_720P at 12',
      ])
      expect(video.currentTime).toBe(12)
      expect(video.paused).toBe(false)
    })

    // The picked quality's stream loads its metadata, where the viewer may press Play or Pause, and
    // fails before its first frame.
    const failingBeforeItsFirstFrame =
      (press: (video: HTMLVideoElement) => void = () => undefined) =>
      async (video: HTMLVideoElement) => {
        await waitFor(() => expect(hls.loadSource).toHaveBeenCalledWith(choiceStreamUrl(2)))
        loadMetadata(video)
        press(video)
        raiseHlsFatalError()
      }

    it.each([
      {
        failure: 'the server refuses it',
        refuse: (creation: number) => (creation === 2 ? CAPACITY_REFUSED : null),
        leaveAtThePick: pressPause,
        fail: async () => {
          expect(await screen.findByRole('alert')).toHaveTextContent(CAPACITY_REFUSAL)
        },
        paused: true,
      },
      {
        failure: 'its stream fails before its first frame',
        refuse: () => null,
        leaveAtThePick: pressPause,
        fail: failingBeforeItsFirstFrame(),
        paused: true,
      },
      {
        failure: 'its stream fails before its first frame, after the viewer pressed Play',
        refuse: () => null,
        leaveAtThePick: pressPause,
        fail: failingBeforeItsFirstFrame(pressPlay),
        paused: false,
      },
      {
        failure: 'its stream fails before its first frame, after the viewer pressed Pause',
        refuse: () => null,
        leaveAtThePick: () => undefined,
        fail: failingBeforeItsFirstFrame(pressPause),
        paused: true,
      },
    ])(
      'shouldRetryThePickedQualityWhereTheViewerPickedItAsTheyLastLeftItWhenItNeverPlayed(failure: $failure)',
      async ({ refuse, leaveAtThePick, fail, paused }) => {
        const log = servePlaybackChoices({ refuse })
        const { user } = renderWithProviders(
          <Player
            playbackPlatform={withoutDecodingInfo}
            mediaFileId="abcd"
            startPositionSeconds={12}
          />,
        )
        const video = await attachedVideo(choiceStreamUrl(1))
        loadMetadata(video)
        playheadAt(video, 73.25)
        leaveAtThePick(video)
        hls.destroy.mockImplementation(() => video.load())
        await pickQuality(user, '720p')
        await fail(video)

        await user.click(await screen.findByRole('button', { name: 'Retry playback' }))

        await waitFor(() => expect(hls.loadSource).toHaveBeenCalledWith(choiceStreamUrl(3)))
        loadMetadata(video)
        expect(log.filter((entry) => entry.startsWith('create'))).toEqual([
          'create AUTO at 12',
          'create HIGH_720P at 73.25',
          'create HIGH_720P at 73.25',
        ])
        expect(video.currentTime).toBe(73.25)
        expect(video.paused).toBe(paused)
      },
    )

    it('shouldRetryTheStartingChoicePausedWhenTheViewerPausedItBeforeItsFirstFrame', async () => {
      const log = servePlaybackChoices()
      const { user } = renderWithProviders(
        <Player
          playbackPlatform={withoutDecodingInfo}
          mediaFileId="abcd"
          startPositionSeconds={12}
        />,
      )
      const video = await attachedVideo(choiceStreamUrl(1))
      hls.destroy.mockImplementation(() => video.load())
      loadMetadata(video)
      pressPause(video)
      raiseHlsFatalError()

      await user.click(await screen.findByRole('button', { name: 'Retry playback' }))

      await waitFor(() => expect(hls.loadSource).toHaveBeenCalledWith(choiceStreamUrl(2)))
      loadMetadata(video)
      expect(log.filter((entry) => entry.startsWith('create'))).toEqual([
        'create AUTO at 12',
        'create AUTO at 12',
      ])
      expect(video.currentTime).toBe(12)
      expect(video.paused).toBe(true)
    })

    it('shouldStartAtTheNewStartPositionInAutoWhenTheStartPositionChangesAfterAPick', async () => {
      const log = servePlaybackChoices()
      const { user } = renderWithProviders(<StartPositionHarness />)
      const video = await attachedVideo(choiceStreamUrl(1))
      loadMetadata(video)
      playheadAt(video, 73.25)
      await pickQuality(user, '720p')
      await attachedVideo(choiceStreamUrl(2))
      hls.destroy.mockImplementationOnce(() => video.load())

      await user.click(screen.getByRole('button', { name: 'Start at 120' }))

      await waitFor(() => expect(hls.loadSource).toHaveBeenCalledWith(choiceStreamUrl(3)))
      loadMetadata(video)
      expect(video.currentTime).toBe(120)
      expect(log.filter((entry) => entry.startsWith('create'))).toEqual([
        'create AUTO at 12',
        'create HIGH_720P at 73.25',
        'create AUTO at 120',
      ])
    })

    it('shouldStartTheNextMediaFileInAutoFromItsOwnStartAfterAPick', async () => {
      const log = servePlaybackChoices()
      const { user } = renderWithProviders(<Harness />)
      const video = await attachedVideo(choiceStreamUrl(1))
      loadMetadata(video)
      playheadAt(video, 73.25)
      await pickQuality(user, '720p')
      await attachedVideo(choiceStreamUrl(2))
      hls.destroy.mockImplementationOnce(() => video.load())

      await user.click(screen.getByRole('button', { name: 'Next' }))

      await waitFor(() => expect(hls.loadSource).toHaveBeenCalledWith(choiceStreamUrl(3)))
      loadMetadata(video)
      expect(video.currentTime).toBe(0)
      expect(log.filter((entry) => entry.startsWith('create'))).toEqual([
        'create AUTO',
        'create HIGH_720P at 73.25',
        'create AUTO',
      ])
      expect(screen.getByRole('button', { name: 'Quality: Auto' })).toBeInTheDocument()
    })
  })
  describe('real end of a short copy', () => {
    it('shouldEndPlaybackWhenAStallFindsTheRealEndInThePlaybackStatus', async () => {
      const { reports, video } = await playTheShortCopy({ namedOnAttach: false })

      // The server holds the request past the real end, so the element stalls without an error.
      stallAt(video, REAL_END_SECONDS - 2)

      await waitFor(() => expect(video.paused).toBe(true))
      await waitFor(() =>
        expect(reports.at(-1)).toEqual({
          sessionId: 'sess-1',
          positionSeconds: REAL_END_SECONDS,
          state: 'STOPPED',
        }),
      )
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(hls.destroy).not.toHaveBeenCalled()
    })

    it('shouldReadOnceForAStallAndStopAtThePushedEndWithoutReadingForInitialBuffering', async () => {
      const { reports, video } = await playTheShortCopy({
        namedOnAttach: false,
        showingFirstFrame: false,
      })
      const reads = serveAStatusWithoutARealEnd()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      stallAt(video, 0)
      await act(async () => vi.advanceTimersByTimeAsync(2_000))
      expect(reads()).toBe(0)
      loadFirstFrame(video)
      fireEvent(video, new Event('playing'))
      stallAt(video, REAL_END_SECONDS - 2)
      stallAt(video, REAL_END_SECONDS - 2)
      await act(async () => vi.advanceTimersByTimeAsync(8_000))
      expect(reads()).toBe(1)
      const ended = readyPlaybackSession({
        streamSession: { ...SESSION, mediaEndSeconds: REAL_END_SECONDS },
      })
      await publishPlayback(ended)
      await publishPlayback(ended)
      await act(async () => vi.advanceTimersByTimeAsync(60_000))
      expect(video.paused).toBe(true)
      expect(reads()).toBe(1)
      expect(reports.filter(({ state }) => state === 'STOPPED')).toEqual([
        { sessionId: SESSION.id, positionSeconds: REAL_END_SECONDS, state: 'STOPPED' },
      ])
      expect(hls.loadSource).toHaveBeenCalledOnce()
    })

    it('shouldCancelTheStallReadWhenTheStreamResumesBeforeItAnswers', async () => {
      const { video } = await playTheShortCopy({ namedOnAttach: false })
      const started = deferred()
      const cancelled = vi.fn()
      server.use(
        graphql.query('PlaybackSession', ({ request }) => {
          request.signal.addEventListener('abort', cancelled)
          started.resolve()
          return new Promise<never>(() => undefined)
        }),
      )
      stallAt(video, REAL_END_SECONDS - 2)
      await started.promise
      fireEvent(video, new Event('playing'))
      expect(cancelled).toHaveBeenCalledOnce()
    })

    it('shouldKeepWaitingAndReadTheStatusOnceWhenAStallFindsNoRealEnd', async () => {
      const { video } = await playTheShortCopy({ namedOnAttach: false })
      const statusReads = serveAStatusWithoutARealEnd()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      stallAt(video, REAL_END_SECONDS - 2)
      await act(async () => vi.advanceTimersByTimeAsync(30_000))

      expect(statusReads()).toBe(1)
      expect(video.paused).toBe(false)
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    it('shouldKeepWaitingWhenAStallFindsARealEndOnlyForAnotherStream', async () => {
      const { video } = await playTheShortCopy({ namedOnAttach: false })
      const replacement = { ...SESSION, id: 'sess-2', mediaEndSeconds: REAL_END_SECONDS }
      server.use(
        graphql.query('PlaybackSession', () =>
          HttpResponse.json({
            data: { playbackSession: readyPlaybackSession({ streamSession: replacement }) },
          }),
        ),
      )
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      stallAt(video, REAL_END_SECONDS - 2)
      await act(async () => vi.advanceTimersByTimeAsync(30_000))

      expect(video.paused).toBe(false)
    })

    it('shouldPlayOnToTheRealEndWhenAHeldSegmentTimesOutWhileThePausedViewerHasMediaBuffered', async () => {
      const { video } = await playTheShortCopy({ namedOnAttach: false })
      act(() => video.pause())
      playheadAt(video, REAL_END_SECONDS - 20)
      setReadyState(video, HTMLMediaElement.HAVE_ENOUGH_DATA)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      timeOutTheNextSegment()
      await act(async () => vi.advanceTimersByTimeAsync(30_000))
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      await act(() => video.play())
      playheadAt(video, REAL_END_SECONDS)

      expect(video.paused).toBe(true)
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    it('shouldShowTheFailureAtTheStatusDeadlineWhenAStallsStatusReadNeverAnswers', async () => {
      const { video } = await playTheShortCopy({ namedOnAttach: false })
      server.use(graphql.query('PlaybackSession', () => new Promise<never>(() => undefined)))
      stallAt(video, REAL_END_SECONDS - 20)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      timeOutTheNextSegment()
      await act(async () => vi.advanceTimersByTimeAsync(29_000))
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      await act(async () => vi.advanceTimersByTimeAsync(1_000))

      expect(screen.getByRole('alert')).toHaveTextContent("Playback couldn't start.")
    })

    it('shouldReadNoStatusWhileHlsJsRetriesASegmentThatTimedOut', async () => {
      const { video } = await playTheShortCopy({ namedOnAttach: false })
      const statusReads = serveAStatusWithoutARealEnd()
      setReadyState(video, HTMLMediaElement.HAVE_ENOUGH_DATA)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      timeOutTheNextSegment({ fatal: false })
      await act(async () => vi.advanceTimersByTimeAsync(30_000))

      expect(statusReads()).toBe(0)
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    it('shouldShowTheFailureWhenASegmentTimesOutAndTheStatusNamesNoRealEnd', async () => {
      const { video } = await playTheShortCopy({ namedOnAttach: false })
      serveAStatusWithoutARealEnd()
      playheadAt(video, REAL_END_SECONDS - 20)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      timeOutTheNextSegment()
      // The server may still replace the stream until the status check's deadline.
      await act(async () => vi.advanceTimersByTimeAsync(29_000))
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      await act(async () => vi.advanceTimersByTimeAsync(1_000))

      expect(screen.getByRole('alert')).toHaveTextContent("Playback couldn't start.")
    })

    it('shouldEndAtTheRealEndThatTheAttachedAttemptNames', async () => {
      const { video } = await playTheShortCopy()

      playheadAt(video, REAL_END_SECONDS - 1)
      expect(video.paused).toBe(false)
      playheadAt(video, REAL_END_SECONDS)

      expect(video.paused).toBe(true)
    })

    it('shouldReportStoppedAtTheRealEnd', async () => {
      const { reports, video } = await playTheShortCopy()

      playheadAt(video, REAL_END_SECONDS + 0.4)
      // The element reports its playhead again as it pauses there.
      playheadAt(video, REAL_END_SECONDS + 0.4)

      await waitFor(() =>
        expect(reports.at(-1)).toEqual({
          sessionId: 'sess-1',
          positionSeconds: REAL_END_SECONDS,
          state: 'STOPPED',
        }),
      )
      expect(reports.filter((report) => report.state === 'STOPPED')).toHaveLength(1)
    })

    it('shouldEndAtAStallWithinOneSegmentOfTheRealEnd', async () => {
      const { reports, video } = await playTheShortCopy()

      stallAt(video, REAL_END_SECONDS - 5)

      expect(video.paused).toBe(true)
      await waitFor(() =>
        expect(reports.at(-1)).toEqual({
          sessionId: 'sess-1',
          positionSeconds: REAL_END_SECONDS,
          state: 'STOPPED',
        }),
      )
    })

    it('shouldKeepWaitingAtAStallMoreThanOneSegmentBeforeTheRealEnd', async () => {
      const { video } = await playTheShortCopy()

      stallAt(video, REAL_END_SECONDS - 7)

      expect(video.paused).toBe(false)
    })

    it('shouldPlayTheLastSecondsWhenTheViewerSeeksCloseToTheRealEnd', async () => {
      const { video } = await playTheShortCopy()
      Object.defineProperty(video, 'seeking', { value: true, configurable: true })

      stallAt(video, REAL_END_SECONDS - 3)

      expect(video.paused).toBe(false)
    })

    it('shouldPlayTheLastSecondsWhenTheSeeksWaitingEventFiresAfterTheSeekCompletes', async () => {
      const { video } = await playTheShortCopy()
      fireEvent(video, new Event('seeking'))
      playheadAt(video, REAL_END_SECONDS - 3)
      setReadyState(video, HTMLMediaElement.HAVE_CURRENT_DATA)

      // The browser queued the seek's waiting event and finished the seek before firing it.
      fireEvent(video, new Event('seeked'))
      fireEvent(video, new Event('waiting'))

      expect(video.paused).toBe(false)
      // Once playback resumes, a stall is a stall again.
      fireEvent(video, new Event('playing'))
      stallAt(video, REAL_END_SECONDS - 1)
      expect(video.paused).toBe(true)
    })

    it('shouldEndAtAStallWithinOneSegmentAfterASeekWithinTheBuffer', async () => {
      const { video } = await playTheShortCopy()
      fireEvent(video, new Event('seeking'))
      playheadAt(video, REAL_END_SECONDS - 20)
      // The media at the seek was buffered, so playback goes on without a playing event.
      setReadyState(video, HTMLMediaElement.HAVE_ENOUGH_DATA)
      fireEvent(video, new Event('seeked'))

      stallAt(video, REAL_END_SECONDS - 1)

      expect(video.paused).toBe(true)
    })

    it('shouldShowNoFailureWhenAHeldSegmentPastTheRealEndTimesOut', async () => {
      const { video } = await playTheShortCopy()
      playheadAt(video, REAL_END_SECONDS - 20)
      setReadyState(video, HTMLMediaElement.HAVE_ENOUGH_DATA)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      timeOutTheNextSegment()
      await act(async () => vi.advanceTimersByTimeAsync(30_000))

      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(hls.destroy).not.toHaveBeenCalled()
      expect(video.paused).toBe(false)
    })

    it('shouldEndInsteadOfFailingWhenTheStreamFailsWithinOneSegmentOfTheRealEnd', async () => {
      const { video } = await playTheShortCopy()
      playheadAt(video, REAL_END_SECONDS - 4)

      raiseHlsFatalError()

      expect(video.paused).toBe(true)
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(hls.destroy).not.toHaveBeenCalled()
    })

    it('shouldEndWithoutAFailureWhenASegmentTimesOutWithinOneSegmentOfTheRealEndAndTheServerIsUnavailable', async () => {
      const { video } = await playTheShortCopy()
      server.use(
        graphql.query('PlaybackSession', () =>
          HttpResponse.json({ errors: [{ message: 'Server unavailable' }] }),
        ),
      )
      playheadAt(video, REAL_END_SECONDS - 4)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      timeOutTheNextSegment()
      await act(async () => vi.advanceTimersByTimeAsync(30_000))

      expect(video.paused).toBe(true)
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    it('shouldShowTheFailureWhenTheStreamFailsLongBeforeTheRealEnd', async () => {
      const { video } = await playTheShortCopy()
      playheadAt(video, REAL_END_SECONDS - 60)

      raiseHlsFatalError()

      expect(await screen.findByRole('alert')).toHaveTextContent("Playback couldn't start.")
    })

    it('shouldEndInsteadOfReportingAFormatFailureWithinOneSegmentOfTheRealEnd', async () => {
      const failures: unknown[] = []
      server.use(
        graphql.mutation('ReportPlaybackFormatFailure', ({ variables }) => {
          failures.push(variables)
          return HttpResponse.json({ errors: [{ message: 'Unexpected format report' }] })
        }),
      )
      const { video } = await playTheShortCopy()
      playheadAt(video, REAL_END_SECONDS - 3)

      refuseTheStreamsFormat()

      expect(video.paused).toBe(true)
      expect(failures).toEqual([])
      expect(hls.destroy).not.toHaveBeenCalled()
    })

    it('shouldEndAtTheRealEndThatTheServerAnswersAFormatFailureReportWith', async () => {
      const shortStream = { ...SESSION, mediaEndSeconds: REAL_END_SECONDS }
      server.use(
        graphql.mutation('ReportPlaybackFormatFailure', () =>
          HttpResponse.json({
            data: {
              reportPlaybackFormatFailure: {
                playbackSession: readyPlaybackSession({ streamSession: shortStream }),
                userErrors: [],
              },
            },
          }),
        ),
      )
      const { video } = await playTheShortCopy({ namedOnAttach: false })
      playheadAt(video, REAL_END_SECONDS - 30)
      hls.destroy.mockImplementation(() => video.load())

      refuseTheStreamsFormat()
      await waitFor(() => expect(hls.loadSource).toHaveBeenCalledTimes(2))
      loadMetadata(video)
      playheadAt(video, REAL_END_SECONDS)

      expect(video.paused).toBe(true)
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expectNoCaution(qualityChip())
    })

    it('shouldReportStoppedOnceWhenTheElementAlsoEndsAtTheRealEnd', async () => {
      const { reports, video } = await playTheShortCopy()

      playheadAt(video, REAL_END_SECONDS)
      fireEvent(video, new Event('ended'))

      await waitFor(() =>
        expect(reports.at(-1)).toEqual({
          sessionId: 'sess-1',
          positionSeconds: REAL_END_SECONDS,
          state: 'STOPPED',
        }),
      )
      expect(reports.filter((report) => report.state === 'STOPPED')).toHaveLength(1)
    })

    it('shouldAttachTheStreamAgainWhenAStreamThatStoppedBeforeTheRealEndRunsOutAfterASeek', async () => {
      const { video } = await playTheShortCopy({ namedOnAttach: false })
      playheadAt(video, REAL_END_SECONDS - 20)
      timeOutTheNextSegment()
      hls.destroy.mockImplementation(() => video.load())
      // The viewer seeks back out of the buffer while the status check is on its way.
      stallAt(video, 600)

      await waitFor(() => expect(hls.loadSource).toHaveBeenCalledTimes(2))
      loadMetadata(video)

      expect(video.currentTime).toBe(600)
      expect(video.paused).toBe(false)
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      // The stream attached again loads by itself.
      stallAt(video, 900)
      expect(hls.loadSource).toHaveBeenCalledTimes(2)
    })

    it('shouldShowTheFailureWhenTheStreamAttachedAgainStopsBeforeItsFirstFrame', async () => {
      const { video } = await playTheShortCopy({ namedOnAttach: false })
      playheadAt(video, REAL_END_SECONDS - 20)
      timeOutTheNextSegment()
      hls.destroy.mockImplementation(() => video.load())
      stallAt(video, 600)
      await waitFor(() => expect(hls.loadSource).toHaveBeenCalledTimes(2))
      loadMetadata(video)

      timeOutTheNextSegment()

      expect(await screen.findByRole('alert')).toHaveTextContent("Playback couldn't start.")
      expect(hls.loadSource).toHaveBeenCalledTimes(2)
    })

    it('shouldKeepAPausedViewerPausedWhenTheStreamThatStoppedAttachesAgainAtTheirSeek', async () => {
      const { video } = await playTheShortCopy({ namedOnAttach: false })
      playheadAt(video, REAL_END_SECONDS - 20)
      timeOutTheNextSegment()
      hls.destroy.mockImplementation(() => video.load())
      act(() => video.pause())
      playheadAt(video, 600)
      setReadyState(video, HTMLMediaElement.HAVE_METADATA)

      await waitFor(() => expect(hls.loadSource).toHaveBeenCalledTimes(2))
      loadMetadata(video)

      expect(video.currentTime).toBe(600)
      expect(video.paused).toBe(true)
    })

    it.each([
      {
        learnedFrom: 'a held segment request that timed out',
        learn: () => timeOutTheNextSegment(),
        attachments: 2,
      },
      {
        learnedFrom: 'a stall',
        learn: (video: HTMLVideoElement) => stallAt(video, REAL_END_SECONDS - 20),
        attachments: 1,
      },
      {
        // A 503 that came while the copy still ran, before the server knew the real end.
        learnedFrom: 'a 503 that hls.js retries',
        learn: () => answerTheNextSegmentWith503({ fatal: false }),
        attachments: 1,
      },
    ])(
      'shouldAttachTheStreamAgainWhenTheViewerSeeksOutOfTheBufferOnlyIfTheStreamStopped(real end learned from $learnedFrom)',
      async ({ learn, attachments }) => {
        const { video } = await playTheShortCopy({ namedOnAttach: false })
        playheadAt(video, REAL_END_SECONDS - 20)
        setReadyState(video, HTMLMediaElement.HAVE_ENOUGH_DATA)
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        learn(video)
        await act(async () => vi.advanceTimersByTimeAsync(30_000))
        // Only the end learned above can end playback below.
        serveAStatusWithoutARealEnd()
        hls.destroy.mockImplementation(() => video.load())

        stallAt(video, 600)

        expect(hls.loadSource).toHaveBeenCalledTimes(attachments)
        playheadAt(video, REAL_END_SECONDS)
        expect(video.paused).toBe(true)
      },
    )

    it('shouldKeepTheEndAsTheLastReportWhenTheBrowserFiresItsPauseEventsLate', async () => {
      const { reports, video } = await playTheShortCopy()
      // A browser's pause() queues its timeupdate and pause events rather than firing them inside.
      Object.defineProperty(video, 'pause', {
        configurable: true,
        value: () => {
          Object.defineProperty(video, 'paused', {
            value: true,
            writable: true,
            configurable: true,
          })
          queueMicrotask(() => {
            fireEvent(video, new Event('timeupdate'))
            fireEvent(video, new Event('pause'))
          })
        },
      })

      stallAt(video, REAL_END_SECONDS - 5)

      await waitFor(() =>
        expect(reports.at(-1)).toEqual({
          sessionId: 'sess-1',
          positionSeconds: REAL_END_SECONDS,
          state: 'STOPPED',
        }),
      )
      await act(async () => cleanup())
      await waitFor(() =>
        expect(reports.filter((report) => report.state === 'STOPPED')).toHaveLength(1),
      )
      expect(reports.at(-1)?.positionSeconds).toBe(REAL_END_SECONDS)
      expect(reports.filter((report) => report.state === 'PAUSED')).toEqual([])
    })

    it('shouldShowNoFailureWhenAStatusCheckFailsAfterPlaybackEndedAtTheRealEnd', async () => {
      const { video } = await playTheShortCopy()
      const answered = deferred()
      server.use(
        graphql.query('PlaybackSession', async () => {
          await answered.promise
          return HttpResponse.json({ errors: [{ message: 'Server unavailable' }] })
        }),
      )
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      timeOutTheNextSegment()

      playheadAt(video, REAL_END_SECONDS)
      answered.resolve()
      await act(async () => vi.advanceTimersByTimeAsync(30_000))

      expect(video.paused).toBe(true)
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(hls.destroy).not.toHaveBeenCalled()
    })

    it('shouldKeepWaitingForTheFirstFrameWhenPlaybackStartsWithinOneSegmentOfTheRealEnd', async () => {
      const { video } = await playTheShortCopy({ showingFirstFrame: false })

      stallAt(video, REAL_END_SECONDS - 3)

      expect(video.paused).toBe(false)
    })

    it('shouldEndAtTheRealEndWhenPlaybackStartsPastItBeforeTheFirstFrame', async () => {
      const { video } = await playTheShortCopy({ showingFirstFrame: false })
      // The seek past the real end waits for media that never comes, so no timeupdate follows it.
      Object.defineProperty(video, 'seeking', { value: true, configurable: true })
      video.currentTime = REAL_END_SECONDS + 5

      fireEvent(video, new Event('waiting'))

      expect(video.paused).toBe(true)
    })

    it('shouldKeepWaitingForTheFirstFrameOfTheStreamAttachedAgainWithinOneSegmentOfTheRealEnd', async () => {
      const { video } = await playTheShortCopy()
      playheadAt(video, REAL_END_SECONDS)
      playheadAt(video, REAL_END_SECONDS - 3)
      hls.destroy.mockImplementation(() => video.load())
      await act(() => video.play())
      loadMetadata(video)

      stallAt(video, REAL_END_SECONDS - 3)

      expect(video.paused).toBe(false)
    })

    it('shouldShowNoStartupFailureWhenPlaybackEndsAtTheRealEndBeforeTheFirstFrame', async () => {
      hls.supported = false
      serveACopyThatRanShort({ namedOnAttach: true })
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      await act(async () => vi.advanceTimersByTimeAsync(0))
      const video = await nativeVideo()
      loadMetadata(video)

      stallAt(video, REAL_END_SECONDS)
      await act(async () => vi.advanceTimersByTimeAsync(30_000))

      expect(video.paused).toBe(true)
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    it('shouldShowTheStartupFailureWhenTheStreamAttachedAgainAfterTheRealEndNeverLoads', async () => {
      const { video } = await playTheShortCopy()
      playheadAt(video, REAL_END_SECONDS)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      await act(() => video.play())
      await act(async () => vi.advanceTimersByTimeAsync(30_000))

      expect(screen.getByRole('alert')).toHaveTextContent('Playback is taking too long to start.')
    })

    it('shouldPlayOnWhenAWaitingEventArrivesAfterTheMediaHasCome', async () => {
      const { video } = await playTheShortCopy()
      playheadAt(video, REAL_END_SECONDS - 3)
      // The browser queued the event while the element waited; the data came before it fired.
      setReadyState(video, HTMLMediaElement.HAVE_ENOUGH_DATA)

      fireEvent(video, new Event('waiting'))

      expect(video.paused).toBe(false)
    })

    it('shouldEndAtTheRealEndWhenTheViewerSeeksPastItAndTheStatusCheckNamesItDuringTheSeek', async () => {
      const { video } = await playTheShortCopy({ namedOnAttach: false })
      playheadAt(video, REAL_END_SECONDS - 20)
      setReadyState(video, HTMLMediaElement.HAVE_ENOUGH_DATA)
      timeOutTheNextSegment()
      // The seek waits for media past the real end, which never comes.
      Object.defineProperty(video, 'seeking', { value: true, configurable: true })
      stallAt(video, REAL_END_SECONDS + 5)

      await waitFor(() => expect(video.paused).toBe(true))
      expect(hls.loadSource).toHaveBeenCalledTimes(1)
    })

    it('shouldLetASeekCloseToTheEndPlayWhenTheStatusNamesTheEndDuringIt', async () => {
      const { video } = await playTheShortCopy({ namedOnAttach: false })
      Object.defineProperty(video, 'seeking', { value: true, configurable: true })
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      // The seek's own wait reads the status, which names the real end while the seek goes on.
      stallAt(video, REAL_END_SECONDS - 3)
      await act(async () => vi.advanceTimersByTimeAsync(30_000))

      expect(video.paused).toBe(false)
      Object.defineProperty(video, 'seeking', { value: false, configurable: true })
      fireEvent(video, new Event('waiting'))
      expect(video.paused).toBe(true)
    })

    it.each([
      { failure: 'a fatal stream error', fail: raiseHlsFatalError },
      { failure: 'a held segment request that timed out', fail: () => timeOutTheNextSegment() },
      { failure: 'a format failure', fail: refuseTheStreamsFormat },
    ])(
      'shouldAttachTheStreamAgainWhenTheViewerPlaysAfterAFailureEndedPlayback($failure)',
      async ({ fail }) => {
        const { video } = await playTheShortCopy()
        playheadAt(video, REAL_END_SECONDS - 4)
        fail()
        await waitFor(() => expect(video.paused).toBe(true))
        hls.destroy.mockImplementation(() => video.load())

        await act(() => video.play())

        expect(hls.loadSource).toHaveBeenCalledTimes(2)
        loadMetadata(video)
        expect(video.currentTime).toBe(0)
        expect(video.paused).toBe(false)
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      },
    )

    it('shouldShowNoFailureWhenTheStreamFailsAfterTheViewerSeeksBackFromTheRealEnd', async () => {
      const { video } = await playTheShortCopy()
      stallAt(video, REAL_END_SECONDS - 2)
      playheadAt(video, 600)

      raiseHlsFatalError()

      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(hls.destroy).not.toHaveBeenCalled()
    })

    it('shouldKeepALearnedRealEndWhenTheStoppedStreamAttachesAgain', async () => {
      const { video } = await playTheShortCopy({ namedOnAttach: false })
      playheadAt(video, REAL_END_SECONDS - 100)
      stallAt(video, REAL_END_SECONDS - 4)
      await waitFor(() => expect(video.paused).toBe(true))
      raiseHlsFatalError()
      hls.destroy.mockImplementation(() => video.load())
      await act(() => video.play())
      loadMetadata(video)

      playheadAt(video, REAL_END_SECONDS)

      expect(video.paused).toBe(true)
    })

    // The server names the real end at once, so no stream attaches. As in a browser, the element that
    // the viewer plays then goes on playing once a stream comes, and fires no second play event.
    async function endBeforeAnyStreamAttaches() {
      const reports = serveSession({ ...SESSION, mediaEndSeconds: REAL_END_SECONDS })
      const { user } = renderWithProviders(
        <Player
          playbackPlatform={withoutDecodingInfo}
          mediaFileId="abcd"
          startPositionSeconds={REAL_END_SECONDS + 5}
        />,
      )
      await waitFor(() => expect(reports.at(-1)?.state).toBe('STOPPED'))
      const video = fakeMedia(renderedVideo())
      hls.destroy.mockImplementation(() => video.load())
      return { user, video }
    }

    // Unlike attachedVideo(), leaves the element as the player left it.
    async function streamAttached() {
      await waitFor(() => expect(hls.loadSource).toHaveBeenCalledWith(STREAM_URL))
    }

    it.each([
      {
        press: 'the Play button',
        play: (user: UserEvent) => user.click(screen.getByRole('button', { name: 'Play' })),
      },
      { press: 'Space', play: (user: UserEvent) => user.keyboard(' ') },
    ])(
      'shouldPlayFromTheTopWhenTheViewerPlaysAfterAStartPastTheRealEnd(presses $press)',
      async ({ play }) => {
        const { user, video } = await endBeforeAnyStreamAttaches()
        const created = recordCreatedSessions()

        await play(user)
        await streamAttached()
        loadMetadata(video)

        expect(created).toHaveLength(1)
        expect(created[0]?.startPositionSeconds).toBeUndefined()
        expect(video).toMatchObject({ currentTime: 0, paused: false })
      },
    )

    const TAKEOVERS = [
      {
        takeover: 'a replacement',
        takeOver: async () => {
          await publishPlayback(
            readyPlaybackSession({
              id: `playback-${SESSION.id}`,
              streamSession: replacementStream(1),
            }),
          )
          return attachedVideo(replacementStream(1).streamUrl)
        },
      },
      {
        takeover: 'a restored page',
        takeOver: async () => {
          hls.loadSource.mockClear()
          hideThePage({ persisted: true })
          restoreThePage()
          return attachedVideo()
        },
      },
    ]

    it.each(TAKEOVERS)(
      'shouldPlayOnWhenAnotherStreamTakesOverAfterThatPlay($takeover)',
      async ({ takeOver }) => {
        const { user, video: first } = await endBeforeAnyStreamAttaches()
        recordCreatedSessions()
        await user.click(screen.getByRole('button', { name: 'Play' }))
        await streamAttached()
        loadMetadata(first)
        playheadAt(first, 30)

        const video = await takeOver()
        loadMetadata(video)

        expect(video).toMatchObject({ currentTime: 30, paused: false })
      },
    )

    it.each(TAKEOVERS)(
      'shouldStayPausedWhenTheViewerPausedBeforeTheStreamOfThatPlayAttached($takeover)',
      async ({ takeOver }) => {
        const { user, video: first } = await endBeforeAnyStreamAttaches()
        const answered = deferred()
        server.use(
          graphql.mutation('CreatePlaybackSession', async () => {
            await answered.promise
            return HttpResponse.json({
              data: {
                createPlaybackSession: {
                  playbackSession: readyPlaybackSession({ streamSession: SESSION }),
                  userErrors: [],
                },
              },
            })
          }),
        )
        await user.click(screen.getByRole('button', { name: 'Play' }))

        // As a media key does while the player's own controls wait for the stream.
        act(() => first.pause())
        answered.resolve()
        await streamAttached()
        loadMetadata(first)
        const pausedAtFirst = first.paused
        const video = await takeOver()
        loadMetadata(video)

        expect(pausedAtFirst).toBe(true)
        expect(video.paused).toBe(true)
      },
    )

    it.each([
      {
        failure: 'the request fails',
        answer: networkFailure,
        failAfter: async (play: () => void) => {
          play()
          await screen.findByRole('alert')
        },
      },
      {
        failure: 'no answer comes',
        answer: () => new Promise<never>(() => undefined),
        failAfter: async (play: () => void) => {
          vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
          play()
          await act(async () => vi.advanceTimersByTimeAsync(PLAYBACK_START_TIMEOUT_MS))
          vi.useRealTimers()
        },
      },
    ])(
      'shouldStopTheElementThatTheViewerPlayedWhenThePlaybackOfThatPlayFails($failure)',
      async ({ answer, failAfter }) => {
        await endBeforeAnyStreamAttaches()
        server.use(graphql.mutation('CreatePlaybackSession', answer))

        await failAfter(() => {
          fireEvent.click(screen.getByRole('button', { name: 'Play' }))
          expect(screen.getByRole('progressbar', { name: 'Buffering' })).toBeInTheDocument()
        })

        expect(screen.getByRole('alert')).toBeInTheDocument()
        expect(screen.queryByRole('progressbar', { name: 'Buffering' })).not.toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled()
      },
    )

    it('shouldPlayFromTheTopWhenTheViewerRetriesAfterThePlaybackOfThatPlayFailed', async () => {
      const { user, video } = await endBeforeAnyStreamAttaches()
      server.use(graphql.mutation('CreatePlaybackSession', networkFailure))
      await user.click(screen.getByRole('button', { name: 'Play' }))
      await screen.findByRole('alert')
      const created = recordCreatedSessions()

      await user.click(screen.getByRole('button', { name: 'Retry playback' }))
      await streamAttached()
      loadMetadata(video)

      expect(created).toHaveLength(1)
      expect(created[0]?.startPositionSeconds).toBeUndefined()
      expect(video).toMatchObject({ currentTime: 0, paused: false })
    })

    // Play after an end without a stream starts from the top, so a start from before it is over.
    describe('and Retry after the viewer started again from the top', () => {
      const SHORT_COPY = { ...SESSION, id: 'sess-short', mediaEndSeconds: REAL_END_SECONDS }

      async function playPastTheEndFrom600() {
        serveSession()
        const { user } = renderWithProviders(
          <Player
            playbackPlatform={withoutDecodingInfo}
            mediaFileId="abcd"
            startPositionSeconds={600}
          />,
        )
        const video = await showingVideo(STREAM_URL)
        hls.destroy.mockImplementation(() => video.load())
        playheadAt(video, REAL_END_SECONDS + 5)
        return { user, video }
      }

      const ENDS = [
        {
          end: 'a replacement',
          reachTheEnd: async () => {
            await publishPlayback(
              readyPlaybackSession({ id: `playback-${SESSION.id}`, streamSession: SHORT_COPY }),
            )
          },
        },
        {
          end: 'a picked quality',
          reachTheEnd: async (user: UserEvent) => {
            serveSession(SHORT_COPY)
            await pickQuality(user, 'Original')
          },
        },
      ]

      async function endWithoutAStream(reachTheEnd: (user: UserEvent) => Promise<void>) {
        const { user, video } = await playPastTheEndFrom600()
        await reachTheEnd(user)
        await waitFor(() => expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled())
        expect(renderedVideo().paused).toBe(true)
        return { user, video }
      }

      it.each(ENDS)(
        'shouldStartFromTheTopWhenThatPlaybackFailedBeforeItPlayed($end)',
        async ({ reachTheEnd }) => {
          const { user, video } = await endWithoutAStream(reachTheEnd)
          server.use(graphql.mutation('CreatePlaybackSession', networkFailure))
          await user.click(screen.getByRole('button', { name: 'Play' }))
          await screen.findByRole('alert')
          const created = recordCreatedSessions()
          hls.loadSource.mockClear()

          await user.click(screen.getByRole('button', { name: 'Retry playback' }))
          await streamAttached()
          loadMetadata(video)

          expect(created).toHaveLength(1)
          expect(created[0]?.startPositionSeconds).toBeUndefined()
          expect(video).toMatchObject({ currentTime: 0, paused: false })
        },
      )

      it.each(ENDS)(
        'shouldStayPausedWhenTheViewerPausedThatPlaybackBeforeItFailed($end)',
        async ({ reachTheEnd }) => {
          const { user, video } = await endWithoutAStream(reachTheEnd)
          const answered = deferred()
          server.use(
            graphql.mutation('CreatePlaybackSession', async () => {
              await answered.promise
              return networkFailure()
            }),
          )
          await user.click(screen.getByRole('button', { name: 'Play' }))
          act(() => video.pause())
          answered.resolve()
          await screen.findByRole('alert')
          const created = recordCreatedSessions()
          hls.loadSource.mockClear()

          await user.click(screen.getByRole('button', { name: 'Retry playback' }))
          await streamAttached()
          loadMetadata(video)

          expect(created[0]?.startPositionSeconds).toBeUndefined()
          expect(video).toMatchObject({ currentTime: 0, paused: true })
        },
      )

      it.each(ENDS)(
        'shouldStartFromTheTopWhenThatPlaybackFailedAfterItPlayed($end)',
        async ({ reachTheEnd }) => {
          const { user, video } = await endWithoutAStream(reachTheEnd)
          const created = recordCreatedSessions()
          hls.loadSource.mockClear()
          await user.click(screen.getByRole('button', { name: 'Play' }))
          await streamAttached()
          loadMetadata(video)
          loadFirstFrame(video)
          playheadAt(video, 30)
          raiseHlsFatalError()
          await screen.findByRole('alert')

          await user.click(screen.getByRole('button', { name: 'Retry playback' }))
          await waitFor(() => expect(created).toHaveLength(2))

          expect(created[1]?.startPositionSeconds).toBeUndefined()
        },
      )
    })

    // The server holds the first segment that a start past the real end asks for, and publishes the
    // end once a job attempt has run past it, so no frame ever shows.
    describe('published while playback past it waits for its first frame', () => {
      const PAST_THE_REAL_END_SECONDS = REAL_END_SECONDS + 10
      const PLAYBACK_ID = `playback-${SESSION.id}`

      async function startAt(seconds: number): Promise<HTMLVideoElement> {
        renderWithProviders(
          <Player
            playbackPlatform={withoutDecodingInfo}
            mediaFileId="abcd"
            startPositionSeconds={seconds}
          />,
        )
        const video = await attachedVideo()
        hls.destroy.mockImplementation(() => video.load())
        return video
      }

      // `reach` takes the viewer past the end on the first stream, which the server then replaces.
      async function replaceTheStreamOnceTheViewer(reach: (video: HTMLVideoElement) => void) {
        const video = await startAt(600)
        loadMetadata(video)
        loadFirstFrame(video)
        reach(video)
        await publishStream(replacementStream(1))
        return attachedVideo(replacementStream(1).streamUrl)
      }

      async function publishStream(streamSession: StreamSessionFields) {
        await publishPlayback(readyPlaybackSession({ id: PLAYBACK_ID, streamSession }))
      }

      function playPastTheRealEnd(video: HTMLVideoElement) {
        playheadAt(video, PAST_THE_REAL_END_SECONDS)
      }

      // The seek waits for media that the stream never sends, so it never completes.
      function seekPastTheRealEndWhilePaused(video: HTMLVideoElement) {
        act(() => video.pause())
        video.currentTime = PAST_THE_REAL_END_SECONDS
        setReadyState(video, HTMLMediaElement.HAVE_METADATA)
        fireEvent(video, new Event('seeking'))
      }

      const STARTS_WITH_NOTHING_LEFT = [
        {
          start: 'a first load',
          stream: SESSION,
          begin: () => startAt(PAST_THE_REAL_END_SECONDS),
        },
        {
          start: 'a first load exactly at the end',
          stream: SESSION,
          begin: () => startAt(REAL_END_SECONDS),
        },
        {
          start: 'a replacement after the viewer played there',
          stream: replacementStream(1),
          begin: () => replaceTheStreamOnceTheViewer(playPastTheRealEnd),
        },
        {
          start: 'a replacement after the viewer sought there while paused',
          stream: replacementStream(1),
          begin: () => replaceTheStreamOnceTheViewer(seekPastTheRealEndWhilePaused),
        },
      ]

      it.each(STARTS_WITH_NOTHING_LEFT)(
        'shouldEndAtTheRealEndWhenItPrecedesTheStart($start)',
        async ({ stream, begin }) => {
          const reports = serveSession()
          await begin()
          vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

          await publishStream({ ...stream, mediaEndSeconds: REAL_END_SECONDS })

          await vi.waitFor(() =>
            expect(reports.at(-1)).toEqual({
              sessionId: stream.id,
              positionSeconds: REAL_END_SECONDS,
              state: 'STOPPED',
            }),
          )
          await act(async () => vi.advanceTimersByTimeAsync(PLAYBACK_START_TIMEOUT_MS))
          expect(screen.queryByRole('alert')).not.toBeInTheDocument()
        },
      )

      it.each(STARTS_WITH_NOTHING_LEFT)(
        'shouldPlayFromTheTopWhenTheViewerPlaysAfterThatEnd($start)',
        async ({ stream, begin }) => {
          serveSession()
          const video = await begin()
          await publishStream({ ...stream, mediaEndSeconds: REAL_END_SECONDS })
          const created = recordCreatedSessions()
          hls.loadSource.mockClear()

          fireEvent.click(screen.getByRole('button', { name: 'Play' }))
          await streamAttached()
          loadMetadata(video)

          expect(created).toHaveLength(1)
          expect(created[0]?.startPositionSeconds).toBeUndefined()
          expect(video).toMatchObject({ currentTime: 0, paused: false })
        },
      )

      // Waits as long as a stream that attached after the end would take to show its failure.
      async function expectPlaybackStaysEnded(reports: TimelineReport[]) {
        await act(async () => vi.advanceTimersByTimeAsync(PLAYBACK_START_TIMEOUT_MS))
        expect(reports.filter(({ state }) => state === 'STOPPED')).toHaveLength(1)
        expect(hls.loadSource).not.toHaveBeenCalled()
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled()
      }

      it.each(STARTS_WITH_NOTHING_LEFT)(
        'shouldStayEndedWhenANewStreamSessionArrivesAfterThatEnd($start)',
        async ({ stream, begin }) => {
          const reports = serveSession()
          await begin()
          await publishStream({ ...stream, mediaEndSeconds: REAL_END_SECONDS })
          await waitFor(() => expect(reports.at(-1)?.state).toBe('STOPPED'))
          hls.loadSource.mockClear()
          vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

          await publishStream({ ...replacementStream(2), mediaEndSeconds: REAL_END_SECONDS })

          await expectPlaybackStaysEnded(reports)
        },
      )

      it.each([
        {
          loss: 'reads fail and find no playback session',
          lose: async () => {
            server.use(
              graphql.query('PlaybackSession', answerWith({ playbackSession: null })),
              graphql.query('PlaybackSubtitleExtraction', () =>
                HttpResponse.json({ errors: [{ message: 'Playback session closed.' }] }),
              ),
            )
            act(() => {
              window.dispatchEvent(new Event('online'))
            })
          },
        },
        {
          loss: 'the server completes the subscription',
          lose: async () => act(async () => graphqlSocket.complete(sessionChanged)),
        },
      ])(
        'shouldStayEndedWithoutACautionWhenTheServerLosesThePlaybackSessionAfterThatEnd($loss)',
        async ({ lose }) => {
          const reports = serveSession()
          await startAt(PAST_THE_REAL_END_SECONDS)
          await publishStream({ ...SESSION, mediaEndSeconds: REAL_END_SECONDS })
          await waitFor(() => expect(reports.at(-1)?.state).toBe('STOPPED'))
          hls.loadSource.mockClear()
          vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

          await lose()

          await expectPlaybackStaysEnded(reports)
          expectNoCaution(subtitlesChip())
        },
      )

      it.each(STARTS_WITH_NOTHING_LEFT)(
        'shouldReturnPausedAtTheTopWhenThePageIsRestoredAfterThatEnd($start)',
        async ({ stream, begin }) => {
          serveSession()
          await begin()
          await publishStream({ ...stream, mediaEndSeconds: REAL_END_SECONDS })
          const created = recordCreatedSessions()

          hideThePage({ persisted: true })
          restoreThePage()

          await waitFor(() => expect(created).toHaveLength(1))
          const video = await attachedVideo()
          loadMetadata(video)
          expect(created[0]?.startPositionSeconds).toBeUndefined()
          expect(video).toMatchObject({ currentTime: 0, paused: true })
        },
      )

      it('shouldStayEndedWhenAReadSentBeforeThatEndAnswersDuringATrackSwitch', async () => {
        const reports = serveSession({
          ...SESSION,
          replacementAudioTracks: [
            { position: 1, name: 'Commentary', language: 'en', mediaEndSeconds: 2820 },
          ],
        })
        const { user } = renderWithProviders(
          <Player
            playbackPlatform={withoutDecodingInfo}
            mediaFileId="abcd"
            startPositionSeconds={PAST_THE_REAL_END_SECONDS}
          />,
        )
        const video = await attachedVideo()
        hls.destroy.mockImplementation(() => video.load())
        offerHlsTracks({ audio: [{ name: 'English', lang: 'en' }], audioTrack: 0 })
        const switched = deferred()
        const switches = serveAudioTrackSwitch({
          answered: switched.promise,
          answer: () => ({
            playbackSession: readyPlaybackSession({
              id: PLAYBACK_ID,
              streamSession: replacementStream(2),
            }),
            userErrors: [],
          }),
        })
        const sent = deferred()
        const answered = deferred()
        server.use(
          graphql.query('PlaybackSession', async () => {
            sent.resolve()
            await answered.promise
            return HttpResponse.json({ data: { playbackSession: null } })
          }),
        )
        await pickAudio(user, 'Commentary')
        await waitFor(() => expect(switches).toHaveLength(1))
        act(() => {
          window.dispatchEvent(new Event('online'))
        })
        await sent.promise
        await publishStream({ ...SESSION, mediaEndSeconds: REAL_END_SECONDS })
        await waitFor(() => expect(reports.at(-1)?.state).toBe('STOPPED'))
        hls.loadSource.mockClear()
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

        answered.resolve()
        switched.resolve()

        await expectPlaybackStaysEnded(reports)
      })

      // The native player reads the duration from the playlists alone, so its metadata loads, and the
      // element seeks to the start, while the server still holds the first segment.
      it('shouldLetGoOfTheStreamAtThatEndWhenTheNativePlayerLoadedOnlyItsMetadata', async () => {
        hls.supported = false
        const reports = serveSession()
        renderWithProviders(
          <Player
            playbackPlatform={withoutDecodingInfo}
            mediaFileId="abcd"
            startPositionSeconds={PAST_THE_REAL_END_SECONDS}
          />,
        )
        const video = await nativeVideo()
        loadMetadata(video)
        expect(video.currentTime).toBe(PAST_THE_REAL_END_SECONDS)

        await publishStream({ ...SESSION, mediaEndSeconds: REAL_END_SECONDS })
        await waitFor(() => expect(reports.at(-1)?.state).toBe('STOPPED'))
        expect(video).not.toHaveAttribute('src')
        const created = recordCreatedSessions()
        fireEvent.click(screen.getByRole('button', { name: 'Play' }))
        await waitFor(() => expect(video).toHaveAttribute('src', STREAM_URL))
        loadMetadata(video)

        expect(created).toHaveLength(1)
        expect(created[0]?.startPositionSeconds).toBeUndefined()
        expect(video).toMatchObject({ currentTime: 0, paused: false })
      })

      it('shouldStayEndedWhenAChangeWasMissedDuringAReadSentBeforeThatEnd', async () => {
        const reports = serveSession()
        await startAt(PAST_THE_REAL_END_SECONDS)
        await waitFor(() => expect(graphqlSocket.isLive(sessionChanged)).toBe(true))
        const sent = deferred()
        const answered = deferred()
        server.use(
          graphql.query('PlaybackSession', async () => {
            sent.resolve()
            await answered.promise
            return HttpResponse.json({ data: { playbackSession: null } })
          }),
        )
        act(() => {
          window.dispatchEvent(new Event('online'))
        })
        await sent.promise
        act(() =>
          graphqlSocket.publish(sessionChanged, {
            data: { playbackSessionChanged: null },
            errors: [{ message: 'The change could not be read.' }],
          }),
        )
        await publishStream({ ...SESSION, mediaEndSeconds: REAL_END_SECONDS })
        await waitFor(() => expect(reports.at(-1)?.state).toBe('STOPPED'))
        hls.loadSource.mockClear()
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

        answered.resolve()

        await expectPlaybackStaysEnded(reports)
      })

      it('shouldStayEndedWhenTheServerNamesARealEndAtTheTopAgain', async () => {
        const ended = { ...SESSION, mediaEndSeconds: 0 }
        const reports = serveSession(ended)
        renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
        await waitFor(() => expect(reports.at(-1)?.state).toBe('STOPPED'))
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

        await publishStream(ended)

        await expectPlaybackStaysEnded(reports)
      })

      it('shouldKeepTheStreamToSeekBackInWhenTheViewerPlayedPastTheRealEnd', async () => {
        const reports = serveSession()
        const video = await startAt(600)
        loadMetadata(video)
        loadFirstFrame(video)
        playPastTheRealEnd(video)

        await publishStream({ ...SESSION, mediaEndSeconds: REAL_END_SECONDS })

        await waitFor(() => expect(reports.at(-1)?.state).toBe('STOPPED'))
        expect(video.paused).toBe(true)
        expect(hls.destroy).not.toHaveBeenCalled()
      })

      it('shouldStartAtTheStartPositionWhenTheRealEndComesAfterIt', async () => {
        serveSession()
        const video = await startAt(600)

        await publishStream({ ...SESSION, mediaEndSeconds: REAL_END_SECONDS })
        loadMetadata(video)

        expect(video).toMatchObject({ currentTime: 600, paused: false })
        expect(hls.loadSource).toHaveBeenCalledOnce()
      })
    })

    // A track picked after the end still plays, although its stream session needs time to get ready.
    it('shouldAttachTheStreamSessionThatTheServerPreparesAfterPlaybackEndedWithAStreamAttached', async () => {
      const { video } = await playTheShortCopy()
      hls.destroy.mockImplementation(() => video.load())
      playheadAt(video, REAL_END_SECONDS)
      expect(video.paused).toBe(true)
      const ready = readyPlaybackSession({
        id: `playback-${SESSION.id}`,
        streamSession: replacementStream(1),
      })

      await publishPlayback({
        ...ready,
        currentFormatAttempt: {
          __typename: 'PendingPlaybackFormatAttempt',
          streamSessionId: replacementStream(1).id,
        },
      })
      await publishPlayback(ready)

      await attachedVideo(replacementStream(1).streamUrl)
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    it('shouldShowNoFailureWhenAStreamErrorAfterTheRealEndFindsTheServerUnavailable', async () => {
      const { video } = await playTheShortCopy()
      playheadAt(video, REAL_END_SECONDS)
      expect(video.paused).toBe(true)
      server.use(
        graphql.query('PlaybackSession', () =>
          HttpResponse.json({ errors: [{ message: 'Server unavailable' }] }),
        ),
      )
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      timeOutTheNextSegment()
      await act(async () => vi.advanceTimersByTimeAsync(30_000))

      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(hls.destroy).not.toHaveBeenCalled()
    })

    it('shouldPlayFromTheStartWhenTheViewerPlaysAgainAfterTheRealEnd', async () => {
      const { video } = await playTheShortCopy()
      stallAt(video, REAL_END_SECONDS - 2)

      await act(() => video.play())

      expect(video.currentTime).toBe(0)
      expect(video.paused).toBe(false)
    })

    it.each([
      { sought: 'nowhere', seekTo: null, startPosition: undefined },
      { sought: 'back', seekTo: 600, startPosition: 600 },
      { sought: 'past the real end', seekTo: REAL_END_SECONDS + 5, startPosition: undefined },
    ])(
      'shouldStartTheReturningPageAtItsPlayheadOnlyWhenTheViewerSoughtAfterTheRealEnd(sought $sought)',
      async ({ seekTo, startPosition }) => {
        const { video } = await playTheShortCopy()
        stallAt(video, REAL_END_SECONDS - 2)
        if (seekTo !== null) playheadAt(video, seekTo)
        const created = recordCreatedSessions()

        hideThePage({ persisted: true })
        restoreThePage()

        await waitFor(() => expect(created).toHaveLength(1))
        expect(created[0]?.startPositionSeconds).toBe(startPosition)
      },
    )

    it('shouldPlayOnFromTheViewersSeekWhenTheViewerSeeksBackAfterTheRealEnd', async () => {
      const { video } = await playTheShortCopy()
      stallAt(video, REAL_END_SECONDS - 2)
      playheadAt(video, 600)

      await act(() => video.play())

      expect(video.currentTime).toBe(600)
      playheadAt(video, REAL_END_SECONDS)
      expect(video.paused).toBe(true)
    })

    it('shouldPlayOnFromTheViewersSeekWhenTheViewerSeeksWithinTheLastSegmentAfterTheRealEnd', async () => {
      const { video } = await playTheShortCopy()
      stallAt(video, REAL_END_SECONDS - 2)
      playheadAt(video, REAL_END_SECONDS - 3)

      await act(() => video.play())

      expect(video.currentTime).toBe(REAL_END_SECONDS - 3)
    })

    it('shouldEndAtAStallWithinTheServersDefaultSegmentOfTheRealEndOnTheNativePath', async () => {
      hls.supported = false
      serveACopyThatRanShort({ namedOnAttach: true })
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await nativeVideo()
      loadMetadata(video)
      loadFirstFrame(video)
      await act(() => video.play())

      stallAt(video, REAL_END_SECONDS - 5)

      expect(video.paused).toBe(true)
    })
  })

  describe('when the server restarts', () => {
    const STATUS_READS = {
      'finds no playback session': () => HttpResponse.json({ data: { playbackSession: null } }),
      'still names the stream': () =>
        HttpResponse.json({
          data: { playbackSession: readyPlaybackSession({ streamSession: SESSION }) },
        }),
      'cannot reach the server': () => HttpResponse.error(),
      'never answers': () => new Promise<Response>(() => undefined),
    }
    type StatusRead = keyof typeof STATUS_READS

    // Every status read answers as `statusRead` says; returns how often the status was read.
    function serveStatusReads(statusRead: StatusRead): () => number {
      let reads = 0
      server.use(
        graphql.query('PlaybackSession', () => {
          reads += 1
          return STATUS_READS[statusRead]()
        }),
      )
      return () => reads
    }

    // The server answers every playback session request after the first with `answer`.
    function answerTheNewPlaybackSessionWith(answer: () => Response): () => number {
      let requests = 0
      server.use(
        graphql.mutation('CreatePlaybackSession', () => {
          requests += 1
          return answer()
        }),
      )
      return () => requests
    }

    async function showingVideoAt(seconds: number): Promise<HTMLVideoElement> {
      const video = await attachedVideo()
      loadMetadata(video)
      loadFirstFrame(video)
      playheadAt(video, seconds)
      return video
    }

    // hls.js retries a segment request that fails with `status` at most 8 s apart, for `ms`.
    async function failSegmentRequestsFor(status: number, ms: number) {
      for (let elapsed = 0; elapsed < ms; elapsed += 8_000) {
        failASegmentRequest(status)
        await act(async () => vi.advanceTimersByTimeAsync(Math.min(8_000, ms - elapsed)))
      }
    }

    async function startPositionsOnceSettled(created: CreatePlaybackSessionInput[]) {
      await act(async () => vi.advanceTimersByTimeAsync(1_000))
      vi.useRealTimers()
      await waitFor(() => expect(hls.loadSource).toHaveBeenCalledTimes(created.length))
      return created.map((input) => input.startPositionSeconds)
    }

    it('shouldKeepPlayingWhenTheReadAfterTheSocketReconnectsFindsNoPlaybackSession', async () => {
      const video = await playingVideo()
      const reads = serveStatusReads('finds no playback session')

      graphqlSocket.closeAll(1001, 'Going away')
      await waitFor(() => expect(reads()).toBe(1), { timeout: SOCKET_RECONNECT_DEADLINE_MS })
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      await act(async () => vi.advanceTimersByTimeAsync(PLAYBACK_START_TIMEOUT_MS))

      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(hls.destroy).not.toHaveBeenCalled()
      expect(video.paused).toBe(false)
    })

    it('shouldReadTheStatusAgainAndFollowItsChangesOnceTheStreamDeliversAfterAMissedPlaybackSession', async () => {
      await playingVideo()
      const reads = serveStatusReads('finds no playback session')
      graphqlSocket.closeAll(1001, 'Going away')
      await waitFor(() => expect(reads()).toBe(1), { timeout: SOCKET_RECONNECT_DEADLINE_MS })
      const subscribed = graphqlSocket.state.subscribes.length
      server.use(
        graphql.query('PlaybackSession', () =>
          HttpResponse.json({
            data: {
              playbackSession: readyPlaybackSession({
                id: 'playback-sess-1',
                streamSession: replacementStream(1),
              }),
            },
          }),
        ),
      )

      deliverASegment()

      await attachedVideo(replacementStream(1).streamUrl)
      expect(graphqlSocket.state.subscribes.slice(subscribed)).toContain('PlaybackSessionChanged')
      await act(async () =>
        graphqlSocket.publish('PlaybackSessionChanged', {
          data: {
            playbackSessionChanged: readyPlaybackSession({
              id: 'playback-sess-1',
              streamSession: replacementStream(2),
            }),
          },
        }),
      )
      await attachedVideo(replacementStream(2).streamUrl)
    })

    it('shouldReadTheStatusAgainAndFollowItsChangesOnceTheStreamDeliversAfterAStallsReadFoundNoPlaybackSession', async () => {
      const video = await playingVideo()
      const reads = serveStatusReads('finds no playback session')
      const subscribed = graphqlSocket.state.subscribes.length
      stallAt(video, 100)
      await waitFor(() => expect(reads()).toBe(1))
      server.use(
        graphql.query('PlaybackSession', () =>
          HttpResponse.json({
            data: {
              playbackSession: readyPlaybackSession({
                id: 'playback-sess-1',
                streamSession: replacementStream(1),
              }),
            },
          }),
        ),
      )

      deliverASegment()

      await attachedVideo(replacementStream(1).streamUrl)
      expect(graphqlSocket.state.subscribes.slice(subscribed)).toContain('PlaybackSessionChanged')
    })

    it.each([0, 502, 503])(
      'shouldKeepThePlaybackSessionWhenTheStreamDeliversWithinTheRetryPeriodAfter(%s)',
      async (status) => {
        const created = recordCreatedSessions()
        renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
        const video = await showingVideoAt(1234)
        serveStatusReads('finds no playback session')
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        stallAt(video, 1234)

        await failSegmentRequestsFor(status, 50_000)
        deliverASegment()
        resumeAfterTheStall(video)
        await act(async () => vi.advanceTimersByTimeAsync(STALL_LIMIT_MS + 30_000))

        expect(created).toHaveLength(1)
        expect(hls.loadSource).toHaveBeenCalledOnce()
        expect(hls.destroy).not.toHaveBeenCalled()
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      },
    )

    it.each([
      { failure: 'a connection error', status: 0, statusRead: 'finds no playback session' },
      { failure: 'HTTP 502', status: 502, statusRead: 'still names the stream' },
      { failure: 'an empty HTTP 503', status: 503, statusRead: 'cannot reach the server' },
    ] satisfies { failure: string; status: number; statusRead: StatusRead }[])(
      'shouldStartANewPlaybackSessionAtTheViewersPositionWhenTheRetryPeriodEnds($failure, status read $statusRead)',
      async ({ status, statusRead }) => {
        const created = recordCreatedSessions()
        renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
        const video = await showingVideoAt(1234)
        serveStatusReads(statusRead)
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

        await failSegmentRequestsFor(status, 59_900)
        expect(created).toHaveLength(1)
        await act(async () => vi.advanceTimersByTimeAsync(100))

        expect(await startPositionsOnceSettled(created)).toEqual([undefined, 1234])
        loadMetadata(video)
        expect(video.currentTime).toBe(1234)
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      },
    )

    it('shouldStartANewPlaybackSessionAtTheViewersPositionWhenTheRetryPeriodEndsWhileOnlySubtitlesDeliver', async () => {
      const created = recordCreatedSessions()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      await showingVideoAt(1234)
      serveStatusReads('finds no playback session')
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      for (let elapsed = 0; elapsed < 59_900; elapsed += 8_000) {
        failASegmentRequest(503)
        act(() => hls.emit('hlsFragLoaded', { frag: { type: 'subtitle' } }))
        await act(async () => vi.advanceTimersByTimeAsync(Math.min(8_000, 59_900 - elapsed)))
      }
      await act(async () => vi.advanceTimersByTimeAsync(100))

      expect(await startPositionsOnceSettled(created)).toEqual([undefined, 1234])
    })

    it('shouldKeepAStallWhoseLastReadIsOnItsWayWhenTheRetryPeriodBegins', async () => {
      const video = await playingVideo()
      const read = deferred()
      let reads = 0
      server.use(
        graphql.query('PlaybackSession', async () => {
          reads += 1
          if (reads > 1) await read.promise
          return HttpResponse.json({
            data: { playbackSession: readyPlaybackSession({ streamSession: SESSION }) },
          })
        }),
      )
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      stallAt(video, 100)
      await act(async () => vi.advanceTimersByTimeAsync(STALL_LIMIT_MS))
      await act(() => vi.waitFor(() => expect(reads).toBe(2)))

      failASegmentRequest(503)
      await act(async () => read.resolve())
      await act(async () => vi.advanceTimersByTimeAsync(30_000))

      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      deliverASegment()
      resumeAfterTheStall(video)
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    it('shouldShowTheFailureWhenTheFinalReadOfAStallThatOutlastedAnEarlierOneNeverAnswers', async () => {
      const video = await playingVideo()
      serveStatusReads('never answers')
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      stallAt(video, 100)
      await act(async () => vi.advanceTimersByTimeAsync(46_000))
      failASegmentRequest(0)
      await act(async () => vi.advanceTimersByTimeAsync(2_000))

      act(() => hls.emit('hlsFragLoaded', { frag: { type: 'audio' } }))
      await act(async () =>
        vi.advanceTimersByTimeAsync(STALL_LIMIT_MS + PLAYBACK_START_TIMEOUT_MS - 1_000),
      )
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      await act(async () => vi.advanceTimersByTimeAsync(1_000))

      expect(screen.getByRole('alert')).toHaveTextContent("This video can't be played right now.")
    })

    it('shouldStartANewPlaybackSessionAtTheViewersPositionWhenNoStatusReadAnswersAfterTheRetryPeriod', async () => {
      const created = recordCreatedSessions()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await showingVideoAt(1234)
      serveStatusReads('never answers')
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      await failSegmentRequestsFor(0, 60_000)
      await act(async () => vi.advanceTimersByTimeAsync(PLAYBACK_START_TIMEOUT_MS - 1_000))
      expect(created).toHaveLength(1)

      expect(await startPositionsOnceSettled(created)).toEqual([undefined, 1234])
      loadMetadata(video)
      expect(video.currentTime).toBe(1234)
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    it.each([
      {
        request: 'the multivariant playlist',
        retries: () => hls.retries(503, 'manifestLoadPolicy'),
      },
      { request: 'the first segment', retries: () => failASegmentRequest(503) },
    ])(
      'shouldShowTheFirstFrameWhenTheServerAnswersAgainPastTheStartupDeadline($request)',
      async ({ retries }) => {
        const created = recordCreatedSessions()
        serveStatusReads('finds no playback session')
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
        const video = await attachedVideo()

        for (let elapsed = 0; elapsed < 48_000; elapsed += 8_000) {
          retries()
          await act(async () => vi.advanceTimersByTimeAsync(8_000))
        }
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
        deliverASegment()
        loadMetadata(video)
        loadFirstFrame(video)
        await act(async () => vi.advanceTimersByTimeAsync(60_000))

        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
        expect(created).toHaveLength(1)
        expect(hls.loadSource).toHaveBeenCalledOnce()
      },
    )

    it('shouldShowTheFirstFrameWhenTheServerAnswersTheMultivariantPlaylistAgainAfterTheViewerPressedPlay', async () => {
      const created = recordCreatedSessions()
      serveStatusReads('still names the stream')
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await attachedVideo()
      hls.retries(503, 'manifestLoadPolicy')
      fireEvent.click(screen.getByRole('button', { name: 'Play' }))
      fireEvent(video, new Event('waiting'))

      await act(async () => vi.advanceTimersByTimeAsync(49_000))
      deliverASegment()
      loadMetadata(video)
      loadFirstFrame(video)
      resumeAfterTheStall(video)
      await act(async () => vi.advanceTimersByTimeAsync(60_000))

      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(created).toHaveLength(1)
      expect(hls.loadSource).toHaveBeenCalledOnce()
      expect(video.paused).toBe(false)
    })

    // hls.js gives up on a multivariant playlist that answers HTTP 404.
    function answerTheMultivariantPlaylistWith404() {
      const onError = hls.on.mock.calls.findLast(([event]) => event === 'hlsError')?.[1]
      expect(onError).toBeTypeOf('function')
      act(() =>
        onError?.('hlsError', {
          fatal: true,
          type: 'networkError',
          details: 'manifestLoadError',
          response: { code: 404 },
        }),
      )
    }

    it('shouldStartANewPlaybackSessionAtTheStartupDeadlineWhenTheMultivariantPlaylistAnswers404AndNoStatusReadAnswers', async () => {
      const created = recordCreatedSessions()
      serveStatusReads('never answers')
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      await attachedVideo()
      await act(async () => vi.advanceTimersByTimeAsync(5_000))

      answerTheMultivariantPlaylistWith404()
      await act(async () => vi.advanceTimersByTimeAsync(PLAYBACK_START_TIMEOUT_MS - 5_000))

      expect(await startPositionsOnceSettled(created)).toEqual([undefined, undefined])
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    it('shouldShowTheFailureWhenTheNewPlaybackSessionsMultivariantPlaylistAlsoAnswers404AndNoStatusReadAnswers', async () => {
      const created = recordCreatedSessions()
      serveStatusReads('never answers')
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      await attachedVideo()
      answerTheMultivariantPlaylistWith404()
      await act(async () => vi.advanceTimersByTimeAsync(PLAYBACK_START_TIMEOUT_MS))
      await act(() => vi.waitFor(() => expect(hls.loadSource).toHaveBeenCalledTimes(2)))

      answerTheMultivariantPlaylistWith404()
      await act(async () => vi.advanceTimersByTimeAsync(PLAYBACK_START_TIMEOUT_MS))

      expect(screen.getByRole('alert')).toHaveTextContent("Playback couldn't start.")
      expect(created).toHaveLength(2)
    })

    it('shouldEndAStallThatOutlastsTheLimitOnceTheStreamDeliveredAfterTheRetryPeriodBegan', async () => {
      const video = await playingVideo()
      serveAStatusWithoutARealEnd()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      stallAt(video, 100)
      failASegmentRequest(503)
      await act(async () => vi.advanceTimersByTimeAsync(50_000))

      deliverASegment()
      await act(async () => vi.advanceTimersByTimeAsync(STALL_LIMIT_MS - 1_000))
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      await act(async () => vi.advanceTimersByTimeAsync(1_000))

      expect(screen.getByRole('alert')).toHaveTextContent("This video can't be played right now.")
    })

    it.each([
      { failure: 'HTTP 404', status: 404, fatal: false, statusRead: 'still names the stream' },
      { failure: 'HTTP 404', status: 404, fatal: false, statusRead: 'finds no playback session' },
      { failure: 'HTTP 404', status: 404, fatal: true, statusRead: 'cannot reach the server' },
      { failure: 'HTTP 502', status: 502, fatal: true, statusRead: 'finds no playback session' },
    ] satisfies { failure: string; status: number; fatal: boolean; statusRead: StatusRead }[])(
      'shouldStartANewPlaybackSessionAtTheViewersPositionAfter($failure, fatal=$fatal, status read $statusRead)',
      async ({ status, fatal, statusRead }) => {
        const created = recordCreatedSessions()
        renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
        const video = await showingVideoAt(1234)
        serveStatusReads(statusRead)

        failTheNextSegment({ status, fatal })

        await waitFor(() => expect(hls.loadSource).toHaveBeenCalledTimes(2))
        loadMetadata(video)
        expect(created.map((input) => input.startPositionSeconds)).toEqual([undefined, 1234])
        expect(video.currentTime).toBe(1234)
        expect(video.paused).toBe(false)
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      },
    )

    // hls.js retries a subtitle playlist as its load policy allows.
    function failASubtitleRequest(status: number) {
      const retryConfig = { maxNumRetry: 2, retryDelayMs: 1_000, maxRetryDelayMs: 8_000 }
      act(() =>
        hls.emit('hlsError', {
          fatal: false,
          type: 'networkError',
          details: 'subtitleLoadError',
          context: { type: 'subtitleTrack', id: 0 },
          response: { code: status },
          errorAction: { action: 5, flags: 0, retryConfig },
        }),
      )
    }

    it('shouldStartNoNewPlaybackSessionWhileOnlyASubtitleRenditionFailsAsDuringARestart', async () => {
      const created = recordCreatedSessions()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      await showingVideoAt(1234)
      serveStatusReads('finds no playback session')
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      for (let elapsed = 0; elapsed < RETRY_PERIOD_MS + 10_000; elapsed += 8_000) {
        failASubtitleRequest(503)
        await act(async () => vi.advanceTimersByTimeAsync(8_000))
      }

      expect(created).toHaveLength(1)
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    it('shouldEndAStallAtItsLimitWhileOnlyASubtitleRenditionFailsAsDuringARestart', async () => {
      const video = await playingVideo()
      serveAStatusWithoutARealEnd()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      stallAt(video, 100)
      await act(async () => vi.advanceTimersByTimeAsync(STALL_LIMIT_MS - 1_000))

      failASubtitleRequest(503)
      await act(async () => vi.advanceTimersByTimeAsync(1_000))

      expect(screen.getByRole('alert')).toHaveTextContent("This video can't be played right now.")
    })

    it('shouldKeepThePlaybackSessionWhenTheStreamDeliversBeforeTheStatusReadAfterTheRetryPeriodAnswers', async () => {
      const created = recordCreatedSessions()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      await showingVideoAt(1234)
      const read = deferred()
      server.use(
        graphql.query('PlaybackSession', async () => {
          await read.promise
          return HttpResponse.json({
            data: { playbackSession: readyPlaybackSession({ streamSession: SESSION }) },
          })
        }),
      )
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      await failSegmentRequestsFor(0, RETRY_PERIOD_MS)

      deliverASegment()
      await act(async () => read.resolve())
      await act(async () => vi.advanceTimersByTimeAsync(PLAYBACK_START_TIMEOUT_MS))

      expect(created).toHaveLength(1)
      expect(hls.loadSource).toHaveBeenCalledOnce()
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    it('shouldReadTheStatusAgainWhenTheStreamAnswersHttp404AfterAnEarlierReadNamedIt', async () => {
      const created = recordCreatedSessions()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      await showingVideoAt(1234)
      let reads = 0
      server.use(
        graphql.query('PlaybackSession', () => {
          reads += 1
          const streamSession = reads === 1 ? SESSION : replacementStream(1)
          return HttpResponse.json({
            data: {
              playbackSession: readyPlaybackSession({ id: 'playback-sess-1', streamSession }),
            },
          })
        }),
      )
      failTheNextSegment({ status: 503, fatal: false })
      await waitFor(() => expect(reads).toBe(1))

      failTheNextSegment({ status: 404, fatal: false })

      await attachedVideo(replacementStream(1).streamUrl)
      expect(created).toHaveLength(1)
    })

    it('shouldFollowTheReplacementThatTheReadAfterHttp404NamesWhenAnEarlierReadAnswersFirst', async () => {
      const created = recordCreatedSessions()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      await showingVideoAt(1234)
      const answers = [deferred(), deferred()]
      let reads = 0
      server.use(
        graphql.query('PlaybackSession', async () => {
          const read = reads++
          await answers[read]?.promise
          const streamSession = read === 0 ? SESSION : replacementStream(1)
          return HttpResponse.json({
            data: {
              playbackSession: readyPlaybackSession({ id: 'playback-sess-1', streamSession }),
            },
          })
        }),
      )
      failTheNextSegment({ status: 503, fatal: false })
      await waitFor(() => expect(reads).toBe(1))
      failTheNextSegment({ status: 404, fatal: false })
      await waitFor(() => expect(reads).toBe(2))
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      await act(async () => answers[0].resolve())
      await act(async () => vi.advanceTimersByTimeAsync(100))
      await act(async () => answers[1].resolve())

      await attachedVideo(replacementStream(1).streamUrl)
      expect(created).toHaveLength(1)
    })

    it('shouldStartNoNewPlaybackSessionWhenASubtitleRenditionAnswersHttp404', async () => {
      const created = recordCreatedSessions()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      await showingVideoAt(1234)
      const reads = serveStatusReads('still names the stream')
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      failASubtitleRequest(404)
      await act(async () => vi.advanceTimersByTimeAsync(PLAYBACK_START_TIMEOUT_MS))

      expect(reads()).toBeGreaterThan(0)
      expect(created).toHaveLength(1)
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    it.each([
      {
        cleanup: 'fails',
        answer: (): Response =>
          HttpResponse.json({ errors: [{ message: 'Cleanup temporarily unavailable' }] }),
      },
      { cleanup: 'never answers', answer: () => new Promise<Response>(() => undefined) },
    ])(
      'shouldStartANewPlaybackSessionWhetherTheOldPlaybackSessionsCleanup($cleanup)',
      async ({ answer }) => {
        const created = recordCreatedSessions()
        renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
        const video = await showingVideoAt(1234)
        serveStatusReads('finds no playback session')
        let destructions = 0
        server.use(
          graphql.mutation('DestroyPlaybackSession', () => {
            destructions += 1
            return answer()
          }),
        )

        failTheNextSegment({ status: 404, fatal: true })

        await waitFor(() => expect(hls.loadSource).toHaveBeenCalledTimes(2))
        loadMetadata(video)
        expect(created.map((input) => input.startPositionSeconds)).toEqual([undefined, 1234])
        expect(destructions).toBe(1)
        expect(video.currentTime).toBe(1234)
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      },
    )

    it.each([
      {
        recovery: 'the stream answers HTTP 404',
        failure: async () => {
          failTheNextSegment({ status: 404, fatal: true })
          await waitFor(() => expect(hls.loadSource).toHaveBeenCalledTimes(2))
        },
      },
      {
        recovery: 'the retry period ends',
        failure: async () => {
          vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
          await failSegmentRequestsFor(0, RETRY_PERIOD_MS)
          await act(async () => vi.advanceTimersByTimeAsync(1_000))
          vi.useRealTimers()
        },
      },
    ])('shouldCreateTheNewPlaybackSessionUnderANewIdWhen($recovery)', async ({ failure }) => {
      const chosen = serveSessionsUnderTheirChosenIds()
      const psOfEachOperation = recordPsOfEachOperation()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      await showingVideoAt(1234)
      serveStatusReads('finds no playback session')

      await failure()

      await waitFor(() => expect(chosen).toHaveLength(2))
      const [first, second] = chosen
      expect(second).not.toBe(first)
      await waitFor(() =>
        expect(psOfEachOperation.get('PlaybackSession')).toEqual(new Set([first, second])),
      )
      expect(psOfEachOperation.get('CreatePlaybackSession')).toEqual(new Set([first, second]))
    })

    it('shouldShowTheFailureWhenTheNewPlaybackSessionsStreamIsGoneBeforeItsFirstFrame', async () => {
      const created = recordCreatedSessions()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      await showingVideoAt(1234)
      serveStatusReads('still names the stream')
      failTheNextSegment({ status: 404, fatal: false })
      await waitFor(() => expect(hls.loadSource).toHaveBeenCalledTimes(2))

      failTheNextSegment({ status: 404, fatal: false })

      expect(await screen.findByRole('alert')).toHaveTextContent("Playback couldn't start.")
      expect(created).toHaveLength(2)
    })

    it.each([
      {
        answer: 'a refusal',
        reply: () =>
          HttpResponse.json({
            data: {
              createPlaybackSession: {
                playbackSession: null,
                userErrors: [
                  { __typename: 'TranscodeCapacityUnavailableError', message: CAPACITY_REFUSAL },
                ],
              },
            },
          }),
        message: CAPACITY_REFUSAL,
      },
      {
        answer: 'an in-use refusal of the chosen ID',
        reply: () =>
          HttpResponse.json({
            data: {
              createPlaybackSession: {
                playbackSession: null,
                userErrors: [{ __typename: 'PlaybackSessionIdInUseError', message: ID_IN_USE }],
              },
            },
          }),
        message: ID_IN_USE,
      },
      {
        answer: 'an error',
        reply: () => HttpResponse.json({ errors: [{ message: 'boom' }] }),
        message: "Playback couldn't start. Try again.",
      },
    ])(
      'shouldShowAnErrorOnlyWhenTheNewPlaybackSessionFailsToStart($answer)',
      async ({ reply, message }) => {
        serveSession()
        renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
        await showingVideoAt(1234)
        serveStatusReads('finds no playback session')
        const requests = answerTheNewPlaybackSessionWith(reply)

        failTheNextSegment({ status: 404, fatal: true })

        expect(await screen.findByRole('alert')).toHaveTextContent(message)
        expect(requests()).toBe(1)
      },
    )

    it('shouldReportThePauseAgainOnceTheStreamDeliversAfterTheServerFoundNoStreamSession', async () => {
      const video = await playingVideo()
      const reports: TimelineReport[] = []
      server.use(
        graphql.mutation('ReportStreamSessionTimeline', ({ variables }) => {
          reports.push(variables as unknown as TimelineReport)
          if (reports.length > 1)
            return HttpResponse.json({ data: { reportStreamSessionTimeline: true } })
          return HttpResponse.json({
            data: null,
            errors: [{ message: 'Session not found', extensions: { code: 'SESSION_NOT_FOUND' } }],
          })
        }),
      )
      playheadAt(video, 5)
      act(() => video.pause())
      await waitFor(() => expect(reports).toHaveLength(1))

      deliverASegment()

      await waitFor(() => expect(reports).toHaveLength(2))
      expect(reports[1]).toEqual(reports[0])
      expect(reports[0]).toMatchObject({ positionSeconds: 5, state: 'PAUSED' })
    })

    it('shouldReportTheMissedPauseAgainOnlyOnceWhenTheServerFindsNoStreamSessionForTheRepeatEither', async () => {
      const video = await playingVideo()
      const reports: TimelineReport[] = []
      server.use(
        graphql.mutation('ReportStreamSessionTimeline', ({ variables }) => {
          reports.push(variables as unknown as TimelineReport)
          return HttpResponse.json({
            data: null,
            errors: [{ message: 'Session not found', extensions: { code: 'SESSION_NOT_FOUND' } }],
          })
        }),
      )
      playheadAt(video, 5)
      act(() => video.pause())
      await waitFor(() => expect(reports).toHaveLength(1))
      deliverASegment()
      await waitFor(() => expect(reports).toHaveLength(2))
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      await act(async () => vi.advanceTimersByTimeAsync(1_000))
      const subscribed = graphqlSocket.state.subscribes.length

      deliverASegment()
      await act(async () => vi.advanceTimersByTimeAsync(1_000))

      expect(reports).toHaveLength(2)
      expect(graphqlSocket.state.subscribes.slice(subscribed)).toEqual([])
    })

    it('shouldNotReportTheMissedPauseAgainWhenALaterReportWasQueuedBeforeTheServerAnsweredIt', async () => {
      const video = await playingVideo()
      const reports: TimelineReport[] = []
      const pauseAnswered = deferred()
      server.use(
        graphql.mutation('ReportStreamSessionTimeline', async ({ variables }) => {
          reports.push(variables as unknown as TimelineReport)
          if (reports.length > 1)
            return HttpResponse.json({ data: { reportStreamSessionTimeline: true } })
          await pauseAnswered.promise
          return HttpResponse.json({
            data: null,
            errors: [{ message: 'Session not found', extensions: { code: 'SESSION_NOT_FOUND' } }],
          })
        }),
      )
      playheadAt(video, 5)
      act(() => video.pause())
      await waitFor(() => expect(reports).toHaveLength(1))
      await act(() => video.play())
      playheadAt(video, 20)
      await act(async () => pauseAnswered.resolve())
      await waitFor(() => expect(reports).toHaveLength(2))
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      await act(async () => vi.advanceTimersByTimeAsync(1_000))

      deliverASegment()
      await act(async () => vi.advanceTimersByTimeAsync(1_000))

      expect(reports.map(({ state, positionSeconds }) => [state, positionSeconds])).toEqual([
        ['PAUSED', 5],
        ['PLAYING', 20],
      ])
    })

    it('shouldNotReportTheMissedPauseAgainOnceALaterReportIsOnItsWay', async () => {
      const video = await playingVideo()
      const reports: TimelineReport[] = []
      const playReported = deferred()
      server.use(
        graphql.mutation('ReportStreamSessionTimeline', async ({ variables }) => {
          reports.push(variables as unknown as TimelineReport)
          if (reports.length === 1)
            return HttpResponse.json({
              data: null,
              errors: [{ message: 'Session not found', extensions: { code: 'SESSION_NOT_FOUND' } }],
            })
          if (reports.length === 2) await playReported.promise
          return HttpResponse.json({ data: { reportStreamSessionTimeline: true } })
        }),
      )
      playheadAt(video, 5)
      act(() => video.pause())
      await waitFor(() => expect(reports).toHaveLength(1))
      await act(() => video.play())
      playheadAt(video, 20)
      await waitFor(() => expect(reports).toHaveLength(2))

      deliverASegment()
      await act(async () => playReported.resolve())
      playheadAt(video, 25)
      act(() => video.pause())

      await waitFor(() => expect(reports).toHaveLength(3))
      expect(reports.map(({ state, positionSeconds }) => [state, positionSeconds])).toEqual([
        ['PAUSED', 5],
        ['PLAYING', 20],
        ['PAUSED', 25],
      ])
    })
  })

  describe('stalled playback', () => {
    it('shouldShowTheFailureWhenAStallOutlastsTheLimitAndTheStatusStillNamesTheStream', async () => {
      const video = await playingVideo()
      serveAStatusWithoutARealEnd()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      stallAt(video, 100)
      await act(async () => vi.advanceTimersByTimeAsync(STALL_LIMIT_MS - 1))
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      await act(async () => vi.advanceTimersByTimeAsync(1))

      expect(screen.getByRole('alert')).toHaveTextContent(
        "This video can't be played right now. Try again later.",
      )
      expect(hls.destroy).toHaveBeenCalled()
    })

    it('shouldKeepPlayingWhenPlaybackResumesBeforeTheStallLimit', async () => {
      const video = await playingVideo()
      serveAStatusWithoutARealEnd()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      stallAt(video, 100)
      await act(async () => vi.advanceTimersByTimeAsync(STALL_LIMIT_MS - 1_000))
      resumeAfterTheStall(video)
      await act(async () => vi.advanceTimersByTimeAsync(STALL_LIMIT_MS))

      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(hls.destroy).not.toHaveBeenCalled()
    })

    it('shouldGiveEachStallTheWholeLimitWhenPlaybackResumedBetweenThem', async () => {
      const video = await playingVideo()
      serveAStatusWithoutARealEnd()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      stallAt(video, 100)
      await act(async () => vi.advanceTimersByTimeAsync(STALL_LIMIT_MS - 1_000))
      resumeAfterTheStall(video)
      stallAt(video, 102)
      await act(async () => vi.advanceTimersByTimeAsync(STALL_LIMIT_MS - 1))
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      await act(async () => vi.advanceTimersByTimeAsync(1))

      expect(screen.getByRole('alert')).toHaveTextContent("This video can't be played right now.")
    })

    it('shouldGiveAStallTheWholeLimitWhenTheViewerPlaysAgainAfterPausingDuringIt', async () => {
      const video = await playingVideo()
      serveAStatusWithoutARealEnd()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      stallAt(video, 100)
      await act(async () => vi.advanceTimersByTimeAsync(STALL_LIMIT_MS - 1_000))
      act(() => video.pause())
      await act(() => video.play())
      stallAt(video, 100)
      await act(async () => vi.advanceTimersByTimeAsync(STALL_LIMIT_MS - 1))
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      await act(async () => vi.advanceTimersByTimeAsync(1))

      expect(screen.getByRole('alert')).toHaveTextContent("This video can't be played right now.")
    })

    it('shouldKeepWaitingWhenTheViewerPausesDuringAStall', async () => {
      const video = await playingVideo()
      serveAStatusWithoutARealEnd()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      stallAt(video, 100)
      act(() => video.pause())
      await act(async () => vi.advanceTimersByTimeAsync(2 * STALL_LIMIT_MS))

      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    it('shouldGiveTheWholeLimitToAStallAfterTheViewerSeeksAway', async () => {
      const video = await playingVideo()
      serveAStatusWithoutARealEnd()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      stallAt(video, 100)
      await act(async () => vi.advanceTimersByTimeAsync(STALL_LIMIT_MS - 1_000))
      fireEvent(video, new Event('seeking'))
      stallAt(video, 500)
      await act(async () => vi.advanceTimersByTimeAsync(STALL_LIMIT_MS - 1))
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      await act(async () => vi.advanceTimersByTimeAsync(1))

      expect(screen.getByRole('alert')).toHaveTextContent("This video can't be played right now.")
    })

    it('shouldGiveTheWholeLimitToASeekThatLeavesAStallWithoutAWaitingEvent', async () => {
      const video = await playingVideo()
      serveAStatusWithoutARealEnd()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      stallAt(video, 100)
      await act(async () => vi.advanceTimersByTimeAsync(STALL_LIMIT_MS - 1_000))
      video.currentTime = 500
      fireEvent(video, new Event('seeking'))
      await act(async () => vi.advanceTimersByTimeAsync(STALL_LIMIT_MS - 1))
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      await act(async () => vi.advanceTimersByTimeAsync(1))

      expect(screen.getByRole('alert')).toHaveTextContent("This video can't be played right now.")
    })

    it('shouldShowTheFailureWhenTheLimitExpiresDuringASeekIntoUnbufferedMediaThatNeverGetsData', async () => {
      const video = await playingVideo()
      serveAStatusWithoutARealEnd()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      stallAt(video, 100)
      // The seek into unbuffered media waits for data that never comes, so seeking stays true.
      video.currentTime = 500
      setReadyState(video, HTMLMediaElement.HAVE_METADATA)
      Object.defineProperty(video, 'seeking', { value: true, configurable: true })
      fireEvent(video, new Event('seeking'))
      await act(async () =>
        vi.advanceTimersByTimeAsync(10 * (STALL_LIMIT_MS + PLAYBACK_START_TIMEOUT_MS)),
      )

      expect(screen.getByRole('alert')).toHaveTextContent(
        "This video can't be played right now. Try again later.",
      )
      expect(hls.destroy).toHaveBeenCalled()
    })

    it('shouldGiveTheWholeLimitToASeekThatStartsBeforeItsEventAfterAnEarlierSeekFinishedWithoutMedia', async () => {
      const video = await playingVideo()
      const lateRead = holdTheSecondStatusRead()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      stallAt(video, 100)
      // The first seek finishes, but the media to play at its position has not come.
      video.currentTime = 500
      fireEvent(video, new Event('seeking'))
      fireEvent(video, new Event('seeked'))
      await act(async () => vi.advanceTimersByTimeAsync(STALL_LIMIT_MS))
      // The second seek starts while the stall's status is read, before its event fires.
      Object.defineProperty(video, 'seeking', { value: true, configurable: true })
      await act(async () => lateRead.answer())
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      fireEvent(video, new Event('seeking'))
      await act(async () => vi.advanceTimersByTimeAsync(STALL_LIMIT_MS - 1))
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      await act(async () => vi.advanceTimersByTimeAsync(1 + PLAYBACK_START_TIMEOUT_MS))

      expect(screen.getByRole('alert')).toHaveTextContent("This video can't be played right now.")
    })

    it('shouldGiveTheWholeLimitToASeekThatReplacesAnUnfinishedSeekBeforeItsEventFires', async () => {
      const video = await playingVideo()
      const lateRead = holdTheSecondStatusRead()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      stallAt(video, 100)
      // The first seek waits for media that has not come when the limit runs out.
      video.currentTime = 500
      Object.defineProperty(video, 'seeking', { value: true, configurable: true })
      fireEvent(video, new Event('seeking'))
      await act(async () => vi.advanceTimersByTimeAsync(STALL_LIMIT_MS))
      // A second seek aborts the first without a seeked event, before its own event fires.
      video.currentTime = 800
      await act(async () => lateRead.answer())
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      fireEvent(video, new Event('seeking'))
      await act(async () => vi.advanceTimersByTimeAsync(STALL_LIMIT_MS - 1))
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      await act(async () => vi.advanceTimersByTimeAsync(1 + PLAYBACK_START_TIMEOUT_MS))

      expect(screen.getByRole('alert')).toHaveTextContent("This video can't be played right now.")
    })

    // From a playhead at 5 s, each control seeks to the start of the media title.
    it.each([
      {
        control: 'Back 10 seconds',
        seekToTheStart: () =>
          fireEvent.click(screen.getByRole('button', { name: 'Back 10 seconds' })),
      },
      {
        control: 'the seek slider',
        seekToTheStart: () =>
          fireEvent.keyDown(screen.getByRole('slider', { name: 'Seek' }), { key: 'Home' }),
      },
    ])(
      'shouldGiveTheWholeLimitToTheViewersSeekToTheSamePositionBeforeItsEventWhileAnUnfinishedSeeksStatusIsRead($control)',
      async ({ seekToTheStart }) => {
        const video = await playingVideo()
        loadDuration(video, 2000)
        const lateRead = holdTheSecondStatusRead()
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

        stallAt(video, 5)
        // The viewer's seek to the start waits for media that has not come when the limit runs out.
        seekToTheStart()
        setReadyState(video, HTMLMediaElement.HAVE_METADATA)
        Object.defineProperty(video, 'seeking', { value: true, configurable: true })
        fireEvent(video, new Event('seeking'))
        await act(async () => vi.advanceTimersByTimeAsync(STALL_LIMIT_MS))
        // The viewer seeks to the start again, before the element fires that seek's event.
        seekToTheStart()
        await act(async () => lateRead.answer())
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
        fireEvent(video, new Event('seeking'))
        await act(async () => vi.advanceTimersByTimeAsync(STALL_LIMIT_MS - 1))
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
        await act(async () => vi.advanceTimersByTimeAsync(1))

        expect(video.currentTime).toBe(0)
        expect(screen.getByRole('alert')).toHaveTextContent("This video can't be played right now.")
      },
    )

    it('shouldGiveALaterStallTheWholeLimitWhenTheElementAnnouncedNoneOfTheViewersSeek', async () => {
      const video = await playingVideo()
      loadDuration(video, 2000)
      serveAStatusWithoutARealEnd()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      playheadAt(video, 100)
      fireEvent.click(screen.getByRole('button', { name: 'Forward 10 seconds' }))
      await act(async () => vi.advanceTimersByTimeAsync(STALL_LIMIT_MS - 1_000))
      stallAt(video, 150)
      await act(async () => vi.advanceTimersByTimeAsync(STALL_LIMIT_MS - 1))
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      await act(async () => vi.advanceTimersByTimeAsync(1))

      expect(screen.getByRole('alert')).toHaveTextContent("This video can't be played right now.")
    })

    // The browser ignores a seek, without a seeking event, while the element has no seekable range.
    it('shouldFailAStallAfterTheWholeLimitWhenTheElementAnnouncedNoneOfTheViewersSeekDuringIt', async () => {
      const video = await playingVideo()
      loadDuration(video, 2000)
      serveAStatusWithoutARealEnd()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      stallAt(video, 100)
      await act(async () => vi.advanceTimersByTimeAsync(10_000))
      fireEvent.click(screen.getByRole('button', { name: 'Forward 10 seconds' }))
      await act(async () => vi.advanceTimersByTimeAsync(STALL_LIMIT_MS - 1))
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      await act(async () => vi.advanceTimersByTimeAsync(1))

      expect(screen.getByRole('alert')).toHaveTextContent("This video can't be played right now.")
    })

    it('shouldKeepPlayingWhenASeekDuringAStallLandsOnBufferedMedia', async () => {
      const video = await playingVideo()
      serveAStatusWithoutARealEnd()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      stallAt(video, 100)
      fireEvent(video, new Event('seeking'))
      setReadyState(video, HTMLMediaElement.HAVE_ENOUGH_DATA)
      fireEvent(video, new Event('seeked'))
      await act(async () => vi.advanceTimersByTimeAsync(2 * STALL_LIMIT_MS))

      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    it('shouldGiveTheWholeLimitToASeekThatStartsBeforeItsEventWhileTheStallsStatusIsRead', async () => {
      const video = await playingVideo()
      const lateRead = holdTheSecondStatusRead()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      stallAt(video, 100)
      await act(async () => vi.advanceTimersByTimeAsync(STALL_LIMIT_MS))
      Object.defineProperty(video, 'seeking', { value: true, configurable: true })
      await act(async () => lateRead.answer())
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      fireEvent(video, new Event('seeking'))
      Object.defineProperty(video, 'seeking', { value: false, configurable: true })
      await act(async () => vi.advanceTimersByTimeAsync(STALL_LIMIT_MS - 1))
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      await act(async () => vi.advanceTimersByTimeAsync(1))

      expect(screen.getByRole('alert')).toHaveTextContent("This video can't be played right now.")
    })

    it('shouldKeepPlayingWhenPlaybackResumesWhileTheStallsStatusReadIsOnItsWay', async () => {
      const video = await playingVideo()
      let answer: () => void = () => undefined
      server.use(
        graphql.query('PlaybackSession', async () => {
          await new Promise<void>((resolve) => (answer = resolve))
          return HttpResponse.json({
            data: { playbackSession: readyPlaybackSession({ streamSession: SESSION }) },
          })
        }),
      )
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      stallAt(video, 100)
      await act(async () => vi.advanceTimersByTimeAsync(STALL_LIMIT_MS))
      resumeAfterTheStall(video)
      await act(async () => {
        answer()
        await vi.advanceTimersByTimeAsync(PLAYBACK_START_TIMEOUT_MS)
      })

      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(hls.destroy).not.toHaveBeenCalled()
    })

    it('shouldEndPlaybackWhenTheStatusNamesTheRealEndWhereTheStallOutlastsTheLimit', async () => {
      const { reports, video } = await playTheShortCopy({ namedOnAttach: false })
      serveTheRealEndFromTheSecondStatusRead()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      stallAt(video, REAL_END_SECONDS - 2)
      await act(async () => vi.advanceTimersByTimeAsync(STALL_LIMIT_MS))

      expect(video.paused).toBe(true)
      expect(reports.at(-1)).toEqual({
        sessionId: 'sess-1',
        positionSeconds: REAL_END_SECONDS,
        state: 'STOPPED',
      })
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    it('shouldShowTheFailureWhenTheStatusNamesARealEndFarFromWhereTheStallOutlastsTheLimit', async () => {
      const { video } = await playTheShortCopy({ namedOnAttach: false })
      serveTheRealEndFromTheSecondStatusRead()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      stallAt(video, 100)
      await act(async () => vi.advanceTimersByTimeAsync(2 * STALL_LIMIT_MS))

      expect(screen.getByRole('alert')).toHaveTextContent("This video can't be played right now.")
      expect(hls.loadSource).toHaveBeenCalledTimes(1)
    })

    it('shouldShowTheFailureWhenAStallOutlastsTheLimitAndThePlaybackStatusCannotBeRead', async () => {
      const video = await playingVideo()
      server.use(graphql.query('PlaybackSession', () => HttpResponse.error()))
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      stallAt(video, 100)
      await act(async () => vi.advanceTimersByTimeAsync(STALL_LIMIT_MS))

      expect(screen.getByRole('alert')).toHaveTextContent("This video can't be played right now.")
      expect(hls.destroy).toHaveBeenCalled()
    })

    it('shouldShowTheFailureAtTheStatusDeadlineWhenTheStallsStatusReadNeverAnswers', async () => {
      const video = await playingVideo()
      server.use(graphql.query('PlaybackSession', () => new Promise<never>(() => undefined)))
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      stallAt(video, 100)
      await act(async () =>
        vi.advanceTimersByTimeAsync(STALL_LIMIT_MS + PLAYBACK_START_TIMEOUT_MS - 1),
      )
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      await act(async () => vi.advanceTimersByTimeAsync(1))

      expect(screen.getByRole('alert')).toHaveTextContent("This video can't be played right now.")
    })

    it('shouldGiveANewStallTheWholeLimitWhenAnEarlierStallsStatusAnswersLate', async () => {
      const video = await playingVideo()
      const lateRead = holdTheSecondStatusRead()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      stallAt(video, 100)
      await act(async () => vi.advanceTimersByTimeAsync(STALL_LIMIT_MS))
      fireEvent(video, new Event('seeking'))
      stallAt(video, 500)
      await act(async () => {
        lateRead.answer()
        await vi.advanceTimersByTimeAsync(STALL_LIMIT_MS - 1)
      })
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      await act(async () => vi.advanceTimersByTimeAsync(1))

      expect(screen.getByRole('alert')).toHaveTextContent("This video can't be played right now.")
    })

    it('shouldShowTheFailureAfterAnotherLimitWhenAReplacementNamedOnceIsNeverAttached', async () => {
      const video = await playingVideo()
      serveAnotherStreamOnlyAtTheSecondStatusRead()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      stallAt(video, 100)
      await act(async () => vi.advanceTimersByTimeAsync(2 * STALL_LIMIT_MS - 1))
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      await act(async () => vi.advanceTimersByTimeAsync(1))

      expect(screen.getByRole('alert')).toHaveTextContent("This video can't be played right now.")
      expect(hls.loadSource).toHaveBeenCalledTimes(1)
    })

    it('shouldKeepPlayingWhenPlaybackResumesAfterAReplacementWasNamedOnlyOnce', async () => {
      const video = await playingVideo()
      serveAnotherStreamOnlyAtTheSecondStatusRead()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      stallAt(video, 100)
      await act(async () => vi.advanceTimersByTimeAsync(STALL_LIMIT_MS + 1_000))
      resumeAfterTheStall(video)
      await act(async () => vi.advanceTimersByTimeAsync(PLAYBACK_START_TIMEOUT_MS))

      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    it('shouldKeepPlayingWhenTheMediaArrivesBeforeItsPlayingEventWhileTheStallsStatusIsRead', async () => {
      const video = await playingVideo()
      const lateRead = holdTheSecondStatusRead()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      stallAt(video, 100)
      await act(async () => vi.advanceTimersByTimeAsync(STALL_LIMIT_MS))
      setReadyState(video, HTMLMediaElement.HAVE_ENOUGH_DATA)
      await act(async () => {
        lateRead.answer()
        await vi.advanceTimersByTimeAsync(PLAYBACK_START_TIMEOUT_MS)
      })

      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(hls.destroy).not.toHaveBeenCalled()
    })

    it('shouldKeepWaitingWhenTheViewerPausesBeforeThePauseEventWhileTheStallsStatusIsRead', async () => {
      const video = await playingVideo()
      const lateRead = holdTheSecondStatusRead()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      stallAt(video, 100)
      await act(async () => vi.advanceTimersByTimeAsync(STALL_LIMIT_MS))
      Object.defineProperty(video, 'paused', { writable: true, value: true, configurable: true })
      await act(async () => {
        lateRead.answer()
        await vi.advanceTimersByTimeAsync(PLAYBACK_START_TIMEOUT_MS)
      })

      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    it.each(['missing', 'replaced'])(
      'shouldUseOneFinalStatusAtTheStallLimitWhenTheSessionIs$0',
      async (state) => {
        const video = await playingVideo()
        const created = recordCreatedSessions()
        const streamSession = replacementStream(1)
        const replacement = readyPlaybackSession({ id: ready.id, streamSession })
        const final = state === 'missing' ? null : replacement
        let reads = 0
        server.use(
          graphql.query('PlaybackSession', () => {
            const playbackSession = ++reads === 1 ? ready : final
            return HttpResponse.json({ data: { playbackSession } })
          }),
        )
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        stallAt(video, 100)
        await act(async () => vi.advanceTimersByTimeAsync(STALL_LIMIT_MS - 1))
        expect(reads).toBe(1)
        await act(async () => vi.advanceTimersByTimeAsync(1))
        const startedFrom = state === 'missing' ? [100] : []
        await vi.waitFor(() =>
          expect(created.map((input) => input.startPositionSeconds)).toEqual(startedFrom),
        )
        const attached = state === 'missing' ? STREAM_URL : streamSession.streamUrl
        await vi.waitFor(() => expect(hls.loadSource).toHaveBeenLastCalledWith(attached))
        loadMetadata(video)
        loadFirstFrame(video)
        await act(async () => vi.advanceTimersByTimeAsync(2 * STALL_LIMIT_MS))
        expect(reads).toBe(2)
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      },
    )

    it('shouldAttachTheReplacementWhenAStallOutlastsTheLimitAndTheStatusNamesAnotherStream', async () => {
      const video = await playingVideo()
      const replacement = replacementStream(1)
      server.use(
        graphql.query('PlaybackSession', () =>
          HttpResponse.json({
            data: {
              playbackSession: readyPlaybackSession({ id: ready.id, streamSession: replacement }),
            },
          }),
        ),
      )
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      stallAt(video, 100)
      await act(async () => vi.advanceTimersByTimeAsync(STALL_LIMIT_MS + 1_000))

      expect(hls.loadSource).toHaveBeenLastCalledWith(replacement.streamUrl)
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })
  })

  describe('format changes', () => {
    // Original falls back to Auto, then the viewer picks 720p, which plays as asked: the caution
    // goes, and Original keeps a mark that explains itself.
    async function markOriginalThenPlay720p() {
      const watched = await watchAFallback('Original', ORIGINAL_CHANGED_TO_AUTO)
      await pickQuality(watched.user, '720p')
      await showingVideo(choiceStreamUrl(3))
      return watched
    }

    it('shouldSelectAutoAndShowTheCautionWhenOriginalsCopyFallsBackToAnEncode', async () => {
      servePlaybackChoices()
      const replacement = replacementStream(1)
      server.use(
        graphql.mutation('ReportPlaybackFormatFailure', () =>
          HttpResponse.json({
            data: {
              reportPlaybackFormatFailure: {
                playbackSession: {
                  ...readyPlaybackSession({ id: 'playback-2', streamSession: SESSION }),
                  ...ORIGINAL_CHANGED_TO_AUTO,
                  currentFormatAttempt: {
                    __typename: 'PendingPlaybackFormatAttempt',
                    streamSessionId: replacement.id,
                  },
                },
                userErrors: [],
              },
            },
          }),
        ),
      )
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      await showingVideo(choiceStreamUrl(1))
      await pickQuality(user, 'Original')
      await showingVideo(choiceStreamUrl(2))
      expectNoCaution(qualityChip())

      const reported = answerDelivered('ReportPlaybackFormatFailure')
      refuseTheStreamsFormat()
      await act(() => reported)
      await publishPlayback(
        readyPlaybackSession({
          id: 'playback-2',
          streamSession: replacement,
          ...ORIGINAL_CHANGED_TO_AUTO,
        }),
      )
      await showingVideo(replacement.streamUrl)
      expectCaution(screen.getByRole('button', { name: 'Quality: Auto' }), ORIGINAL_EXPLANATION)
    })

    it.each(['DIRECT_PLAY_FAILED', 'STARTED_WITH_ENCODE'] as const)(
      'shouldShowTheCautionAndSelectAutoWhenOriginalChangesToAutoFor(%s)',
      async (change) => {
        servePlaybackChoices({
          playing: (requested) => (requested === 'ORIGINAL' ? 'AUTO' : requested),
          formatChange: (requested) => (requested === 'ORIGINAL' ? change : null),
        })
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        await showingVideo(choiceStreamUrl(1))

        await pickQuality(user, 'Original')

        await showingVideo(choiceStreamUrl(2))
        expectCaution(screen.getByRole('button', { name: 'Quality: Auto' }), ORIGINAL_EXPLANATION)
      },
    )

    it('shouldKeepTheFixedQualityAndShowItsCautionWhenItsCopyFallsBack', async () => {
      await watchAFallback('720p', FIXED_QUALITY_CONVERTED)

      expectCaution(
        screen.getByRole('button', { name: 'Quality: 720p' }),
        FIXED_QUALITY_EXPLANATION,
      )
    })

    it.each([
      { picked: 'Original', requested: 'ORIGINAL' },
      { picked: '720p', requested: 'HIGH_720P' },
    ] as const)(
      'shouldShowTheDolbyVisionCautionAndKeepTheSelectionWhenDolbyVisionIsStripped(picked: $picked)',
      async ({ picked, requested }) => {
        await watchAFallback(picked, {
          requestedChoice: requested,
          playbackChoice: requested,
          formatChange: 'DOLBY_VISION_STRIPPED',
        })

        expectCaution(
          screen.getByRole('button', { name: `Quality: ${picked}` }),
          DOLBY_VISION_EXPLANATION,
        )
      },
    )

    it('shouldKeepTheCautionWithoutPausingPlaybackWhenAMinutePasses', async () => {
      servePlaybackChoices()
      replaceTheRefusedStream(FIXED_QUALITY_CONVERTED)
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      await showingVideo(choiceStreamUrl(1))
      await pickQuality(user, '720p')
      const video = await showingVideo(choiceStreamUrl(2))
      loadMetadata(video)
      hls.destroy.mockImplementation(() => video.load())
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      refuseTheStreamsFormat()
      await showingVideo(replacementStream(1).streamUrl)
      loadMetadata(video)
      expectCaution(qualityChip(), FIXED_QUALITY_EXPLANATION)

      await act(async () => vi.advanceTimersByTimeAsync(60_000))

      expectCaution(qualityChip(), FIXED_QUALITY_EXPLANATION)
      expect(video.paused).toBe(false)
    })

    it('shouldAnnounceTheCautionOnceWithoutMovingFocusWhenTheSameChangeMovesToAnotherStream', async () => {
      servePlaybackChoices()
      replaceTheRefusedStream(ORIGINAL_CHANGED_TO_AUTO)
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      const announced = watchAnnouncements()
      await showingVideo(choiceStreamUrl(1))
      await pickQuality(user, 'Original')
      await showingVideo(choiceStreamUrl(2))
      const focused = document.activeElement
      refuseTheStreamsFormat()
      await showingVideo(replacementStream(1).streamUrl)
      expect(await settledAnnouncements(announced)).toEqual([ORIGINAL_EXPLANATION])

      moveToAnotherStream('playback-2', ORIGINAL_CHANGED_TO_AUTO)

      await showingVideo(replacementStream(2).streamUrl)
      expect(await settledAnnouncements(announced)).toEqual([ORIGINAL_EXPLANATION])
      expectCaution(qualityChip(), ORIGINAL_EXPLANATION)
      expect(document.activeElement).toBe(focused)
    })

    it('shouldReplaceTheCautionsMessageAndAnnounceItWhenTheCopyWithoutDolbyVisionAlsoFallsBack', async () => {
      servePlaybackChoices()
      replaceTheRefusedStream({
        requestedChoice: 'ORIGINAL',
        playbackChoice: 'ORIGINAL',
        formatChange: 'DOLBY_VISION_STRIPPED',
      })
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      const announced = watchAnnouncements()
      await showingVideo(choiceStreamUrl(1))
      await pickQuality(user, 'Original')
      await showingVideo(choiceStreamUrl(2))
      refuseTheStreamsFormat()
      await showingVideo(replacementStream(1).streamUrl)
      expectCaution(qualityChip(), DOLBY_VISION_EXPLANATION)
      replaceTheRefusedStream(ORIGINAL_CHANGED_TO_AUTO, replacementStream(2))

      refuseTheStreamsFormat()
      await showingVideo(replacementStream(2).streamUrl)

      expectCaution(screen.getByRole('button', { name: 'Quality: Auto' }), ORIGINAL_EXPLANATION)
      expect(await settledAnnouncements(announced)).toEqual([
        DOLBY_VISION_EXPLANATION,
        ORIGINAL_EXPLANATION,
      ])
    })

    it.each([
      {
        picked: 'Original',
        choices: ORIGINAL_CHANGED_TO_AUTO,
        selected: 'Auto',
        message: ORIGINAL_EXPLANATION,
      },
      {
        picked: '720p',
        choices: FIXED_QUALITY_CONVERTED,
        selected: '720p',
        message: FIXED_QUALITY_EXPLANATION,
      },
      {
        picked: 'Original',
        choices: {
          requestedChoice: 'ORIGINAL',
          playbackChoice: 'ORIGINAL',
          formatChange: 'DOLBY_VISION_STRIPPED',
        },
        selected: 'Original',
        message: DOLBY_VISION_EXPLANATION,
      },
    ] as const)(
      'shouldPutTheCautionInTheHeadingAndMarkItsChoiceWhenTheMenuOpens(picked: $picked, plays: $selected)',
      async ({ picked, choices, selected, message }) => {
        const { user } = await watchAFallback(picked, choices)

        const menu = await openQualityMenu(user)

        expectCautionInHeading(menu, message)
        expect(marksIn(menu)).toEqual([`${picked}: the message`])
        expect(within(menu).getByRole('menuitemradio', { checked: true }).textContent).toBe(
          selected,
        )
      },
    )

    it('shouldKeepTheMessageOutOfSightAndFocusTheSelectedRowWhenTheKeyboardOpensTheMenu', async () => {
      const { user } = await watchAFallback('Original', ORIGINAL_CHANGED_TO_AUTO)
      qualityChip().focus()

      await user.keyboard('{Enter}')

      const menu = screen.getByRole('menu')
      expectCautionInHeading(menu, ORIGINAL_EXPLANATION)
      expect(within(menu).getByRole('menuitemradio', { name: 'Auto' })).toHaveFocus()
    })

    it('shouldShowTheMessageWhenThePointerHoversTheCautionInTheHeading', async () => {
      const { user } = await watchAFallback('Original', ORIGINAL_CHANGED_TO_AUTO)
      await openQualityMenu(user)

      await user.hover(headingCaution(ORIGINAL_EXPLANATION))
      expect(messageTooltip(ORIGINAL_EXPLANATION)).toBeVisible()

      await user.unhover(headingCaution(ORIGINAL_EXPLANATION))
      expectMessageOutOfSight(ORIGINAL_EXPLANATION)
    })

    it('shouldShowTheMessageWhenKeyboardFocusIsOnTheCautionInTheHeading', async () => {
      const { user } = await watchAFallback('Original', ORIGINAL_CHANGED_TO_AUTO)
      const menu = await openQualityMenu(user)

      await user.tab({ shift: true })
      expect(headingCaution(ORIGINAL_EXPLANATION)).toHaveFocus()
      expect(messageTooltip(ORIGINAL_EXPLANATION)).toBeVisible()

      await user.tab()
      expect(within(menu).getByRole('menuitemradio', { name: 'Auto' })).toHaveFocus()
      expectMessageOutOfSight(ORIGINAL_EXPLANATION)
    })

    it('shouldCloseTheMenuWhenShiftTabLeavesTheCautionInTheHeadingForTheChip', async () => {
      const { user } = await watchAFallback('Original', ORIGINAL_CHANGED_TO_AUTO)
      await openQualityMenu(user)
      await user.tab({ shift: true })

      await user.tab({ shift: true })

      expect(qualityChip()).toHaveFocus()
      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
      expect(qualityChip()).toHaveAttribute('aria-expanded', 'false')
    })

    it('shouldKeepTheMessageWhenThePointerMovesFromItBackOntoTheMenusName', async () => {
      const { user } = await watchAFallback('Original', ORIGINAL_CHANGED_TO_AUTO)
      const menu = await openQualityMenu(user)
      await user.hover(headingCaution(ORIGINAL_EXPLANATION))
      const tooltip = messageTooltip(ORIGINAL_EXPLANATION)
      moveMouse(tooltip, headingCaution(ORIGINAL_EXPLANATION))
      const name = document.getElementById(menu.getAttribute('aria-labelledby') ?? '')
      assert(name, 'the menu has no name')

      moveMouse(name, tooltip)

      expect(tooltip).toBeVisible()
    })

    // WCAG 2.2 asks for a way to hide what hover or focus shows without moving either (1.4.13).
    it.each([
      {
        shownBy: 'focus',
        showTheMessage: (user: UserEvent) => user.tab({ shift: true }),
      },
      {
        shownBy: 'hover',
        showTheMessage: (user: UserEvent) => user.hover(headingCaution(ORIGINAL_EXPLANATION)),
      },
    ])(
      'shouldHideTheMessageAndKeepTheMenuOpenWhenTheViewerPressesEscapeWhileItShows(shown by: $shownBy)',
      async ({ showTheMessage }) => {
        const { user } = await watchAFallback('Original', ORIGINAL_CHANGED_TO_AUTO)
        const menu = await openQualityMenu(user)
        await showTheMessage(user)
        const focused = document.activeElement
        expect(messageTooltip(ORIGINAL_EXPLANATION)).toBeVisible()

        await user.keyboard('{Escape}')

        expectMessageOutOfSight(ORIGINAL_EXPLANATION)
        expect(screen.getByRole('menu')).toBe(menu)
        expect(document.activeElement).toBe(focused)
      },
    )

    it('shouldCloseTheMenuWhenTheViewerPressesEscapeAgainAfterEscapeHidTheMessage', async () => {
      const { user } = await watchAFallback('Original', ORIGINAL_CHANGED_TO_AUTO)
      await openQualityMenu(user)
      await user.tab({ shift: true })
      await user.keyboard('{Escape}')

      await user.keyboard('{Escape}')

      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
      expect(qualityChip()).toHaveFocus()
    })

    it('shouldShowTheMessageWithoutPickingAChoiceWhenTheViewerTapsTheCautionInTheHeading', async () => {
      const { user, log } = await watchAFallback('Original', ORIGINAL_CHANGED_TO_AUTO)
      const menu = await openQualityMenu(user)

      tap(headingCaution(ORIGINAL_EXPLANATION))

      expect(messageTooltip(ORIGINAL_EXPLANATION)).toBeVisible()
      expect(screen.getByRole('menu')).toBe(menu)
      expect(log.filter((entry) => entry.startsWith('create'))).toEqual([
        'create AUTO',
        'create ORIGINAL',
      ])
    })

    it('shouldKeepTheMessageOutOfSightWhenThePointerOrFocusIsOnTheRowThatTheMessageExplains', async () => {
      const { user } = await watchAFallback('Original', ORIGINAL_CHANGED_TO_AUTO)
      const menu = await openQualityMenu(user)
      const original = within(menu).getByRole('menuitemradio', { name: 'Original' })

      await user.hover(original)
      await user.keyboard('{Home}')

      expect(original).toHaveFocus()
      expectMessageOutOfSight(ORIGINAL_EXPLANATION)
    })

    it('shouldKeepTheCautionWhenTheViewerOpensAndClosesTheQualityMenu', async () => {
      const { user } = await watchAFallback('Original', ORIGINAL_CHANGED_TO_AUTO)

      await openQualityMenu(user)
      await user.keyboard('{Escape}')

      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
      expectCaution(qualityChip(), ORIGINAL_EXPLANATION)
    })

    it('shouldOpenTheQualityMenuThatCarriesACautionWhenItOffersOneChoice', async () => {
      servePlaybackChoices({ offered: ['AUTO'], formatChange: () => 'HDR_NOT_KEPT' })
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      await showingVideo(choiceStreamUrl(1))
      expect(qualityChip()).not.toHaveAttribute('aria-disabled')

      const menu = await openQualityMenu(user)

      expectCautionInHeading(menu, AUTO_HDR_NOT_KEPT_EXPLANATION)
      expect(marksIn(menu)).toEqual(['Auto: the message'])
    })

    it('shouldOpenNoMenuWhenTheQualityChipCarriesACautionWhileTheNextStreamStarts', async () => {
      const { user } = await watchAFallback('720p', FIXED_QUALITY_CONVERTED)
      holdTheNextStreamPending('playback-2', FIXED_QUALITY_CONVERTED)
      const released = hls.destroy.mock.calls.length + 1
      answerTheNextSegmentWith503({ fatal: false })
      await waitFor(() => expect(hls.destroy).toHaveBeenCalledTimes(released))

      await user.click(qualityChip())

      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
      expect(qualityChip()).toHaveAttribute('aria-disabled', 'true')
      expectCaution(qualityChip(), FIXED_QUALITY_EXPLANATION)
    })

    it('shouldReplaceTheMarksExplanationWhenTheCopyWithoutDolbyVisionAlsoFallsBack', async () => {
      const { user } = await watchAFallback('Original', {
        requestedChoice: 'ORIGINAL',
        playbackChoice: 'ORIGINAL',
        formatChange: 'DOLBY_VISION_STRIPPED',
      })
      replaceTheRefusedStream(ORIGINAL_CHANGED_TO_AUTO, replacementStream(2))
      refuseTheStreamsFormat()
      await showingVideo(replacementStream(2).streamUrl)

      await pickQuality(user, '720p')
      await showingVideo(choiceStreamUrl(3))

      expect(marksIn(await openQualityMenu(user))).toEqual([`Original: ${ORIGINAL_EXPLANATION}`])
    })

    it('shouldReadTheExplanationOnceWithTheMarkedRowForAssistiveTechnology', async () => {
      const { user } = await markOriginalThenPlay720p()
      const menu = await openQualityMenu(user)

      await user.keyboard('{Home}')

      const row = within(menu).getByRole('menuitemradio', {
        name: `Original. ${ORIGINAL_EXPLANATION}`,
      })
      expect(row).toHaveFocus()
      expect(screen.getByText(ORIGINAL_EXPLANATION)).toHaveAttribute('aria-hidden', 'true')
    })

    it('shouldExplainTheMarkWhileKeyboardFocusIsOnTheMarkedRow', async () => {
      const { user } = await markOriginalThenPlay720p()
      await openQualityMenu(user)
      expect(screen.getByText(ORIGINAL_EXPLANATION)).not.toBeVisible()

      await user.keyboard('{Home}')
      expect(screen.getByText(ORIGINAL_EXPLANATION)).toBeVisible()

      await user.keyboard('{ArrowDown}')
      expect(screen.getByText(ORIGINAL_EXPLANATION)).not.toBeVisible()
    })

    it('shouldExplainTheMarkWhileThePointerHoversTheMarkedRow', async () => {
      const { user } = await markOriginalThenPlay720p()
      const menu = await openQualityMenu(user)
      const row = within(menu).getByRole('menuitemradio', { name: /^Original/ })

      await user.hover(row)
      expect(screen.getByText(ORIGINAL_EXPLANATION)).toBeVisible()

      await user.unhover(row)
      expect(screen.getByText(ORIGINAL_EXPLANATION)).not.toBeVisible()
    })

    // WCAG 2.2 asks that the pointer can move onto what its hover shows (1.4.13).
    it('shouldKeepTheMarksExplanationWhileThePointerMovesFromTheMarkedRowOntoIt', async () => {
      const { user } = await markOriginalThenPlay720p()
      const menu = await openQualityMenu(user)
      const row = within(menu).getByRole('menuitemradio', { name: /^Original/ })
      await user.hover(row)
      const explanation = screen.getByText(ORIGINAL_EXPLANATION)

      moveMouse(explanation, row)

      expect(explanation).toBeVisible()
    })

    it('shouldHideTheMarksExplanationWhenThePointerLeavesItForTheVideo', async () => {
      const { user } = await markOriginalThenPlay720p()
      const menu = await openQualityMenu(user)
      const row = within(menu).getByRole('menuitemradio', { name: /^Original/ })
      await user.hover(row)
      const explanation = screen.getByText(ORIGINAL_EXPLANATION)
      moveMouse(explanation, row)

      moveMouse(renderedVideo(), explanation)

      expect(explanation).not.toBeVisible()
    })

    it('shouldKeepTheMarksExplanationWhenThePointerMovesFromItBackOntoTheMarkedRow', async () => {
      const { user } = await markOriginalThenPlay720p()
      const menu = await openQualityMenu(user)
      const row = within(menu).getByRole('menuitemradio', { name: /^Original/ })
      await user.hover(row)
      const explanation = screen.getByText(ORIGINAL_EXPLANATION)
      moveMouse(explanation, row)

      moveMouse(row, explanation)

      expect(explanation).toBeVisible()
    })

    // Nothing hovers a touch screen, so a finger ends no hover. What the mouse's hover shows stays
    // until the mouse leaves (WCAG 2.2, 1.4.13).
    it('shouldKeepTheMarksExplanationWhileTheMouseRestsOnItAndASecondFingerTapsIt', async () => {
      const { user } = await markOriginalThenPlay720p()
      const menu = await openQualityMenu(user)
      const row = within(menu).getByRole('menuitemradio', { name: /^Original/ })
      await user.hover(row)
      const explanation = screen.getByText(ORIGINAL_EXPLANATION)
      moveMouse(explanation, row)

      tapWithASecondFinger(explanation)

      expect(explanation).toBeVisible()
    })

    it('shouldKeepTheMarksExplanationWhileTheMouseRestsOnTheMarkedRowAndASecondFingerScrollsFromIt', async () => {
      const { user } = await markOriginalThenPlay720p()
      const menu = await openQualityMenu(user)
      const row = within(menu).getByRole('menuitemradio', { name: /^Original/ })
      await user.hover(row)

      scrollWithASecondFinger(row)

      expect(screen.getByText(ORIGINAL_EXPLANATION)).toBeVisible()
    })

    describe('when the pointer leaves the marked row', () => {
      // jsdom lays nothing out. Every box takes the same 1000 by 40 pixels, so the path from the
      // marked row's top edge onto its explanation covers that box and nothing outside it.
      function layOutEveryBoxInOnePlace() {
        vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
          ...{ x: 0, y: 0, left: 0, top: 0, right: 1000, bottom: 40, width: 1000, height: 40 },
          toJSON: () => ({}),
        })
      }

      // The pointer rests on Original, then leaves its top edge for Auto.
      async function leaveOriginalForAuto() {
        const { user } = await markOriginalThenPlay720p()
        const menu = await openQualityMenu(user)
        const original = within(menu).getByRole('menuitemradio', { name: /^Original/ })
        const auto = within(menu).getByRole('menuitemradio', { name: 'Auto' })
        await user.hover(original)
        layOutEveryBoxInOnePlace()
        const exit = { pointerType: 'mouse', clientX: 500, clientY: 0 }
        fireEvent.pointerOut(original, { ...exit, relatedTarget: auto })
        fireEvent.pointerOver(auto, { ...exit, relatedTarget: original })
        return auto
      }

      it('shouldKeepTheMarksExplanationWhileThePointerCrossesThatRowOnItsWayOntoTheExplanation', async () => {
        const auto = await leaveOriginalForAuto()

        fireEvent.pointerMove(auto, { pointerType: 'mouse', clientX: 500, clientY: 20 })

        expect(screen.getByText(ORIGINAL_EXPLANATION)).toBeVisible()
      })

      it('shouldHideTheMarksExplanationWhenThePointerStraysOffItsWayOntoTheExplanation', async () => {
        const auto = await leaveOriginalForAuto()

        fireEvent.pointerMove(auto, { pointerType: 'mouse', clientX: 500, clientY: 100 })

        expect(screen.getByText(ORIGINAL_EXPLANATION)).not.toBeVisible()
      })

      // A pen that leaves hover range, like a pointer that leaves the page, leaves for no element
      // and moves no more until it comes back (Pointer Events, "Suppressing a pointer event
      // stream").
      it('shouldHideTheMarksExplanationWhenThePenLeavesHoverRangeOverTheMarkedRow', async () => {
        const { user } = await markOriginalThenPlay720p()
        const menu = await openQualityMenu(user)
        const original = within(menu).getByRole('menuitemradio', { name: /^Original/ })
        fireEvent.pointerOver(original, { pointerType: 'pen' })
        layOutEveryBoxInOnePlace()

        fireEvent.pointerOut(original, { pointerType: 'pen', clientX: 500, clientY: 0 })

        expect(screen.getByText(ORIGINAL_EXPLANATION)).not.toBeVisible()
      })

      // A screen that takes touch and a mouse sends both pointers' events, each with its own id.
      it.each([
        {
          touch: 'moves off the way',
          send: (auto: Element) => fireEvent.pointerMove(auto, { ...SECOND_FINGER, clientY: 100 }),
        },
        {
          touch: 'leaves the page',
          send: (auto: Element) => fireEvent.pointerOut(auto, SECOND_FINGER),
        },
        {
          touch: 'taps the explanation',
          send: () => tapWithASecondFinger(screen.getByText(ORIGINAL_EXPLANATION)),
        },
      ])(
        'shouldKeepTheMarksExplanationWhileTheMouseIsOnItsWayAndATouch(touch: $touch)',
        async ({ send }) => {
          const auto = await leaveOriginalForAuto()

          send(auto)

          expect(screen.getByText(ORIGINAL_EXPLANATION)).toBeVisible()
        },
      )

      it('shouldHideTheMarksExplanationWhenTheMouseLeavesThePageAfterAPenCrossedTheMarkedRow', async () => {
        const auto = await leaveOriginalForAuto()
        const original = screen.getByRole('menuitemradio', { name: /^Original/ })
        const pen = { pointerType: 'pen', pointerId: 3, clientX: 500, clientY: 0 }
        fireEvent.pointerOver(original, pen)
        fireEvent.pointerOut(original, { ...pen, relatedTarget: auto })

        fireEvent.pointerOut(auto, { pointerType: 'mouse', clientX: 500, clientY: 20 })

        expect(screen.getByText(ORIGINAL_EXPLANATION)).not.toBeVisible()
      })

      it('shouldHideTheMarksExplanationWhenThePointerLeavesThePageOnItsWayOntoTheExplanation', async () => {
        const auto = await leaveOriginalForAuto()

        fireEvent.pointerOut(auto, { pointerType: 'mouse', clientX: 500, clientY: 20 })

        expect(screen.getByText(ORIGINAL_EXPLANATION)).not.toBeVisible()
      })
    })

    // WCAG 2.2 asks for a way to hide what hover or focus shows without moving either (1.4.13).
    it.each([
      { shownBy: 'focus', showTheExplanation: (user: UserEvent) => user.keyboard('{Home}') },
      {
        shownBy: 'hover',
        showTheExplanation: (user: UserEvent) =>
          user.hover(screen.getByRole('menuitemradio', { name: /^Original/ })),
      },
    ])(
      'shouldHideTheMarksExplanationAndKeepTheMenuOpenWhenTheViewerPressesEscapeWhileItShows(shown by: $shownBy)',
      async ({ showTheExplanation }) => {
        const { user } = await markOriginalThenPlay720p()
        const menu = await openQualityMenu(user)
        await showTheExplanation(user)
        const focused = document.activeElement
        expect(screen.getByText(ORIGINAL_EXPLANATION)).toBeVisible()

        await user.keyboard('{Escape}')

        expect(screen.getByText(ORIGINAL_EXPLANATION)).not.toBeVisible()
        expect(screen.getByRole('menu')).toBe(menu)
        expect(document.activeElement).toBe(focused)
      },
    )

    it('shouldCloseTheMenuWhenTheViewerPressesEscapeAgainAfterEscapeHidTheMarksExplanation', async () => {
      const { user } = await markOriginalThenPlay720p()
      await openQualityMenu(user)
      await user.keyboard('{Home}{Escape}')

      await user.keyboard('{Escape}')

      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
      expect(qualityChip()).toHaveFocus()
    })

    // Nothing hovers a touch screen: a tap on the mark explains it, and a tap elsewhere picks the row.
    it('shouldShowNoExplanationWhileAFingerRestsOnTheMarkedRowOutsideItsMark', async () => {
      const { user } = await markOriginalThenPlay720p()
      const menu = await openQualityMenu(user)
      const row = within(menu).getByRole('menuitemradio', { name: /^Original/ })

      fireEvent.pointerOver(row, { pointerType: 'touch' })
      fireEvent.pointerDown(row, { pointerType: 'touch' })

      expect(screen.getByText(ORIGINAL_EXPLANATION)).not.toBeVisible()
    })

    it('shouldExplainTheMarkOnATapWithoutPickingItsChoice', async () => {
      const { user, log } = await markOriginalThenPlay720p()
      const menu = await openQualityMenu(user)
      const row = within(menu).getByRole('menuitemradio', { name: /^Original/ })

      tap(within(row).getByRole('img'))

      expect(screen.getByText(ORIGINAL_EXPLANATION)).toBeVisible()
      expect(screen.getByRole('menu')).toBe(menu)
      expect(log.filter((entry) => entry.startsWith('create'))).toEqual([
        'create AUTO',
        'create ORIGINAL',
        'create HIGH_720P',
      ])
    })

    it('shouldPickTheRowWhenTheViewerTapsTheMarkThatTheMessageExplains', async () => {
      const { user, log } = await watchAFallback('Original', ORIGINAL_CHANGED_TO_AUTO)
      const menu = await openQualityMenu(user)
      const row = within(menu).getByRole('menuitemradio', { name: 'Original' })

      tap(within(row).getByTestId('mark'))

      await showingVideo(choiceStreamUrl(3))
      expect(log.slice(-2)).toEqual(['destroy playback-2', 'create ORIGINAL'])
    })

    it.each([
      {
        way: 'a mouse click on the mark',
        press: (row: HTMLElement, user: UserEvent) => user.click(within(row).getByRole('img')),
      },
      { way: 'a tap beside the mark', press: (row: HTMLElement) => tap(row) },
      {
        way: 'the keyboard after a tap on the mark',
        press: async (row: HTMLElement, user: UserEvent) => {
          tap(within(row).getByRole('img'))
          row.focus()
          await user.keyboard('{Enter}')
        },
      },
    ])('shouldPickTheMarkedChoiceOn($way)', async ({ press }) => {
      const { user, log } = await markOriginalThenPlay720p()
      const menu = await openQualityMenu(user)

      await press(within(menu).getByRole('menuitemradio', { name: /^Original/ }), user)

      await showingVideo(choiceStreamUrl(4))
      expect(log.slice(-2)).toEqual(['destroy playback-3', 'create ORIGINAL'])
    })

    it('shouldStartOriginalAfreshWhenTheViewerPicksItAgainAfterAFallback', async () => {
      const { user, log } = await watchAFallback('Original', ORIGINAL_CHANGED_TO_AUTO)

      await pickQuality(user, 'Original')

      await showingVideo(choiceStreamUrl(3))
      expect(log.slice(-2)).toEqual(['destroy playback-2', 'create ORIGINAL'])
    })

    it('shouldKeepTheMarkBesideOriginalWhenTheViewerPicksAFixedQualityAfterAFallback', async () => {
      const { user } = await markOriginalThenPlay720p()

      const menu = await openQualityMenu(user)
      expect(marksIn(menu)).toEqual([`Original: ${ORIGINAL_EXPLANATION}`])
      expect(within(menu).getByRole('menuitemradio', { checked: true }).textContent).toBe('720p')
    })

    it('shouldClearTheMarkWhenThePickedOriginalPlaysWithoutAFallback', async () => {
      const { user } = await watchAFallback('Original', ORIGINAL_CHANGED_TO_AUTO)

      await pickQuality(user, 'Original')
      await showingVideo(choiceStreamUrl(3))

      expect(marksIn(await openQualityMenu(user))).toEqual([])
    })

    it('shouldShowTheCautionAgainWhenOriginalPickedAfreshFallsBackAgain', async () => {
      const { user } = await watchAFallback('Original', ORIGINAL_CHANGED_TO_AUTO)
      await pickQuality(user, 'Original')
      await showingVideo(choiceStreamUrl(3))
      expectNoCaution(qualityChip())
      replaceTheRefusedStream(ORIGINAL_CHANGED_TO_AUTO, replacementStream(2))

      refuseTheStreamsFormat()

      await showingVideo(replacementStream(2).streamUrl)
      expectCaution(qualityChip(), ORIGINAL_EXPLANATION)
      const menu = await openQualityMenu(user)
      expect(within(menu).getByRole('menuitemradio', { checked: true }).textContent).toBe('Auto')
      expect(marksIn(menu)).toEqual(['Original: the message'])
    })

    it('shouldForgetTheMarksWhenTheNextMediaFileStarts', async () => {
      servePlaybackChoices({
        playing: (requested) => (requested === 'ORIGINAL' ? 'AUTO' : requested),
        formatChange: (requested) => (requested === 'ORIGINAL' ? 'STARTED_WITH_ENCODE' : null),
      })
      const { user } = renderWithProviders(<Harness />)
      await showingVideo(choiceStreamUrl(1))
      await pickQuality(user, 'Original')
      await showingVideo(choiceStreamUrl(2))

      await user.click(screen.getByRole('button', { name: 'Next' }))
      await showingVideo(choiceStreamUrl(3))

      expect(marksIn(await openQualityMenu(user))).toEqual([])
    })

    it('shouldShowTheCautionOnlyWhenTheReplacementShowsItsFirstFrame', async () => {
      servePlaybackChoices()
      replaceTheRefusedStream(FIXED_QUALITY_CONVERTED)
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      await showingVideo(choiceStreamUrl(1))
      await pickQuality(user, '720p')
      await showingVideo(choiceStreamUrl(2))
      refuseTheStreamsFormat()
      const video = await attachedVideo(replacementStream(1).streamUrl)
      loadMetadata(video)
      expectNoCaution(qualityChip())

      loadFirstFrame(video)

      expectCaution(qualityChip(), FIXED_QUALITY_EXPLANATION)
    })

    it('shouldShowNoCautionWhenTheReplacementFailsBeforeItsFirstFrame', async () => {
      servePlaybackChoices()
      replaceTheRefusedStream(FIXED_QUALITY_CONVERTED)
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      await showingVideo(choiceStreamUrl(1))
      await pickQuality(user, '720p')
      await showingVideo(choiceStreamUrl(2))
      refuseTheStreamsFormat()
      await attachedVideo(replacementStream(1).streamUrl)

      raiseHlsFatalError()

      expect(await screen.findByRole('alert')).toBeInTheDocument()
      expectNoCaution(qualityChip())
    })

    it('shouldClearTheCautionWhenTheViewerPicksAnotherChoiceThatPlaysAsAsked', async () => {
      const { user } = await watchAFallback('Original', ORIGINAL_CHANGED_TO_AUTO)
      expectCaution(qualityChip(), ORIGINAL_EXPLANATION)

      await pickQuality(user, '720p')
      expectNoCaution(screen.getByRole('button', { name: 'Quality: 720p' }))
      await showingVideo(choiceStreamUrl(3))

      expectNoCaution(screen.getByRole('button', { name: 'Quality: 720p' }))
      expect(screen.getByTestId('caution-announcement')).toBeEmptyDOMElement()
    })

    it('shouldKeepTheCautionAndThePlaybackSessionWhenTheViewerPicksTheAutoThatOriginalChangedTo', async () => {
      const { user, log } = await watchAFallback('Original', ORIGINAL_CHANGED_TO_AUTO)
      const sessions = [...log]
      const released = hls.destroy.mock.calls.length

      await pickQuality(user, 'Auto')

      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
      expect(log).toEqual(sessions)
      expect(hls.destroy).toHaveBeenCalledTimes(released)
      expectCaution(qualityChip(), ORIGINAL_EXPLANATION)
    })

    it('shouldClearTheCautionWhenTheNextMediaFileStarts', async () => {
      servePlaybackChoices({
        playing: (requested) => (requested === 'ORIGINAL' ? 'AUTO' : requested),
        formatChange: (requested) => (requested === 'ORIGINAL' ? 'STARTED_WITH_ENCODE' : null),
      })
      const { user } = renderWithProviders(<Harness />)
      await showingVideo(choiceStreamUrl(1))
      await pickQuality(user, 'Original')
      await showingVideo(choiceStreamUrl(2))
      expectCaution(qualityChip(), ORIGINAL_EXPLANATION)

      await user.click(screen.getByRole('button', { name: 'Next' }))

      expectNoCaution(qualityChip())
      expect(screen.getByTestId('caution-announcement')).toBeEmptyDOMElement()
    })

    it('shouldKeepTheMarkUntilThePickedOriginalShowsItsFirstFrame', async () => {
      const { user } = await watchAFallback('Original', ORIGINAL_CHANGED_TO_AUTO)
      await pickQuality(user, 'Original')
      const video = await attachedVideo(choiceStreamUrl(3))
      expect(marksIn(await openQualityMenu(user))).toEqual([`Original: ${ORIGINAL_EXPLANATION}`])
      // Focus starts on the picked Original, whose explanation shows, so the first Escape hides it.
      await user.keyboard('{Escape}{Escape}')

      loadFirstFrame(video)

      expect(marksIn(await openQualityMenu(user))).toEqual([])
    })

    it('shouldExplainTheFocusedMarkWhileThePointerRestsOnAnUnmarkedRow', async () => {
      const { user } = await markOriginalThenPlay720p()
      const menu = await openQualityMenu(user)
      await user.hover(within(menu).getByRole('menuitemradio', { name: 'Auto' }))

      await user.keyboard('{Home}')

      expect(screen.getByText(ORIGINAL_EXPLANATION)).toBeVisible()
    })

    it('shouldShowNoCautionWhenAutoRecoversFromAFailedCopy', async () => {
      servePlaybackChoices()
      replaceTheRefusedStream({
        requestedChoice: 'AUTO',
        playbackChoice: 'AUTO',
        formatChange: null,
      })
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      await showingVideo(choiceStreamUrl(1))

      refuseTheStreamsFormat()

      await showingVideo(replacementStream(1).streamUrl)
      expectNoCaution(screen.getByRole('button', { name: 'Quality: Auto' }))
    })
  })

  describe('HDR control', () => {
    const HDR_UNAVAILABLE = "HDR isn't available on this playback setup."
    const ORIGINAL_PLAYS_AS_IT_IS = 'Original plays the video as it is.'
    const SDR_ONLY = { preferHDR: false, allowedVideoRanges: ['SDR'] }
    // A browser on an HDR display that decodes every configuration it asks about, so its
    // declaration lists PQ and HLG.
    const showingHdr = () =>
      playbackPlatformFixture({
        displaysHighDynamicRange: true,
        decodingInfo: () =>
          Promise.resolve({ supported: true, smooth: true, powerEfficient: true }),
      })
    // Before HDR encodes, as the server names it: an HDR source plays HDR unless SDR is chosen.
    const playsHdrUnlessSdrIsChosen = ({ dynamicRange }: StreamingOptionsInput): VideoRange =>
      dynamicRange === 'SDR' ? 'SDR' : 'PQ'

    function hdrToggleIn(menu: HTMLElement): HTMLElement | null {
      return within(menu).queryByRole('menuitemcheckbox', { name: /^HDR/ })
    }

    // An HDR source plays in Auto, then in the `picked` row's choice, on `platform`.
    async function pickForAnHdrSource({
      picked,
      platform = showingHdr,
      videoRange = playsHdrUnlessSdrIsChosen,
      playing,
      formatChange,
      refuse,
    }: {
      picked: string
      platform?: () => PlaybackPlatform
      videoRange?: (options: StreamingOptionsInput) => VideoRange
      playing?: (requested: VideoQuality) => VideoQuality
      formatChange?: (
        requested: VideoQuality,
        options: StreamingOptionsInput,
      ) => PlaybackFormatChange | null
      refuse?: (creation: number) => SessionRefusal | null
    }) {
      const log = servePlaybackChoices({
        sourceRange: 'PQ',
        videoRange,
        playing,
        formatChange,
        refuse,
      })
      const { user } = renderWithProviders(
        <Player playbackPlatform={platform} mediaFileId="abcd" />,
      )
      await showingVideo(choiceStreamUrl(1))
      await pickQuality(user, picked)
      const video = await showingVideo(choiceStreamUrl(2))
      return { user, log, video }
    }

    it('shouldHideTheHdrToggleWhenAutoPlaysAnHdrSource', async () => {
      servePlaybackChoices({ sourceRange: 'PQ', videoRange: playsHdrUnlessSdrIsChosen })
      const { user } = renderWithProviders(
        <Player playbackPlatform={showingHdr} mediaFileId="abcd" />,
      )
      await showingVideo(choiceStreamUrl(1))

      expect(hdrToggleIn(await openQualityMenu(user))).toBeNull()
    })

    it('shouldHideTheHdrToggleWhenOriginalChangesToAuto', async () => {
      const { user, log } = await pickForAnHdrSource({ picked: 'Original', playing: () => 'AUTO' })

      expect(hdrToggleIn(await openQualityMenu(user))).toBeNull()
      expect(log.at(-1)).toBe('create ORIGINAL')
    })

    it('shouldShowTheHdrToggleUnavailableWithItsExplanationWhenOriginalPlays', async () => {
      const { user, log } = await pickForAnHdrSource({ picked: 'Original' })
      const toggle = hdrToggleIn(await openQualityMenu(user)) as HTMLElement
      expect(screen.getByText(ORIGINAL_PLAYS_AS_IT_IS)).not.toBeVisible()

      await user.keyboard('{End}')

      expect(toggle).toHaveFocus()
      expect(toggle).toHaveAccessibleName(`HDR. ${ORIGINAL_PLAYS_AS_IT_IS}`)
      expect(toggle).toHaveAttribute('aria-disabled', 'true')
      expect(toggle).toHaveAttribute('aria-checked', 'true')
      expect(screen.getByText(ORIGINAL_PLAYS_AS_IT_IS)).toBeVisible()
      expect(log.at(-1)).toBe('create ORIGINAL')
    })

    it('shouldExplainTheUnavailableHdrToggleOnlyWhileThePointerHoversIt', async () => {
      const { user } = await pickForAnHdrSource({ picked: 'Original' })
      const toggle = hdrToggleIn(await openQualityMenu(user)) as HTMLElement

      await user.hover(toggle)
      expect(screen.getByText(ORIGINAL_PLAYS_AS_IT_IS)).toBeVisible()

      await user.unhover(toggle)
      expect(screen.getByText(ORIGINAL_PLAYS_AS_IT_IS)).not.toBeVisible()
    })

    it('shouldChangeNothingWhenTheViewerPressesTheHdrToggleInOriginal', async () => {
      const { user, log } = await pickForAnHdrSource({ picked: 'Original' })
      const menu = await openQualityMenu(user)

      await user.click(hdrToggleIn(menu) as HTMLElement)

      expect(screen.getByRole('menu')).toBe(menu)
      expect(log).toHaveLength(3)
    })

    it('shouldExplainThatThisSetupCannotShowHdrWhenOriginalPlaysOnIt', async () => {
      const { user } = await pickForAnHdrSource({
        picked: 'Original',
        platform: withoutDecodingInfo,
        videoRange: () => 'SDR',
      })

      expect(hdrToggleIn(await openQualityMenu(user))).toHaveAccessibleName(
        `HDR. ${HDR_UNAVAILABLE}`,
      )
    })

    it('shouldLeaveTheHdrToggleOutAndSendNoChoiceWhenTheSourceIsSdr', async () => {
      const log = servePlaybackChoices({ sourceRange: 'SDR' })
      const { user } = renderWithProviders(
        <Player playbackPlatform={showingHdr} mediaFileId="abcd" />,
      )
      await showingVideo(choiceStreamUrl(1))
      await pickQuality(user, '720p')
      await showingVideo(choiceStreamUrl(2))

      expect(hdrToggleIn(await openQualityMenu(user))).toBeNull()
      expect(log.at(-1)).toBe('create HIGH_720P')
    })

    it('shouldShowTheHdrToggleOnWhenAFixedQualityPlaysHdr', async () => {
      const { user } = await pickForAnHdrSource({ picked: '720p' })

      const toggle = hdrToggleIn(await openQualityMenu(user))

      expect(toggle).toHaveAccessibleName('HDR')
      expect(toggle).toHaveAttribute('aria-checked', 'true')
      expect(toggle).not.toHaveAttribute('aria-disabled')
    })

    it.each([
      { playing: 'PQ', sent: 'HDR' },
      { playing: 'HLG', sent: 'HDR' },
      { playing: 'SDR', sent: 'SDR' },
    ] as const)(
      'shouldAskForTheRangePlayingNowWhenTheViewerLeavesAutoForAFixedQuality(playing: $playing)',
      async ({ playing, sent }) => {
        const { log } = await pickForAnHdrSource({
          picked: '720p',
          videoRange: ({ quality }) => (quality === 'AUTO' ? playing : 'PQ'),
        })

        expect(log).toEqual(['create AUTO', 'destroy playback-1', `create HIGH_720P ${sent}`])
      },
    )

    it.each([
      { picked: 'Original', created: 'create ORIGINAL' },
      { picked: 'Auto', created: 'create AUTO' },
    ])(
      'shouldSendNoHdrChoiceWhenTheViewerLeavesAFixedQualityForAutoOrOriginal(picked: $picked)',
      async ({ picked, created }) => {
        const { user, log } = await pickForAnHdrSource({ picked: '720p' })

        await pickQuality(user, picked)
        await showingVideo(choiceStreamUrl(3))

        expect(log.at(-1)).toBe(created)
      },
    )

    it('shouldStartANewPlaybackSessionAtThePlayheadWithTheOtherRangeWhenTheViewerTogglesHdr', async () => {
      const { user, log, video } = await pickForAnHdrSource({ picked: '720p' })
      playheadAt(video, 120)

      await user.click(hdrToggleIn(await openQualityMenu(user)) as HTMLElement)
      await showingVideo(choiceStreamUrl(3))

      expect(log.slice(3)).toEqual(['destroy playback-2', 'create HIGH_720P SDR at 120'])
      expect(hls.config?.videoPreference).toEqual(SDR_ONLY)
      expect(hdrToggleIn(await openQualityMenu(user))).toHaveAttribute('aria-checked', 'false')
      expect(screen.getByRole('button', { name: 'Quality: 720p' })).toBeInTheDocument()
    })

    it('shouldAskForTheOtherRangeInTheAudioLanguageThatPlaysWhenTheViewerTogglesHdr', async () => {
      const { user } = await pickForAnHdrSource({ picked: '720p' })
      const requested = recordRequestedOptions()
      offerHlsTracks({
        audio: [
          { name: 'English', lang: 'en' },
          { name: 'Français', lang: 'fre' },
        ],
        audioTrack: 1,
      })

      await user.click(hdrToggleIn(await openQualityMenu(user)) as HTMLElement)
      await showingVideo(choiceStreamUrl(3))

      expect(requested).toEqual([
        { quality: 'HIGH_720P', dynamicRange: 'SDR', audioLanguage: 'FR' },
      ])
    })

    it('shouldAskForHdrAgainWhenTheViewerTogglesHdrBackOn', async () => {
      const { user, log } = await pickForAnHdrSource({ picked: '720p' })
      await user.click(hdrToggleIn(await openQualityMenu(user)) as HTMLElement)
      await showingVideo(choiceStreamUrl(3))

      await user.click(hdrToggleIn(await openQualityMenu(user)) as HTMLElement)
      await showingVideo(choiceStreamUrl(4))

      expect(log.at(-1)).toBe('create HIGH_720P HDR')
      expect(hdrToggleIn(await openQualityMenu(user))).toHaveAttribute('aria-checked', 'true')
    })

    it('shouldShowSdrInTheHdrToggleWhenTheFixedQualitysHdrCopyFallsBackToAnSdrEncode', async () => {
      const { user } = await pickForAnHdrSource({ picked: '720p' })
      replaceTheRefusedStream(
        { ...FIXED_QUALITY_CONVERTED, sourceRange: 'PQ' },
        { ...replacementStream(1), videoRange: 'SDR' },
      )

      refuseTheStreamsFormat()
      await showingVideo(replacementStream(1).streamUrl)

      expectCaution(qualityChip(), FIXED_QUALITY_EXPLANATION)
      expect(hdrToggleIn(await openQualityMenu(user))).toHaveAttribute('aria-checked', 'false')
    })

    it('shouldDisableTheHdrToggleWithAnExplanationWhenThisPlaybackSetupCannotShowHdr', async () => {
      const { user, log } = await pickForAnHdrSource({
        picked: '720p',
        platform: withoutDecodingInfo,
        videoRange: () => 'SDR',
      })
      const menu = await openQualityMenu(user)
      const toggle = hdrToggleIn(menu) as HTMLElement
      expect(screen.getByText(HDR_UNAVAILABLE)).not.toBeVisible()

      await user.keyboard('{End}')

      expect(toggle).toHaveFocus()
      expect(toggle).toHaveAccessibleName(`HDR. ${HDR_UNAVAILABLE}`)
      expect(toggle).toHaveAttribute('aria-disabled', 'true')
      expect(toggle).toHaveAttribute('aria-checked', 'false')
      expect(screen.getByText(HDR_UNAVAILABLE)).toBeVisible()
      expect(log.at(-1)).toBe('create HIGH_720P SDR')
    })

    it('shouldChangeNothingWhenTheViewerPressesTheUnavailableHdrToggle', async () => {
      const { user, log } = await pickForAnHdrSource({
        picked: '720p',
        platform: withoutDecodingInfo,
        videoRange: () => 'SDR',
      })
      const menu = await openQualityMenu(user)

      await user.click(hdrToggleIn(menu) as HTMLElement)

      expect(screen.getByRole('menu')).toBe(menu)
      expect(log).toHaveLength(3)
    })

    it('shouldLeavePlaybackAsItIsWhenSpaceIsPressedOnTheUnavailableHdrToggle', async () => {
      const { user, log, video } = await pickForAnHdrSource({
        picked: '720p',
        platform: withoutDecodingInfo,
        videoRange: () => 'SDR',
      })
      const paused = video.paused
      await openQualityMenu(user)
      await user.keyboard('{End}')

      await user.keyboard(' ')

      expect(video.paused).toBe(paused)
      expect(log).toHaveLength(3)
    })

    const sdrUnlessAuto = ({ quality }: StreamingOptionsInput): VideoRange =>
      quality === 'AUTO' ? 'PQ' : 'SDR'
    // As the server answers HDR asked for in 720p with SDR.
    const hdrNotKeptIn720p = (
      requested: VideoQuality,
      { dynamicRange }: StreamingOptionsInput,
    ): PlaybackFormatChange | null =>
      requested === 'HIGH_720P' && dynamicRange === 'HDR' ? 'HDR_NOT_KEPT' : null
    const HDR_NOT_KEPT_IN_720P: Partial<PlaybackChoices> & { sourceRange: VideoRange } = {
      sourceRange: 'PQ',
      requestedChoice: 'HIGH_720P',
      playbackChoice: 'HIGH_720P',
      formatChange: 'HDR_NOT_KEPT',
    }
    const SDR_STREAM = { ...replacementStream(2), videoRange: 'SDR' } as const

    it('shouldShowTheHdrCautionWhenTheServerSaysAFixedQualityStartedInSdrUnderTheHdrChoice', async () => {
      const { user, log } = await pickForAnHdrSource({
        picked: '720p',
        videoRange: sdrUnlessAuto,
        formatChange: hdrNotKeptIn720p,
      })

      expect(log.at(-1)).toBe('create HIGH_720P HDR')
      expectCaution(
        screen.getByRole('button', { name: 'Quality: 720p' }),
        HDR_NOT_PLAYED_EXPLANATION,
      )
      const menu = await openQualityMenu(user)
      expectCautionInHeading(menu, HDR_NOT_PLAYED_EXPLANATION)
      expect(marksIn(menu)).toEqual(['720p: the message'])
      expect(hdrToggleIn(menu)).toHaveAttribute('aria-checked', 'false')
    })

    it('shouldShowNoCautionWhenAFixedQualityPlaysSdrUnderTheHdrChoiceWithoutAFormatChange', async () => {
      const { user } = await pickForAnHdrSource({ picked: '720p', videoRange: sdrUnlessAuto })

      expectNoCaution(qualityChip())
      expect(marksIn(await openQualityMenu(user))).toEqual([])
    })

    it('shouldKeepTheHdrCautionsWordsAndAnnounceThemOnceWhenThePlaybackSessionMovesToAnotherStream', async () => {
      servePlaybackChoices({
        sourceRange: 'PQ',
        videoRange: sdrUnlessAuto,
        formatChange: hdrNotKeptIn720p,
      })
      const { user } = renderWithProviders(
        <Player playbackPlatform={showingHdr} mediaFileId="abcd" />,
      )
      const announced = watchAnnouncements()
      await showingVideo(choiceStreamUrl(1))
      await pickQuality(user, '720p')
      await showingVideo(choiceStreamUrl(2))

      moveToAnotherStream('playback-2', HDR_NOT_KEPT_IN_720P, SDR_STREAM)

      await showingVideo(SDR_STREAM.streamUrl)
      expectCaution(qualityChip(), HDR_NOT_PLAYED_EXPLANATION)
      expect(await settledAnnouncements(announced)).toEqual([HDR_NOT_PLAYED_EXPLANATION])
    })

    it('shouldSayHdrCouldNotStayWhenAFixedQualityThatShowedHdrGoesOnInSdr', async () => {
      const { user } = await pickForAnHdrSource({ picked: '720p' })
      expectNoCaution(qualityChip())

      moveToAnotherStream('playback-2', HDR_NOT_KEPT_IN_720P, SDR_STREAM)

      await showingVideo(SDR_STREAM.streamUrl)
      expectCaution(screen.getByRole('button', { name: 'Quality: 720p' }), HDR_NOT_KEPT_EXPLANATION)
      const menu = await openQualityMenu(user)
      expect(marksIn(menu)).toEqual(['720p: the message'])
      expect(hdrToggleIn(menu)).toHaveAttribute('aria-checked', 'false')
    })

    it('shouldMarkAutoAndSayHdrCouldNotStayWhenAutoGivesUpHdrForSdr', async () => {
      servePlaybackChoices({ sourceRange: 'PQ', videoRange: playsHdrUnlessSdrIsChosen })
      const { user } = renderWithProviders(
        <Player playbackPlatform={showingHdr} mediaFileId="abcd" />,
      )
      await showingVideo(choiceStreamUrl(1))

      moveToAnotherStream(
        'playback-1',
        {
          sourceRange: 'PQ',
          requestedChoice: 'AUTO',
          playbackChoice: 'AUTO',
          formatChange: 'HDR_NOT_KEPT',
        },
        SDR_STREAM,
      )

      await showingVideo(SDR_STREAM.streamUrl)
      expectCaution(
        screen.getByRole('button', { name: 'Quality: Auto' }),
        AUTO_HDR_NOT_KEPT_EXPLANATION,
      )
      const menu = await openQualityMenu(user)
      expectCautionInHeading(menu, AUTO_HDR_NOT_KEPT_EXPLANATION)
      expect(marksIn(menu)).toEqual(['Auto: the message'])
    })

    const HDR_TAKEN_BACK_IN_720P = { ...HDR_NOT_KEPT_IN_720P, formatChange: null }
    const HDR_RETURN_STREAM = { ...replacementStream(3), videoRange: 'PQ' } as const

    // A track switch's SDR stream fails before its first frame, so the server takes HDR_NOT_KEPT
    // back once the earlier track plays HDR again.
    it('shouldShowNoHdrCautionWhenTheServerTakesBackHdrNotKeptWhoseSdrStreamShowedNoFrame', async () => {
      const { user } = await pickForAnHdrSource({ picked: '720p' })
      const announced = watchAnnouncements()
      moveToAnotherStream('playback-2', HDR_NOT_KEPT_IN_720P, SDR_STREAM)
      await attachedVideo(SDR_STREAM.streamUrl)

      moveToAnotherStream('playback-2', HDR_TAKEN_BACK_IN_720P, HDR_RETURN_STREAM)

      await showingVideo(HDR_RETURN_STREAM.streamUrl)
      expectNoCaution(qualityChip())
      expect(marksIn(await openQualityMenu(user))).toEqual([])
      expect(await settledAnnouncements(announced)).toEqual([])
    })

    it('shouldTakeDownTheHdrCautionWhenTheNextStreamOfTheFixedQualityNamesNoFormatChange', async () => {
      const { user } = await pickForAnHdrSource({ picked: '720p' })
      moveToAnotherStream('playback-2', HDR_NOT_KEPT_IN_720P, SDR_STREAM)
      await showingVideo(SDR_STREAM.streamUrl)
      expectCaution(qualityChip(), HDR_NOT_KEPT_EXPLANATION)

      moveToAnotherStream('playback-2', HDR_TAKEN_BACK_IN_720P, HDR_RETURN_STREAM)

      await showingVideo(HDR_RETURN_STREAM.streamUrl)
      expectNoCaution(qualityChip())
      expect(marksIn(await openQualityMenu(user))).toEqual([])
    })

    it('shouldClearTheHdrCautionWhenTheViewerPicksAQualityThatPlaysAsAsked', async () => {
      const { user, log } = await pickForAnHdrSource({
        picked: '720p',
        videoRange: sdrUnlessAuto,
        formatChange: hdrNotKeptIn720p,
      })

      await pickQuality(user, '1080p')
      await showingVideo(choiceStreamUrl(3))

      expect(log.at(-1)).toBe('create FULL_HD_1080P SDR')
      expectNoCaution(screen.getByRole('button', { name: 'Quality: 1080p' }))
      expect(marksIn(await openQualityMenu(user))).toEqual([`720p: ${HDR_NOT_PLAYED_EXPLANATION}`])
    })

    it('shouldKeepTheHdrChoiceWhenTheViewerRetries', async () => {
      const { user, log } = await pickForAnHdrSource({ picked: '720p' })
      await user.click(hdrToggleIn(await openQualityMenu(user)) as HTMLElement)
      await showingVideo(choiceStreamUrl(3))

      raiseHlsFatalError()
      await user.click(await screen.findByRole('button', { name: 'Retry playback' }))
      await attachedVideo(choiceStreamUrl(4))

      expect(log.at(-1)).toBe('create HIGH_720P SDR')
    })

    it('shouldShowNoCautionWhenAFixedQualityPlaysTheSdrTheViewerChose', async () => {
      const { user } = await pickForAnHdrSource({ picked: '720p' })

      await user.click(hdrToggleIn(await openQualityMenu(user)) as HTMLElement)
      await showingVideo(choiceStreamUrl(3))

      expectNoCaution(qualityChip())
    })

    describe('when the server refuses the range the toggle asks for', () => {
      // A refusal the server lifts once it has capacity again, and one that stands for the file.
      const FRAME_RATE_REFUSED: SessionRefusal = {
        __typename: 'MediaFileFrameRateUnknownError',
        message:
          "This video needs converting, but the server can't find its frame rate. Ask your server admin to check the file.",
      }
      // Auto plays SDR, so a fixed quality asks for SDR too, and HDR plays only once it is asked for.
      const sdrUntilHdrIsAsked = ({ quality, dynamicRange }: StreamingOptionsInput): VideoRange =>
        quality === 'AUTO' || dynamicRange === 'SDR' ? 'SDR' : 'PQ'

      const refusingCreations =
        (creations: number[], refusal = CAPACITY_REFUSED) =>
        (creation: number) =>
          creations.includes(creation) ? refusal : null

      async function toggleHdrAt(user: UserEvent, video: HTMLVideoElement, seconds: number) {
        playheadAt(video, seconds)
        await user.click(hdrToggleIn(await openQualityMenu(user)) as HTMLElement)
      }

      it.each([CAPACITY_REFUSED, FRAME_RATE_REFUSED])(
        'shouldGoOnInHdrWhereTheViewerWasWithACautionOnQualityWhenSdrIsRefused(refusal: $__typename)',
        async (refusal) => {
          const { user, log, video } = await pickForAnHdrSource({
            picked: '720p',
            refuse: refusingCreations([3], refusal),
          })

          await toggleHdrAt(user, video, 120)

          await showingVideo(choiceStreamUrl(4))
          expect(log.slice(3)).toEqual([
            'destroy playback-2',
            'create HIGH_720P SDR at 120',
            'create HIGH_720P HDR at 120',
          ])
          expect(video.currentTime).toBe(120)
          expect(video.paused).toBe(false)
          expect(screen.queryByRole('alert')).not.toBeInTheDocument()
          const chip = screen.getByRole('button', { name: 'Quality: 720p' })
          expect(chip).not.toHaveAttribute('aria-disabled')
          expectCaution(chip, SDR_REFUSED_EXPLANATION)
          const menu = await openQualityMenu(user)
          expectCautionInHeading(menu, SDR_REFUSED_EXPLANATION)
          expect(marksIn(menu)).toEqual([])
          expect(hdrToggleIn(menu)).toHaveAttribute('aria-checked', 'true')
        },
      )

      it('shouldGoOnInSdrWhereTheViewerWasWithACautionOnQualityWhenHdrIsRefused', async () => {
        const { user, log, video } = await pickForAnHdrSource({
          picked: '720p',
          videoRange: sdrUntilHdrIsAsked,
          refuse: refusingCreations([3]),
        })

        await toggleHdrAt(user, video, 120)

        await showingVideo(choiceStreamUrl(4))
        expect(log.slice(2)).toEqual([
          'create HIGH_720P SDR',
          'destroy playback-2',
          'create HIGH_720P HDR at 120',
          'create HIGH_720P SDR at 120',
        ])
        expect(video.currentTime).toBe(120)
        expectCaution(
          screen.getByRole('button', { name: 'Quality: 720p' }),
          HDR_NOT_PLAYED_EXPLANATION,
        )
        const menu = await openQualityMenu(user)
        expectCautionInHeading(menu, HDR_NOT_PLAYED_EXPLANATION)
        expect(hdrToggleIn(menu)).toHaveAttribute('aria-checked', 'false')
      })

      it('shouldClearTheCautionWhenTheViewerTogglesAgainAndTheRangePlays', async () => {
        const { user, log, video } = await pickForAnHdrSource({
          picked: '720p',
          refuse: refusingCreations([3]),
        })
        await toggleHdrAt(user, video, 120)
        await showingVideo(choiceStreamUrl(4))

        await toggleHdrAt(user, video, 150)

        await showingVideo(choiceStreamUrl(5))
        expect(log.at(-1)).toBe('create HIGH_720P SDR at 150')
        expectNoCaution(qualityChip())
        expect(hdrToggleIn(await openQualityMenu(user))).toHaveAttribute('aria-checked', 'false')
      })

      it('shouldShowTheFormatChangeInsteadOfTheRefusalWhenTheRangeThatGoesOnPlaysConverted', async () => {
        const { user, video } = await pickForAnHdrSource({
          picked: '720p',
          refuse: refusingCreations([3]),
          formatChange: (requested) => (requested === 'HIGH_720P' ? 'COPY_FAILED' : null),
        })

        await toggleHdrAt(user, video, 120)

        await showingVideo(choiceStreamUrl(4))
        expectCaution(qualityChip(), FIXED_QUALITY_EXPLANATION)
      })

      it('shouldRetryTheRangeThatPlayedWhereTheViewerToggledWhenTheServerRefusesItToo', async () => {
        const { user, log, video } = await pickForAnHdrSource({
          picked: '720p',
          refuse: refusingCreations([3, 4]),
        })
        await toggleHdrAt(user, video, 120)
        expect(await screen.findByRole('alert')).toHaveTextContent(CAPACITY_REFUSAL)

        await user.click(screen.getByRole('button', { name: 'Retry playback' }))

        await showingVideo(choiceStreamUrl(5))
        expect(log.slice(4)).toEqual([
          'create HIGH_720P SDR at 120',
          'create HIGH_720P HDR at 120',
          'create HIGH_720P HDR at 120',
        ])
        expect(video.currentTime).toBe(120)
        expectCaution(qualityChip(), SDR_REFUSED_EXPLANATION)
      })

      it('shouldShowTheRefusalWhenThePageReturnsAfterTheToggledRangePlayedAndTheServerRefusesIt', async () => {
        const { user, log, video } = await pickForAnHdrSource({
          picked: '720p',
          refuse: refusingCreations([4]),
        })
        await toggleHdrAt(user, video, 120)
        await showingVideo(choiceStreamUrl(3))

        hideThePage({ persisted: true })
        restoreThePage()

        expect(await screen.findByRole('alert')).toHaveTextContent(CAPACITY_REFUSAL)
        const creations = log.filter((entry) => entry.startsWith('create'))
        expect(creations.slice(2)).toEqual([
          'create HIGH_720P SDR at 120',
          'create HIGH_720P SDR at 120',
        ])
        expectNoCaution(qualityChip())
      })
    })
  })

  describe('direct play', () => {
    const SOURCE_FILE = { id: 'sess-1', streamUrl: '/api/stream/abcd/source.mp4?t=playback-token' }

    // The source file answers each request with `sourceStatus`, as the server's endpoint would.
    function serveDirectPlay({
      sourceStatus = 206,
      startPositionSeconds = null,
      audioTrackPosition = 0,
      audioTracks = [],
      created = [],
    }: {
      sourceStatus?: number
      startPositionSeconds?: number | null
      audioTrackPosition?: number | null
      audioTracks?: DirectPlayAudioTrack[]
      /** Receives each playback session the player asks for. */
      created?: CreatePlaybackSessionInput[]
    } = {}): ReportPlaybackFormatFailureInput[] {
      const reports: ReportPlaybackFormatFailureInput[] = []
      server.use(
        http.get(
          '/api/stream/abcd/source.mp4',
          () =>
            new HttpResponse(new Uint8Array([0]), {
              status: sourceStatus,
              headers: { 'Content-Type': 'video/mp4', 'Content-Range': 'bytes 0-0/1' },
            }),
        ),
        graphql.mutation('CreatePlaybackSession', ({ variables }) => {
          created.push((variables as { input: CreatePlaybackSessionInput }).input)
          return HttpResponse.json({
            data: {
              createPlaybackSession: {
                playbackSession: readyDirectPlaySession({
                  id: 'playback-1',
                  streamSession: {
                    ...SOURCE_FILE,
                    startPositionSeconds,
                    audioTrackPosition,
                    audioTracks,
                  },
                }),
                userErrors: [],
              },
            },
          })
        }),
        graphql.mutation('ReportPlaybackFormatFailure', ({ variables }) => {
          const { input } = variables as { input: ReportPlaybackFormatFailureInput }
          reports.push(input)
          return HttpResponse.json({
            data: {
              reportPlaybackFormatFailure: {
                playbackSession: readyPlaybackSession({
                  id: 'playback-1',
                  streamSession: replacementStream(1),
                  requestedChoice: 'ORIGINAL',
                  playbackChoice: 'ORIGINAL',
                }),
                userErrors: [],
              },
            },
          })
        }),
      )
      recordTimelineReports()
      return reports
    }

    function nameTheSourceFile() {
      server.use(
        graphql.query('PlaybackSession', () =>
          HttpResponse.json({
            data: {
              playbackSession: readyDirectPlaySession({
                id: 'playback-1',
                streamSession: SOURCE_FILE,
              }),
            },
          }),
        ),
      )
    }

    function failTheSourceFile(video: HTMLVideoElement, code: number) {
      Object.defineProperty(video, 'error', { configurable: true, value: { code } })
      fireEvent(video, new Event('error'))
    }

    it('shouldPlayTheSourceFileInTheVideoElementWithoutHlsWhenTheServerChoosesDirectPlay', async () => {
      serveDirectPlay()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)

      const video = await nativeVideo(SOURCE_FILE.streamUrl)
      loadMetadata(video)
      loadFirstFrame(video)

      expect(hls.loadSource).not.toHaveBeenCalled()
      expect(hls.attachMedia).not.toHaveBeenCalled()
      expect(video.paused).toBe(false)
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Quality: Original' })).toBeInTheDocument()
    })

    // The stream session, not the player's request, says where direct play of the file starts.
    it.each([
      { case: 'NamesAStartPosition', startPositionSeconds: 90, seeksTo: 90 },
      { case: 'StartsAtTheBeginning', startPositionSeconds: null, seeksTo: 0 },
    ])(
      'shouldSeekTheSourceFileWhereItsStreamSessionStartsWhenTheStreamSession$case',
      async ({ startPositionSeconds, seeksTo }) => {
        serveDirectPlay({ startPositionSeconds })
        renderWithProviders(
          <Player
            playbackPlatform={withoutDecodingInfo}
            mediaFileId="abcd"
            startPositionSeconds={120}
          />,
        )
        const video = await nativeVideo(SOURCE_FILE.streamUrl)

        loadMetadata(video)

        expect(video.currentTime).toBe(seeksTo)
      },
    )

    it('shouldTurnOffTheForcedTrackThatWebKitShowsAsItListsTheFilesTracks', async () => {
      serveDirectPlay()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const { textTracks } = giveElementTracks(renderedVideo(), {})
      await nativeVideo(SOURCE_FILE.streamUrl)
      const forced: FakeTextTrack = {
        kind: 'forced',
        label: 'English Forced',
        language: 'en',
        mode: 'showing',
      }

      act(() => listTracks(textTracks, [forced]))

      expect(forced.mode).toBe('disabled')
      expect(screen.getByRole('button', { name: 'Subtitles: Off' })).toBeInTheDocument()
    })

    // WebKit lists a file's audio tracks after the file's metadata and before its first frame.
    it('shouldSelectTheAudioTrackTheStreamDecisionNamesWhenTheFirstFrameLoads', async () => {
      serveDirectPlay({ audioTrackPosition: 1 })
      renderWithProviders(<Player playbackPlatform={selectingAudioTracks} mediaFileId="abcd" />)
      const { audioTracks } = giveElementTracks(renderedVideo(), {})
      const video = await nativeVideo(SOURCE_FILE.streamUrl)
      loadMetadata(video)
      const audio: FakeAudioTrack[] = [
        { label: '', language: 'en', enabled: true },
        { label: '', language: 'fr', enabled: false },
      ]
      act(() => listTracks(audioTracks, audio))

      loadFirstFrame(video)

      expect(audio.map((track) => track.enabled)).toEqual([false, true])
      expect(screen.getByRole('button', { name: 'Audio: French' })).toBeInTheDocument()
    })

    it('shouldSelectTheNamedAudioTrackAmongEveryTrackWhenTheElementListsALaterTrackOfTheFileFirst', async () => {
      serveDirectPlay({ audioTrackPosition: 0 })
      renderWithProviders(<Player playbackPlatform={selectingAudioTracks} mediaFileId="abcd" />)
      const { audioTracks } = giveElementTracks(renderedVideo(), {})
      const video = await nativeVideo(SOURCE_FILE.streamUrl)
      const english: FakeAudioTrack = { label: '', language: 'en', enabled: false }
      const french: FakeAudioTrack = { label: '', language: 'fr', enabled: true }
      act(() => listTracks(audioTracks, [french]))
      act(() => listTracks(audioTracks, [english], { at: 0 }))

      loadFirstFrame(video)

      expect([english.enabled, french.enabled]).toEqual([true, false])
    })

    it('shouldKeepTheAudioTrackTheViewerPicksBeforeTheFirstFrameLoads', async () => {
      serveDirectPlay({ audioTrackPosition: 0 })
      const { user } = renderWithProviders(
        <Player playbackPlatform={selectingAudioTracks} mediaFileId="abcd" />,
      )
      const { audioTracks } = giveElementTracks(renderedVideo(), {})
      const video = await nativeVideo(SOURCE_FILE.streamUrl)
      const audio: FakeAudioTrack[] = [
        { label: '', language: 'en', enabled: true },
        { label: '', language: 'fr', enabled: false },
      ]
      act(() => listTracks(audioTracks, audio))
      await user.click(screen.getByRole('button', { name: 'Audio: English' }))
      await user.click(screen.getByRole('menuitemradio', { name: 'French' }))

      loadFirstFrame(video)

      expect(audio.map((track) => track.enabled)).toEqual([false, true])
      expect(screen.getByRole('button', { name: 'Audio: French' })).toBeInTheDocument()
    })

    it('shouldKeepTheAudioTrackPlayingWhenTheViewerPicksItBeforeTheFirstFrameLoads', async () => {
      serveDirectPlay({ audioTrackPosition: 1 })
      const { user } = renderWithProviders(
        <Player playbackPlatform={selectingAudioTracks} mediaFileId="abcd" />,
      )
      const { audioTracks } = giveElementTracks(renderedVideo(), {})
      const video = await nativeVideo(SOURCE_FILE.streamUrl)
      const audio: FakeAudioTrack[] = [
        { label: '', language: 'en', enabled: true },
        { label: '', language: 'fr', enabled: false },
      ]
      act(() => listTracks(audioTracks, audio))
      await user.click(screen.getByRole('button', { name: 'Audio: English' }))
      await user.click(screen.getByRole('menuitemradio', { name: 'English' }))

      loadFirstFrame(video)

      expect(audio.map((track) => track.enabled)).toEqual([true, false])
    })

    it('shouldLeaveTheAudioTracksAloneWhenTheHlsFallbackReplacesTheSourceFileBeforeItsFirstFrame', async () => {
      serveDirectPlay({ audioTrackPosition: 1 })
      renderWithProviders(<Player playbackPlatform={selectingAudioTracks} mediaFileId="abcd" />)
      const { audioTracks } = giveElementTracks(renderedVideo(), {})
      const video = await nativeVideo(SOURCE_FILE.streamUrl)
      const audio: FakeAudioTrack[] = [
        { label: '', language: 'en', enabled: true },
        { label: '', language: 'fr', enabled: false },
      ]
      act(() => listTracks(audioTracks, audio))
      failTheSourceFile(video, 3)
      await attachedVideo(replacementStream(1).streamUrl)

      loadFirstFrame(video)

      expect(audio.map((track) => track.enabled)).toEqual([true, false])
    })

    describe('when the format attempt after a direct-play format failure plays HLS', () => {
      const RENDITIONS: FakeHlsTrack[] = [
        { name: 'English', lang: 'en' },
        { name: 'French', lang: 'fr' },
      ]

      // The file's audio tracks are in `languages`, and the first one plays.
      async function directPlayInWebKit(
        languages: string[] = ['en', 'fr'],
        mediaTitle?: { kind: 'episode'; id: string },
      ): Promise<{
        user: UserEvent
        video: HTMLVideoElement
      }> {
        serveDirectPlay({
          audioTrackPosition: 0,
          audioTracks: languages.map((language, position) => ({ position, language, title: null })),
        })
        const { user } = renderWithProviders(
          <Player
            playbackPlatform={selectingAudioTracks}
            mediaFileId="abcd"
            mediaTitle={mediaTitle}
          />,
        )
        const { audioTracks } = giveElementTracks(renderedVideo(), {})
        const video = await nativeVideo(SOURCE_FILE.streamUrl)
        loadMetadata(video)
        act(() =>
          listTracks(
            audioTracks,
            languages.map((language, position) => ({
              label: '',
              language,
              enabled: position === 0,
            })),
          ),
        )
        return { user, video }
      }

      async function playFrenchInTheFile(user: UserEvent, video: HTMLVideoElement) {
        loadFirstFrame(video)
        await user.click(screen.getByRole('button', { name: 'Audio: English' }))
        await user.click(screen.getByRole('menuitemradio', { name: 'French' }))
      }

      it('shouldPlayTheRenditionOfTheAudioTrackTheViewerChoseInTheFile', async () => {
        const { user, video } = await directPlayInWebKit()
        await playFrenchInTheFile(user, video)

        failTheSourceFile(video, 3)
        await attachedVideo(replacementStream(1).streamUrl)
        offerHlsTracks({ audio: RENDITIONS, audioTrack: 0 })

        expect(hls.audioTrack).toBe(1)
        expect(screen.getByRole('button', { name: 'Audio: French' })).toBeInTheDocument()
      })

      it('shouldPlayTheRenditionOfTheAudioTrackTheViewerChoseInTheFileWhenTheBrowserPlaysHlsItself', async () => {
        hls.supported = false
        const { user, video } = await directPlayInWebKit()
        await playFrenchInTheFile(user, video)

        failTheSourceFile(video, 3)
        await nativeVideo(replacementStream(1).streamUrl)
        const renditions: FakeAudioTrack[] = [
          { label: 'English', language: 'en', enabled: true },
          { label: 'French', language: 'fr', enabled: false },
        ]
        giveElementTracks(video, { audio: renditions })
        loadMetadata(video)
        loadFirstFrame(video)

        expect(renditions.map((track) => track.enabled)).toEqual([false, true])
      })

      it('shouldKeepTheRenditionTheStreamSessionStartsOnWhenItsRenditionsAreNotTheFilesAudioTracks', async () => {
        const { user, video } = await directPlayInWebKit()
        await playFrenchInTheFile(user, video)

        failTheSourceFile(video, 3)
        await attachedVideo(replacementStream(1).streamUrl)
        offerHlsTracks({ audio: [{ name: 'Audio', lang: 'en' }], audioTrack: 0 })

        expect(hls.audioTrack).toBe(0)
      })

      it('shouldKeepTheRenditionTheStreamSessionStartsOnWhenTheFileFailsBeforeItsFirstFrame', async () => {
        const { video } = await directPlayInWebKit()

        failTheSourceFile(video, 3)
        await attachedVideo(replacementStream(1).streamUrl)
        offerHlsTracks({ audio: RENDITIONS, audioTrack: 1 })

        expect(hls.audioTrack).toBe(1)
      })

      it('shouldPlayTheRenditionOfTheAudioTrackTheViewerChoseInTheFileWhenTheFirstHlsAttemptFailsBeforeItsFirstFrame', async () => {
        const { user, video } = await directPlayInWebKit()
        await playFrenchInTheFile(user, video)
        failTheSourceFile(video, 3)
        await attachedVideo(replacementStream(1).streamUrl)
        offerHlsTracks({ audio: RENDITIONS, audioTrack: 0 })
        replaceTheRefusedStream({}, replacementStream(2))

        refuseTheStreamsFormat()

        await attachedVideo(replacementStream(2).streamUrl)
        offerHlsTracks({ audio: RENDITIONS, audioTrack: 0 })
        expect(hls.audioTrack).toBe(1)
      })

      it('shouldLeaveTheNextAttemptsRenditionToTheServerWhenTheViewerPicksAnotherBeforeTheFallbacksFirstFrame', async () => {
        const { user, video } = await directPlayInWebKit()
        await playFrenchInTheFile(user, video)
        failTheSourceFile(video, 3)
        await attachedVideo(replacementStream(1).streamUrl)
        offerHlsTracks({ audio: RENDITIONS, audioTrack: 0 })
        await user.click(screen.getByRole('button', { name: 'Audio: French' }))
        await user.click(screen.getByRole('menuitemradio', { name: 'English' }))
        replaceTheRefusedStream({}, replacementStream(2))

        refuseTheStreamsFormat()

        await attachedVideo(replacementStream(2).streamUrl)
        offerHlsTracks({ audio: RENDITIONS, audioTrack: 0 })
        expect(hls.audioTrack).toBe(0)
      })

      it('shouldKeepTheAudioTrackTheViewerChoseInTheFileWhenTheViewerPicksItAgainBeforeTheFallbacksFirstFrame', async () => {
        const { user, video } = await directPlayInWebKit()
        await playFrenchInTheFile(user, video)
        failTheSourceFile(video, 3)
        await attachedVideo(replacementStream(1).streamUrl)
        offerHlsTracks({ audio: RENDITIONS, audioTrack: 0 })
        await user.click(screen.getByRole('button', { name: 'Audio: French' }))
        await user.click(screen.getByRole('menuitemradio', { name: 'French' }))
        replaceTheRefusedStream({}, replacementStream(2))

        refuseTheStreamsFormat()

        await attachedVideo(replacementStream(2).streamUrl)
        offerHlsTracks({ audio: RENDITIONS, audioTrack: 0 })
        expect(hls.audioTrack).toBe(1)
      })

      it('shouldLeaveTheNextAttemptsAudioTrackToTheServerWhenTheViewerPicksTheShownTrackBeforeTheFirstFrameOfAFallbackTheBrowserPlaysItself', async () => {
        hls.supported = false
        const { user, video } = await directPlayInWebKit()
        await playFrenchInTheFile(user, video)
        failTheSourceFile(video, 3)
        await nativeVideo(replacementStream(1).streamUrl)
        giveElementTracks(video, {
          audio: [
            { label: 'English', language: 'en', enabled: true },
            { label: 'French', language: 'fr', enabled: false },
          ],
        })
        loadMetadata(video)
        await user.click(screen.getByRole('button', { name: 'Audio: English' }))
        await user.click(screen.getByRole('menuitemradio', { name: 'English' }))
        replaceTheRefusedStream({}, replacementStream(2))

        failTheSourceFile(video, 3)

        await nativeVideo(replacementStream(2).streamUrl)
        const renditions: FakeAudioTrack[] = [
          { label: 'English', language: 'en', enabled: true },
          { label: 'French', language: 'fr', enabled: false },
        ]
        giveElementTracks(video, { audio: renditions })
        loadMetadata(video)
        loadFirstFrame(video)
        expect(renditions.map((track) => track.enabled)).toEqual([true, false])
      })

      it('shouldLeaveTheNextStreamSessionsRenditionToTheViewerOnceTheFallbackShowedItsFirstFrame', async () => {
        const { user, video } = await directPlayInWebKit()
        await playFrenchInTheFile(user, video)
        failTheSourceFile(video, 3)
        await attachedVideo(replacementStream(1).streamUrl)
        offerHlsTracks({ audio: RENDITIONS, audioTrack: 0 })
        loadMetadata(video)
        loadFirstFrame(video)
        await user.click(screen.getByRole('button', { name: 'Audio: French' }))
        await user.click(screen.getByRole('menuitemradio', { name: 'English' }))
        server.use(
          graphql.query('PlaybackSession', () =>
            HttpResponse.json({
              data: {
                playbackSession: readyPlaybackSession({
                  id: 'playback-1',
                  streamSession: replacementStream(2),
                }),
              },
            }),
          ),
        )
        const onError = hls.on.mock.calls.findLast(([event]) => event === 'hlsError')?.[1]
        assert(onError)

        act(() =>
          onError('hlsError', {
            fatal: false,
            type: 'networkError',
            details: 'fragLoadError',
            response: { code: 404 },
          }),
        )

        await attachedVideo(replacementStream(2).streamUrl)
        offerHlsTracks({ audio: RENDITIONS, audioTrack: 0 })
        expect(hls.audioTrack).toBe(0)
      })

      it('shouldPlayTheRenditionOfTheAudioTrackTheViewerChoseInTheFileWhenALaterTrackIsAReplacementAudioTrack', async () => {
        const { user, video } = await directPlayInWebKit(['en', 'fr', 'de'])
        replaceTheRefusedStream(
          {},
          {
            ...replacementStream(1),
            replacementAudioTracks: [
              { position: 2, name: 'German', language: 'de', mediaEndSeconds: 7200 },
            ],
          },
        )
        await playFrenchInTheFile(user, video)

        failTheSourceFile(video, 3)

        await attachedVideo(replacementStream(1).streamUrl)
        offerHlsTracks({ audio: RENDITIONS, audioTrack: 0 })
        expect(hls.audioTrack).toBe(1)
      })

      it('shouldStartTheReplacementAudioTracksStreamOnItsOwnTrackWhenTheViewerPicksItBeforeTheFallbacksFirstFrame', async () => {
        const { user, video } = await directPlayInWebKit(['en', 'fr', 'de'])
        replaceTheRefusedStream(
          {},
          {
            ...replacementStream(1),
            replacementAudioTracks: [
              { position: 2, name: 'German', language: 'de', mediaEndSeconds: 7200 },
            ],
          },
        )
        serveAudioTrackSwitch({
          answer: () => ({
            playbackSession: readyPlaybackSession({
              id: 'playback-1',
              streamSession: replacementStream(2),
            }),
            userErrors: [],
          }),
        })
        await playFrenchInTheFile(user, video)
        failTheSourceFile(video, 3)
        await attachedVideo(replacementStream(1).streamUrl)
        offerHlsTracks({ audio: RENDITIONS, audioTrack: 0 })

        await user.click(screen.getByRole('button', { name: 'Audio: French' }))
        await user.click(screen.getByRole('menuitemradio', { name: 'German' }))

        await attachedVideo(replacementStream(2).streamUrl)
        offerHlsTracks({ audio: [...RENDITIONS, { name: 'German', lang: 'de' }], audioTrack: 2 })
        expect(hls.audioTrack).toBe(2)
      })

      it('shouldKeepTheAudioTrackTheViewerChoseInTheFileWhenTheViewerPicksItAgainBeforeTheFirstFrameOfAFallbackThatListsAReplacementAudioTrack', async () => {
        const german = { position: 2, name: 'German', language: 'de', mediaEndSeconds: 7200 }
        const { user, video } = await directPlayInWebKit(['en', 'fr', 'de'])
        replaceTheRefusedStream({}, { ...replacementStream(1), replacementAudioTracks: [german] })
        await playFrenchInTheFile(user, video)
        failTheSourceFile(video, 3)
        await attachedVideo(replacementStream(1).streamUrl)
        offerHlsTracks({ audio: RENDITIONS, audioTrack: 0 })
        await user.click(screen.getByRole('button', { name: 'Audio: French' }))
        await user.click(screen.getByRole('menuitemradio', { name: 'French' }))
        replaceTheRefusedStream({}, { ...replacementStream(2), replacementAudioTracks: [german] })

        refuseTheStreamsFormat()

        await attachedVideo(replacementStream(2).streamUrl)
        offerHlsTracks({ audio: RENDITIONS, audioTrack: 0 })
        expect(hls.audioTrack).toBe(1)
      })

      it('shouldKeepTheAudioTrackTheViewerChoseInTheFileWhenTheServerRefusesAReplacementAudioTrackBeforeTheFallbacksFirstFrame', async () => {
        const GERMAN_ENDED = 'German has ended.'
        const german = { position: 2, name: 'German', language: 'de', mediaEndSeconds: 7200 }
        const { user, video } = await directPlayInWebKit(['en', 'fr', 'de'])
        replaceTheRefusedStream({}, { ...replacementStream(1), replacementAudioTracks: [german] })
        serveAudioTrackSwitch({
          answer: () => ({
            playbackSession: null,
            userErrors: [{ __typename: 'AudioTrackEndedError', message: GERMAN_ENDED }],
          }),
        })
        await playFrenchInTheFile(user, video)
        failTheSourceFile(video, 3)
        await attachedVideo(replacementStream(1).streamUrl)
        offerHlsTracks({ audio: RENDITIONS, audioTrack: 0 })
        await user.click(screen.getByRole('button', { name: 'Audio: French' }))
        await user.click(screen.getByRole('menuitemradio', { name: 'German' }))
        await waitFor(() => expectCaution(audioChip(), GERMAN_ENDED))
        replaceTheRefusedStream({}, { ...replacementStream(2), replacementAudioTracks: [german] })

        refuseTheStreamsFormat()

        await attachedVideo(replacementStream(2).streamUrl)
        offerHlsTracks({ audio: RENDITIONS, audioTrack: 0 })
        expect(hls.audioTrack).toBe(1)
      })

      it('shouldStartTheReplacementAudioTracksStreamOnItsOwnTrackWhenTheSwitchsAnswerIsLostBeforeTheFallbacksFirstFrame', async () => {
        const german = { position: 2, name: 'German', language: 'de', mediaEndSeconds: 7200 }
        const { user, video } = await directPlayInWebKit(['en', 'fr', 'de'])
        replaceTheRefusedStream({}, { ...replacementStream(1), replacementAudioTracks: [german] })
        await playFrenchInTheFile(user, video)
        failTheSourceFile(video, 3)
        await attachedVideo(replacementStream(1).streamUrl)
        offerHlsTracks({ audio: RENDITIONS, audioTrack: 0 })
        server.use(
          graphql.mutation('SwitchPlaybackAudioTrack', () => HttpResponse.error()),
          graphql.query('PlaybackSession', () =>
            HttpResponse.json({
              data: {
                playbackSession: readyPlaybackSession({
                  id: 'playback-1',
                  streamSession: replacementStream(2),
                }),
              },
            }),
          ),
        )

        await user.click(screen.getByRole('button', { name: 'Audio: French' }))
        await user.click(screen.getByRole('menuitemradio', { name: 'German' }))

        await attachedVideo(replacementStream(2).streamUrl)
        offerHlsTracks({ audio: [...RENDITIONS, { name: 'German', lang: 'de' }], audioTrack: 2 })
        expect(hls.audioTrack).toBe(2)
      })

      describe('when the status check finds another stream before the switch to German answers', () => {
        const GERMAN = { position: 2, name: 'German', language: 'de', mediaEndSeconds: 7200 }
        const GERMAN_REFUSAL = 'German could not start. Try again in a moment.'
        const GERMAN_REFUSED = {
          playbackSession: null,
          userErrors: [
            { __typename: 'PlaybackStartupFailedError' as const, message: GERMAN_REFUSAL },
          ],
        }

        // Picks German, whose answer waits for the returned `answered`, then the stream fails and
        // the status check finds the stream `found`.
        async function switchToGermanThenLoseTheStream({
          found,
          answer = { playbackSession: null, userErrors: [] },
          mediaTitle,
        }: {
          found: StreamSessionFields
          answer?: SwitchPlaybackAudioTrackMutation['switchPlaybackAudioTrack']
          mediaTitle?: { kind: 'episode'; id: string }
        }) {
          const { user, video } = await directPlayInWebKit(['en', 'fr', 'de'], mediaTitle)
          replaceTheRefusedStream({}, { ...replacementStream(1), replacementAudioTracks: [GERMAN] })
          const answered = deferred()
          const switches = serveAudioTrackSwitch({
            answered: answered.promise,
            answer: () => answer,
          })
          await playFrenchInTheFile(user, video)
          failTheSourceFile(video, 3)
          await attachedVideo(replacementStream(1).streamUrl)
          offerHlsTracks({ audio: RENDITIONS, audioTrack: 0 })
          server.use(
            graphql.query('PlaybackSession', () =>
              HttpResponse.json({
                data: {
                  playbackSession: readyPlaybackSession({ id: 'playback-1', streamSession: found }),
                },
              }),
            ),
          )
          await user.click(screen.getByRole('button', { name: 'Audio: French' }))
          await user.click(screen.getByRole('menuitemradio', { name: 'German' }))
          await waitFor(() => expect(switches).toHaveLength(1))

          answerTheNextSegmentWith503({ fatal: true })

          await attachedVideo(found.streamUrl)
          return { answered, user }
        }

        it('shouldStartTheStreamThatPlaysGermanOnGerman', async () => {
          const { answered } = await switchToGermanThenLoseTheStream({
            found: replacementStream(2),
          })

          offerHlsTracks({ audio: [...RENDITIONS, { name: 'German', lang: 'de' }], audioTrack: 2 })
          expect(hls.audioTrack).toBe(2)
          answered.resolve()
        })

        it('shouldStartTheRestartThatStillOffersGermanOnTheFilesTrackAndShowACautionForTheLateRefusal', async () => {
          const { answered } = await switchToGermanThenLoseTheStream({
            found: { ...replacementStream(2), replacementAudioTracks: [GERMAN] },
            answer: GERMAN_REFUSED,
          })
          offerHlsTracks({ audio: RENDITIONS, audioTrack: 0 })
          expect(hls.audioTrack).toBe(1)

          answered.resolve()

          await waitFor(() => expectCaution(audioChip(), GERMAN_REFUSAL))
        })

        const FRENCH_STORED = { itemId: 'e1', audioLanguage: 'FR' }
        const startedOnGerman = () =>
          fileSwitch({ id: 'playback-1', from: replacementStream(2).id, to: 3, position: 2 })

        // The switch to German is refused once the returned `answered` resolves, after the stream
        // that the status check found offers German again. Returns each language override stored.
        async function refuseGermanLateAfterTheStreamReturns() {
          const overrides = serveOverrideStores()
          const { answered, user } = await switchToGermanThenLoseTheStream({
            found: { ...replacementStream(2), replacementAudioTracks: [GERMAN] },
            answer: GERMAN_REFUSED,
            mediaTitle: { kind: 'episode', id: 'e1' },
          })
          offerHlsTracks({ audio: RENDITIONS, audioTrack: 0 })
          return { answered, user, overrides }
        }

        async function pickGerman(user: UserEvent) {
          await user.click(audioChip())
          await user.click(screen.getByRole('menuitemradio', { name: 'German' }))
        }

        it('shouldShowNoAudioCautionWhenTheLateRefusalArrivesAfterTheNextSwitchToGermanPlays', async () => {
          const { answered, user, overrides } = await refuseGermanLateAfterTheStreamReturns()
          serveAudioTrackSwitch({ answer: startedOnGerman })
          await pickGerman(user)
          await showingVideo(replacementStream(3).streamUrl)
          const announced = watchAnnouncements()

          answered.resolve()

          // Picks store their languages in order, so German stores once the late refusal settled.
          await waitFor(() =>
            expect(overrides).toEqual([FRENCH_STORED, { itemId: 'e1', audioLanguage: 'DE' }]),
          )
          expect(await settledAnnouncements(announced)).toEqual([])
          expectNoCaution(audioChip())
        })

        it('shouldShowNoAudioCautionForTheLateRefusalWhenTheViewerPicksGermanAgainWhileTheNextSwitchWaits', async () => {
          const { answered, user, overrides } = await refuseGermanLateAfterTheStreamReturns()
          const startedNext = deferred()
          const switches = serveAudioTrackSwitch({
            answer: startedOnGerman,
            answered: startedNext.promise,
          })
          await pickGerman(user)
          await waitFor(() => expect(switches).toHaveLength(1))
          await pickGerman(user)
          startedNext.resolve()
          await showingVideo(replacementStream(3).streamUrl)
          const announced = watchAnnouncements()

          answered.resolve()

          await waitFor(() =>
            expect(overrides).toEqual([FRENCH_STORED, { itemId: 'e1', audioLanguage: 'DE' }]),
          )
          expect(await settledAnnouncements(announced)).toEqual([])
          expectNoCaution(audioChip())
          expect(switches).toHaveLength(1)
        })

        it('shouldShowNoAudioCautionForTheLateRefusalWhenTheStatusCheckFindsTheNextSwitchsStreamFirst', async () => {
          const { answered, user, overrides } = await refuseGermanLateAfterTheStreamReturns()
          const startedNext = deferred()
          const switches = serveAudioTrackSwitch({
            answer: startedOnGerman,
            answered: startedNext.promise,
          })
          await pickGerman(user)
          await waitFor(() => expect(switches).toHaveLength(1))
          moveToAnotherStream('playback-1', {}, replacementStream(3))
          await attachedVideo(replacementStream(3).streamUrl)
          offerHlsTracks({
            audio: [...RENDITIONS, { name: 'German', lang: 'de' }],
            audioTrack: 2,
            subtitles: [{ name: 'English', lang: 'en' }],
          })
          const announced = watchAnnouncements()

          startedNext.resolve()
          answered.resolve()

          // The subtitles store after both switches settled, as picks store in order.
          await user.click(screen.getByRole('button', { name: /^Subtitles/ }))
          await user.click(screen.getByRole('menuitemradio', { name: 'English' }))
          await waitFor(() =>
            expect(overrides).toEqual([
              FRENCH_STORED,
              { itemId: 'e1', subtitleLanguage: 'EN', subtitleMode: 'ALWAYS' },
            ]),
          )
          expect(await settledAnnouncements(announced)).toEqual([])
          expectNoCaution(audioChip())
        })

        it('shouldShowACautionOnAudioWhenTheEarlierSwitchsAnswerIsLostAfterTheNextSwitchsAnswer', async () => {
          const found = { ...replacementStream(2), replacementAudioTracks: [GERMAN] }
          const overrides = serveOverrideStores()
          const { user, video } = await directPlayInWebKit(['en', 'fr', 'de'], {
            kind: 'episode',
            id: 'e1',
          })
          replaceTheRefusedStream({}, { ...replacementStream(1), replacementAudioTracks: [GERMAN] })
          const earlierLost = deferred()
          let switches = 0
          server.use(
            graphql.mutation('SwitchPlaybackAudioTrack', async () => {
              switches += 1
              if (switches === 1) await earlierLost.promise
              return HttpResponse.error()
            }),
          )
          await playFrenchInTheFile(user, video)
          failTheSourceFile(video, 3)
          await attachedVideo(replacementStream(1).streamUrl)
          offerHlsTracks({ audio: RENDITIONS, audioTrack: 0 })
          server.use(
            graphql.query('PlaybackSession', () =>
              HttpResponse.json({
                data: {
                  playbackSession: readyPlaybackSession({ id: 'playback-1', streamSession: found }),
                },
              }),
            ),
          )
          await pickGerman(user)
          await waitFor(() => expect(switches).toBe(1))
          answerTheNextSegmentWith503({ fatal: true })
          const foundVideo = await attachedVideo(found.streamUrl)
          offerHlsTracks({
            audio: RENDITIONS,
            audioTrack: 0,
            subtitles: [{ name: 'English', lang: 'en' }],
          })
          let statusReads = 0
          server.use(
            graphql.query('PlaybackSession', () => {
              statusReads += 1
              return HttpResponse.error()
            }),
          )
          await pickGerman(user)
          // The status read fails, which ends the next switch's status check with its answer lost.
          await waitFor(() => expect(statusReads).toBe(1))
          earlierLost.resolve()
          // The subtitles store once the earlier switch's answer settled, as picks store in order.
          await user.click(screen.getByRole('button', { name: /^Subtitles/ }))
          await user.click(screen.getByRole('menuitemradio', { name: 'English' }))
          await waitFor(() =>
            expect(overrides).toContainEqual({
              itemId: 'e1',
              subtitleLanguage: 'EN',
              subtitleMode: 'ALWAYS',
            }),
          )
          loadMetadata(foundVideo)

          loadFirstFrame(foundVideo)

          await waitFor(() => expectCaution(audioChip(), AUDIO_SWITCH_LOST))
        })
      })
    })

    it.each([
      { case: 'NamesNone', audioTrackPosition: null },
      { case: 'NamesATrackTheElementDoesNotList', audioTrackPosition: 2 },
    ])(
      'shouldKeepTheFilesOwnAudioTrackWhenTheStreamDecision$case',
      async ({ audioTrackPosition }) => {
        serveDirectPlay({ audioTrackPosition })
        renderWithProviders(<Player playbackPlatform={selectingAudioTracks} mediaFileId="abcd" />)
        const { audioTracks } = giveElementTracks(renderedVideo(), {})
        const video = await nativeVideo(SOURCE_FILE.streamUrl)
        const audio: FakeAudioTrack[] = [
          { label: '', language: 'en', enabled: false },
          { label: '', language: 'fr', enabled: true },
        ]
        act(() => listTracks(audioTracks, audio))

        loadFirstFrame(video)

        expect(audio.map((track) => track.enabled)).toEqual([false, true])
      },
    )

    describe('when the player cannot select an audio track in the file', () => {
      const TWO_TRACKS: DirectPlayAudioTrack[] = [
        { position: 0, language: 'eng', title: null },
        { position: 1, language: 'fre', title: null },
      ]
      const SWITCH_REFUSAL =
        "The server can't start this video right now. Try again in a few minutes."

      const directPlayStill = () =>
        readyDirectPlaySession({
          id: 'playback-1',
          streamSession: { ...SOURCE_FILE, audioTrackPosition: 0, audioTracks: TWO_TRACKS },
        })

      async function chooseAudioTrack(user: UserEvent, { from, to }: { from: string; to: string }) {
        await user.click(screen.getByRole('button', { name: `Audio: ${from}` }))
        await user.click(screen.getByRole('menuitemradio', { name: to }))
      }

      async function directPlayAt(seconds: number): Promise<HTMLVideoElement> {
        const video = await nativeVideo(SOURCE_FILE.streamUrl)
        loadMetadata(video)
        loadFirstFrame(video)
        playheadAt(video, seconds)
        return video
      }

      it('shouldOfferTheAudioTracksTheServerListsWhenThePlayerCannotListThem', async () => {
        serveDirectPlay({ audioTracks: TWO_TRACKS })
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        await directPlayAt(0)

        await user.click(screen.getByRole('button', { name: 'Audio: English' }))

        expect(
          screen.getAllByRole('menuitemradio').map((item) => [item.textContent, item.ariaChecked]),
        ).toEqual([
          ['English', 'true'],
          ['French', 'false'],
        ])
      })

      const movedToHls = () => ({
        playbackSession: readyPlaybackSession({
          audioSelection: chosenAudio({ position: 1 }),
          id: 'playback-1',
          streamSession: replacementStream(1),
          requestedChoice: 'ORIGINAL',
          playbackChoice: 'ORIGINAL',
        }),
        userErrors: [],
      })

      const refusedSwitch = () => ({
        playbackSession: directPlayStill(),
        userErrors: [
          { __typename: 'TranscodeCapacityUnavailableError' as const, message: SWITCH_REFUSAL },
        ],
      })

      function renderEpisode() {
        return renderWithProviders(
          <Player
            playbackPlatform={withoutDecodingInfo}
            mediaFileId="abcd"
            mediaTitle={{ kind: 'episode', id: 'e1' }}
          />,
        )
      }

      it('shouldStoreTheChosenTracksLanguageForThatEpisodeOnceTheServerMovesToIt', async () => {
        serveDirectPlay({ audioTracks: TWO_TRACKS })
        serveAudioTrackSwitch({ answer: movedToHls })
        const overrides = serveOverrideStores()
        const { user } = renderEpisode()
        await directPlayAt(0)

        await chooseAudioTrack(user, { from: 'English', to: 'French' })

        const video = await attachedVideo(replacementStream(1).streamUrl)
        loadMetadata(video)
        expect(overrides).toEqual([])
        loadFirstFrame(video)
        await waitFor(() => expect(overrides).toEqual([{ itemId: 'e1', audioLanguage: 'FR' }]))
      })

      it('shouldStoreNoLanguageForASwitchTheServerRefuses', async () => {
        serveDirectPlay({ audioTracks: TWO_TRACKS })
        const answers = [refusedSwitch, movedToHls]
        serveAudioTrackSwitch({ answer: () => (answers.shift() ?? movedToHls)() })
        const overrides = serveOverrideStores()
        const { user } = renderEpisode()
        await directPlayAt(0)
        await chooseAudioTrack(user, { from: 'English', to: 'French' })
        await waitFor(() => expectCaution(audioChip(), SWITCH_REFUSAL))

        await chooseAudioTrack(user, { from: 'English', to: 'French' })

        await showingVideo(replacementStream(1).streamUrl)
        await waitFor(() => expect(overrides).toEqual([{ itemId: 'e1', audioLanguage: 'FR' }]))
      })

      it('shouldClearTheAudioCautionWhenTheViewerPicksAnotherTrackAfterARefusal', async () => {
        serveDirectPlay({ audioTracks: TWO_TRACKS })
        const answers = [refusedSwitch, movedToHls]
        serveAudioTrackSwitch({ answer: () => (answers.shift() ?? movedToHls)() })
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        await directPlayAt(0)
        await chooseAudioTrack(user, { from: 'English', to: 'French' })
        await waitFor(() => expectCaution(audioChip(), SWITCH_REFUSAL))

        await chooseAudioTrack(user, { from: 'English', to: 'French' })

        expectNoCaution(audioChip())
        await attachedVideo(replacementStream(1).streamUrl)
        expectNoCaution(audioChip())
      })

      it('shouldClearTheAudioCautionWhenTheViewerPicksThePlayingTrackAfterARefusal', async () => {
        serveDirectPlay({ audioTracks: TWO_TRACKS })
        const switches = serveAudioTrackSwitch({ answer: refusedSwitch })
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        await directPlayAt(0)
        await chooseAudioTrack(user, { from: 'English', to: 'French' })
        await waitFor(() => expectCaution(audioChip(), SWITCH_REFUSAL))

        await chooseAudioTrack(user, { from: 'English', to: 'English' })

        expectNoCaution(audioChip())
        expect(switches).toHaveLength(1)
      })

      it('shouldShowNoAudioCautionWhenTheViewerPicksThePlayingTrackBeforeTheServerRefusesTheSwitch', async () => {
        serveDirectPlay({ audioTracks: TWO_TRACKS })
        const answered = deferred()
        const switches = serveAudioTrackSwitch({
          answered: answered.promise,
          answer: refusedSwitch,
        })
        const overrides = serveOverrideStores()
        const { user } = renderEpisode()
        const text: FakeTextTrack[] = [
          { kind: 'subtitles', label: 'English', language: 'en', mode: 'disabled' },
        ]
        giveElementTracks(renderedVideo(), { text })
        const announced = watchAnnouncements()
        await directPlayAt(0)
        await chooseAudioTrack(user, { from: 'English', to: 'French' })
        await waitFor(() => expect(switches).toHaveLength(1))
        await chooseAudioTrack(user, { from: 'English', to: 'English' })
        // Switches store in the order the viewer made them, so this one stores only once the
        // refused switch before it has settled.
        await user.click(screen.getByRole('button', { name: 'Subtitles: Off' }))
        await user.click(screen.getByRole('menuitemradio', { name: 'English' }))

        answered.resolve()

        await waitFor(() =>
          expect(overrides).toEqual([
            { itemId: 'e1', subtitleLanguage: 'EN', subtitleMode: 'ALWAYS' },
          ]),
        )
        expect(await settledAnnouncements(announced)).toEqual([])
        expectNoCaution(audioChip())
      })

      it('shouldShowTheAudioCautionWhenTheViewerPicksTheRefusedTrackAgainBeforeTheServerRefusesIt', async () => {
        serveDirectPlay({ audioTracks: TWO_TRACKS })
        const answered = deferred()
        const switches = serveAudioTrackSwitch({
          answered: answered.promise,
          answer: refusedSwitch,
        })
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        await directPlayAt(0)
        await chooseAudioTrack(user, { from: 'English', to: 'French' })
        await waitFor(() => expect(switches).toHaveLength(1))
        await chooseAudioTrack(user, { from: 'English', to: 'English' })
        await chooseAudioTrack(user, { from: 'English', to: 'French' })

        answered.resolve()

        await waitFor(() => expectCaution(audioChip(), SWITCH_REFUSAL))
      })

      it('shouldKeepTheAudioCautionWhenTheViewerPicksSubtitlesAfterARefusal', async () => {
        serveDirectPlay({ audioTracks: TWO_TRACKS })
        serveAudioTrackSwitch({ answer: refusedSwitch })
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        const text: FakeTextTrack[] = [
          { kind: 'subtitles', label: 'English', language: 'en', mode: 'disabled' },
        ]
        giveElementTracks(renderedVideo(), { text })
        await directPlayAt(0)
        await chooseAudioTrack(user, { from: 'English', to: 'French' })
        await waitFor(() => expectCaution(audioChip(), SWITCH_REFUSAL))

        await user.click(screen.getByRole('button', { name: 'Subtitles: Off' }))
        await user.click(screen.getByRole('menuitemradio', { name: 'English' }))

        expect(text.map((track) => track.mode)).toEqual(['showing'])
        expectCaution(audioChip(), SWITCH_REFUSAL)
      })

      it('shouldAnnounceTheAudioCautionOnceWhenTheServerRefusesTheSwitch', async () => {
        serveDirectPlay({ audioTracks: TWO_TRACKS })
        serveAudioTrackSwitch({ answer: refusedSwitch })
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        const announced = watchAnnouncements()
        await directPlayAt(0)

        await chooseAudioTrack(user, { from: 'English', to: 'French' })

        await waitFor(() => expectCaution(audioChip(), SWITCH_REFUSAL))
        expect(await settledAnnouncements(announced)).toEqual([SWITCH_REFUSAL])
      })

      it('shouldOpenTheAudioPickerThatCarriesACautionWhenTheNextStreamOffersOneTrack', async () => {
        serveDirectPlay({ audioTracks: TWO_TRACKS })
        serveAudioTrackSwitch({ answer: refusedSwitch })
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        const video = await directPlayAt(42)
        await chooseAudioTrack(user, { from: 'English', to: 'French' })
        await waitFor(() => expectCaution(audioChip(), SWITCH_REFUSAL))
        failTheSourceFile(video, 3)
        await attachedVideo(replacementStream(1).streamUrl)
        offerHlsTracks({ audio: [{ name: 'English' }], audioTrack: 0 })

        const menu = await openPicker(user, audioChip())

        expectCautionInHeading(menu, SWITCH_REFUSAL)
      })

      // The server refused a switch during direct play, then the source failed and an HLS stream
      // that offers `tracks` replaced it. Returns the open Audio picker.
      async function openTheAudioPickerWithACautionOverHls(tracks: FakeHlsTrack[]) {
        serveDirectPlay({ audioTracks: TWO_TRACKS })
        serveAudioTrackSwitch({ answer: refusedSwitch })
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        const video = await directPlayAt(42)
        await chooseAudioTrack(user, { from: 'English', to: 'French' })
        await waitFor(() => expectCaution(audioChip(), SWITCH_REFUSAL))
        failTheSourceFile(video, 3)
        await attachedVideo(replacementStream(1).streamUrl)
        offerHlsTracks({ audio: tracks, audioTrack: 0 })
        return { user, menu: await openPicker(user, audioChip()) }
      }

      it('shouldKeepShowingTheMessageWhenATrackArrivesWhileFocusIsOnTheCautionInTheHeading', async () => {
        const { user } = await openTheAudioPickerWithACautionOverHls([
          { name: 'English' },
          { name: 'French' },
        ])
        await user.tab({ shift: true })
        expect(messageTooltip(SWITCH_REFUSAL)).toBeVisible()

        offerHlsTracks({
          audio: [{ name: 'English' }, { name: 'French' }, { name: 'German' }],
          audioTrack: 0,
        })

        expect(headingCaution(SWITCH_REFUSAL)).toHaveFocus()
        expect(messageTooltip(SWITCH_REFUSAL)).toBeVisible()
      })

      it('shouldKeepFocusOnTheCautionInTheHeadingWhenTheTrackFocusedBeforeItGoes', async () => {
        const { user, menu } = await openTheAudioPickerWithACautionOverHls([
          { name: 'English' },
          { name: 'French' },
        ])
        await user.keyboard('{ArrowDown}')
        expect(within(menu).getByRole('menuitemradio', { name: 'French' })).toHaveFocus()
        await user.tab({ shift: true })

        offerHlsTracks({ audio: [{ name: 'English' }], audioTrack: 0 })

        expect(headingCaution(SWITCH_REFUSAL)).toHaveFocus()
        expect(messageTooltip(SWITCH_REFUSAL)).toBeVisible()
      })

      // A tap shows the message without focusing the caution, as in Safari, so focus stays on French.
      it.each([
        {
          shownBy: 'hover',
          showTheMessage: (user: UserEvent) => user.hover(headingCaution(SWITCH_REFUSAL)),
        },
        {
          shownBy: 'tap',
          showTheMessage: () => tap(headingCaution(SWITCH_REFUSAL)),
        },
      ])(
        'shouldKeepShowingTheMessageWhenTheTrackThatHasFocusGoes(shown by: $shownBy)',
        async ({ showTheMessage }) => {
          const { user, menu } = await openTheAudioPickerWithACautionOverHls([
            { name: 'English' },
            { name: 'French' },
          ])
          await user.keyboard('{ArrowDown}')
          await showTheMessage(user)
          expect(within(menu).getByRole('menuitemradio', { name: 'French' })).toHaveFocus()
          expect(messageTooltip(SWITCH_REFUSAL)).toBeVisible()

          offerHlsTracks({ audio: [{ name: 'English' }], audioTrack: 0 })

          expect(within(menu).getByRole('menuitemradio', { name: 'English' })).toHaveFocus()
          expect(messageTooltip(SWITCH_REFUSAL)).toBeVisible()
        },
      )

      it('shouldKeepTheMessageOutOfSightWhenTheTrackThatHasFocusGoesWithThePointerElsewhere', async () => {
        const { user, menu } = await openTheAudioPickerWithACautionOverHls([
          { name: 'English' },
          { name: 'French' },
        ])
        await user.keyboard('{ArrowDown}')

        offerHlsTracks({ audio: [{ name: 'English' }], audioTrack: 0 })

        expect(within(menu).getByRole('menuitemradio', { name: 'English' })).toHaveFocus()
        expectMessageOutOfSight(SWITCH_REFUSAL)
      })

      it('shouldHideTheMessageUnderThePointerWhenTheViewerMovesFocusAfterTheFocusedTrackWent', async () => {
        const { user, menu } = await openTheAudioPickerWithACautionOverHls([
          { name: 'English' },
          { name: 'French' },
          { name: 'German' },
        ])
        await user.keyboard('{ArrowDown}{ArrowDown}')
        await user.hover(headingCaution(SWITCH_REFUSAL))
        offerHlsTracks({ audio: [{ name: 'English' }, { name: 'French' }], audioTrack: 0 })
        expect(within(menu).getByRole('menuitemradio', { name: 'English' })).toHaveFocus()
        expect(messageTooltip(SWITCH_REFUSAL)).toBeVisible()

        await user.keyboard('{ArrowDown}')

        expect(within(menu).getByRole('menuitemradio', { name: 'French' })).toHaveFocus()
        expectMessageOutOfSight(SWITCH_REFUSAL)
      })

      it('shouldOpenNoMenuWhenTheAudioChipCarriesACautionWhileTheNextStreamStarts', async () => {
        serveDirectPlay({ audioTracks: TWO_TRACKS })
        serveAudioTrackSwitch({ answer: refusedSwitch })
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        const video = await directPlayAt(42)
        await chooseAudioTrack(user, { from: 'English', to: 'French' })
        await waitFor(() => expectCaution(audioChip(), SWITCH_REFUSAL))
        failTheSourceFile(video, 3)
        await attachedVideo(replacementStream(1).streamUrl)

        await user.click(audioChip())

        expect(screen.queryByRole('menu')).not.toBeInTheDocument()
        expect(audioChip()).toHaveAttribute('aria-disabled', 'true')
        expectCaution(audioChip(), SWITCH_REFUSAL)
      })

      it('shouldStoreOnlyTheTrackTheServerMovesToWhenTheViewerPicksAnotherBeforeItAnswers', async () => {
        serveDirectPlay({
          audioTracks: [...TWO_TRACKS, { position: 2, language: 'ger', title: null }],
        })
        const answered = deferred()
        serveAudioTrackSwitch({ answered: answered.promise, answer: movedToHls })
        const overrides = serveOverrideStores()
        const { user } = renderEpisode()
        await directPlayAt(0)
        await chooseAudioTrack(user, { from: 'English', to: 'French' })

        await chooseAudioTrack(user, { from: 'English', to: 'German' })
        answered.resolve()

        await showingVideo(replacementStream(1).streamUrl)
        await waitFor(() => expect(overrides).toEqual([{ itemId: 'e1', audioLanguage: 'FR' }]))
      })

      it('shouldStoreTheChosenTracksLanguageWhenThePlaybackStatusShowsTheSwitchAfterItsAnswerIsLost', async () => {
        serveDirectPlay({ audioTracks: TWO_TRACKS })
        server.use(
          graphql.mutation('SwitchPlaybackAudioTrack', () => HttpResponse.error()),
          graphql.query('PlaybackSession', () =>
            HttpResponse.json({
              data: {
                playbackSession: movedToHls().playbackSession,
              },
            }),
          ),
        )
        const overrides = serveOverrideStores()
        const { user } = renderEpisode()
        await directPlayAt(0)

        await chooseAudioTrack(user, { from: 'English', to: 'French' })

        await showingVideo(replacementStream(1).streamUrl)
        await waitFor(() => expect(overrides).toEqual([{ itemId: 'e1', audioLanguage: 'FR' }]))
      })

      it('shouldMoveToHlsWhereDirectPlayWasWithTheChosenTrackOnceTheServerAnswersTheSwitch', async () => {
        serveDirectPlay({ audioTracks: TWO_TRACKS })
        const answered = deferred()
        const switches = serveAudioTrackSwitch({
          answered: answered.promise,
          answer: () => ({
            playbackSession: readyPlaybackSession({
              id: 'playback-1',
              streamSession: replacementStream(1),
              requestedChoice: 'ORIGINAL',
              playbackChoice: 'ORIGINAL',
            }),
            userErrors: [],
          }),
        })
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        const video = await directPlayAt(42)

        await chooseAudioTrack(user, { from: 'English', to: 'French' })

        await waitFor(() =>
          expect(switches).toEqual([
            {
              playbackSessionId: 'playback-1',
              streamSessionId: SOURCE_FILE.id,
              selection: { position: 1 },
              positionSeconds: 42,
            },
          ]),
        )
        expect(video).toHaveAttribute('src', SOURCE_FILE.streamUrl)
        answered.resolve()
        await attachedVideo(replacementStream(1).streamUrl)
        loadMetadata(video)
        expect(video.currentTime).toBe(42)
        expect(video.paused).toBe(false)
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      })

      it('shouldAskForTheNewStreamSessionAtTheStartWhenTheViewerSwitchesAfterPlaybackEnded', async () => {
        serveDirectPlay({ audioTracks: TWO_TRACKS })
        const switches = serveAudioTrackSwitch({ answer: movedToHls })
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        const video = await directPlayAt(0)
        playedToTheEnd(video, 120)

        await chooseAudioTrack(user, { from: 'English', to: 'French' })

        await waitFor(() => expect(switches.map((input) => input.positionSeconds)).toEqual([0]))
      })

      it('shouldKeepDirectPlayingAndShowACautionOnAudioWhenTheServerRefusesTheSwitch', async () => {
        serveDirectPlay({ audioTracks: TWO_TRACKS })
        serveAudioTrackSwitch({
          answer: refusedSwitch,
        })
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        const video = await directPlayAt(42)

        await chooseAudioTrack(user, { from: 'English', to: 'French' })

        await waitFor(() =>
          expectCaution(screen.getByRole('button', { name: 'Audio: English' }), SWITCH_REFUSAL),
        )
        expect(video).toHaveAttribute('src', SOURCE_FILE.streamUrl)
        expect(hls.loadSource).not.toHaveBeenCalled()
        expectNoCaution(qualityChip())
        const menu = await openPicker(user, audioChip())
        expectCautionInHeading(menu, SWITCH_REFUSAL)
        expect(marksIn(menu)).toEqual([])
      })

      describe('when the answer to the switch is lost', () => {
        const SWITCH_UNAVAILABLE = 'The audio track could not be switched right now.'
        const failedWith = (extensions: { code: string }) => () =>
          HttpResponse.json({
            data: { switchPlaybackAudioTrack: null },
            errors: [
              { message: SWITCH_UNAVAILABLE, path: ['switchPlaybackAudioTrack'], extensions },
            ],
          })

        function loseTheSwitch(
          lose: () => Response | Promise<Response>,
          playbackSession: () => ReturnType<typeof readyPlaybackSession> = directPlayStill,
        ) {
          server.use(
            graphql.mutation('SwitchPlaybackAudioTrack', lose),
            graphql.query('PlaybackSession', () =>
              HttpResponse.json({ data: { playbackSession: playbackSession() } }),
            ),
          )
        }

        it.each([
          { lostTo: 'a network error', lose: () => HttpResponse.error(), shown: AUDIO_SWITCH_LOST },
          {
            lostTo: 'an UNAVAILABLE error',
            lose: failedWith({ code: 'UNAVAILABLE' }),
            shown: SWITCH_UNAVAILABLE,
          },
          {
            lostTo: 'an INTERNAL error',
            lose: failedWith({ code: 'INTERNAL' }),
            shown: AUDIO_SWITCH_LOST,
          },
        ])(
          'shouldKeepDirectPlayingAndShowACautionOnAudioWhenTheStatusShowsNoSwitch(lost to: $lostTo)',
          async ({ lose, shown }) => {
            serveDirectPlay({ audioTracks: TWO_TRACKS })
            const sent = deferred()
            const answered = deferred()
            const statusAsked = deferred()
            loseTheSwitch(
              async () => {
                sent.resolve()
                await answered.promise
                return lose()
              },
              () => {
                statusAsked.resolve()
                return directPlayStill()
              },
            )
            const { user } = renderWithProviders(
              <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
            )
            const video = await directPlayAt(42)
            await chooseAudioTrack(user, { from: 'English', to: 'French' })
            await sent.promise
            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

            answered.resolve()

            await statusAsked.promise
            await act(async () => vi.advanceTimersByTimeAsync(PLAYBACK_START_TIMEOUT_MS - 1))
            expectNoCaution(audioChip())
            await act(async () => vi.advanceTimersByTimeAsync(1))
            vi.useRealTimers()
            await waitFor(() => expectCaution(audioChip(), shown))
            expect(video).toHaveAttribute('src', SOURCE_FILE.streamUrl)
            expect(screen.queryByRole('alert')).not.toBeInTheDocument()
          },
        )

        it('shouldShowACautionOnAudioWhenTheStatusCannotBeRead', async () => {
          serveDirectPlay({ audioTracks: TWO_TRACKS })
          server.use(
            graphql.mutation('SwitchPlaybackAudioTrack', () => HttpResponse.error()),
            graphql.query('PlaybackSession', () => HttpResponse.error()),
          )
          const { user } = renderWithProviders(
            <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
          )
          const video = await directPlayAt(42)

          await chooseAudioTrack(user, { from: 'English', to: 'French' })

          await waitFor(() => expectCaution(audioChip(), AUDIO_SWITCH_LOST))
          expect(video).toHaveAttribute('src', SOURCE_FILE.streamUrl)
        })

        const FRENCH_FAILED = "French couldn't start. Choose the audio track again."
        it.each([
          { told: 'no failure', trackSwitchFailure: null, shown: AUDIO_SWITCH_LOST },
          {
            told: 'the failed switch',
            trackSwitchFailure: { track: 'AUDIO' as const, message: FRENCH_FAILED },
            shown: FRENCH_FAILED,
          },
        ])(
          'shouldShowACautionOnAudioAtTheFirstFrameWhenTheStatusNamesAStreamOnTheEarlierTrack(status tells: $told)',
          async ({ trackSwitchFailure, shown }) => {
            serveDirectPlay({ audioTracks: TWO_TRACKS })
            const earlierTrack = {
              ...replacementStream(1),
              replacementAudioTracks: [
                { position: 1, name: 'French', language: 'fr', mediaEndSeconds: 7200 },
              ],
            }
            loseTheSwitch(
              () => HttpResponse.error(),
              () =>
                readyPlaybackSession({
                  id: 'playback-1',
                  streamSession: earlierTrack,
                  trackSwitchFailure,
                }),
            )
            const { user } = renderWithProviders(
              <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
            )
            await directPlayAt(42)
            await chooseAudioTrack(user, { from: 'English', to: 'French' })
            const video = await attachedVideo(earlierTrack.streamUrl)
            loadMetadata(video)
            expectNoCaution(audioChip())

            loadFirstFrame(video)

            await waitFor(() => expectCaution(audioChip(), shown))
          },
        )

        it('shouldShowNoAudioCautionWhenTheViewerPicksAnotherTrackWhileTheStatusChecksTheSwitch', async () => {
          serveDirectPlay({
            audioTracks: [...TWO_TRACKS, { position: 2, language: 'ger', title: null }],
          })
          const statusAsked = deferred()
          const statusAnswered = deferred()
          server.use(
            graphql.mutation('SwitchPlaybackAudioTrack', () => HttpResponse.error()),
            graphql.query('PlaybackSession', async () => {
              statusAsked.resolve()
              await statusAnswered.promise
              return HttpResponse.error()
            }),
          )
          const { user } = renderWithProviders(
            <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
          )
          const video = await directPlayAt(42)
          vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout'] })
          await chooseAudioTrack(user, { from: 'English', to: 'French' })
          await statusAsked.promise
          await chooseAudioTrack(user, { from: 'English', to: 'German' })

          statusAnswered.resolve()

          await act(async () => vi.advanceTimersByTimeAsync(1_000))
          vi.useRealTimers()
          expectNoCaution(audioChip())
          expect(video).toHaveAttribute('src', SOURCE_FILE.streamUrl)
        })

        it('shouldTakeDownTheAudioCautionWhenAStreamPlaysTheChosenTrackAfterAll', async () => {
          serveDirectPlay({ audioTracks: TWO_TRACKS })
          let statusReads = 0
          server.use(
            graphql.mutation('SwitchPlaybackAudioTrack', () => HttpResponse.error()),
            graphql.query('PlaybackSession', () => {
              statusReads += 1
              if (statusReads === 1) return HttpResponse.error()
              return HttpResponse.json({
                data: {
                  playbackSession: readyPlaybackSession({
                    id: 'playback-1',
                    streamSession: replacementStream(1),
                  }),
                },
              })
            }),
          )
          const { user } = renderWithProviders(
            <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
          )
          const video = await directPlayAt(42)
          await chooseAudioTrack(user, { from: 'English', to: 'French' })
          await waitFor(() => expectCaution(audioChip(), AUDIO_SWITCH_LOST))

          failTheSourceFile(video, 3)
          await attachedVideo(replacementStream(1).streamUrl)
          loadMetadata(video)
          loadFirstFrame(video)

          await waitFor(() => expectNoCaution(audioChip()))
        })

        it('shouldShowNoAudioCautionWhenThePageReturnsWhileTheStatusChecksTheSwitch', async () => {
          serveDirectPlay({ audioTracks: TWO_TRACKS })
          const statusAsked = deferred()
          loseTheSwitch(
            () => HttpResponse.error(),
            () => {
              statusAsked.resolve()
              return directPlayStill()
            },
          )
          let created = 0
          server.use(
            graphql.mutation('CreatePlaybackSession', () => {
              created += 1
            }),
          )
          const { user } = renderWithProviders(
            <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
          )
          await directPlayAt(42)
          vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout'] })
          await chooseAudioTrack(user, { from: 'English', to: 'French' })
          await statusAsked.promise

          hideThePage({ persisted: true })
          restoreThePage()

          await waitFor(() => expect(created).toBe(2))
          await act(async () => vi.advanceTimersByTimeAsync(PLAYBACK_START_TIMEOUT_MS))
          vi.useRealTimers()
          expectNoCaution(audioChip())
        })

        it('shouldShowNoAudioCautionWhenTheStatusShowsTheSwitch', async () => {
          serveDirectPlay({ audioTracks: TWO_TRACKS })
          loseTheSwitch(failedWith({ code: 'INTERNAL' }), () => movedToHls().playbackSession)
          const overrides = serveOverrideStores()
          const { user } = renderEpisode()
          const announced = watchAnnouncements()
          await directPlayAt(0)

          await chooseAudioTrack(user, { from: 'English', to: 'French' })

          const video = await attachedVideo(replacementStream(1).streamUrl)
          loadMetadata(video)
          loadFirstFrame(video)
          await waitFor(() => expect(overrides).toEqual([{ itemId: 'e1', audioLanguage: 'FR' }]))
          expectNoCaution(audioChip())
          expect(await settledAnnouncements(announced)).toEqual([])
        })
      })

      it('shouldKeepDirectPlayingWhenTheServerKeepsTheSameStreamSession', async () => {
        serveDirectPlay({ audioTracks: TWO_TRACKS })
        const switches = serveAudioTrackSwitch({
          answer: () => ({ playbackSession: directPlayStill(), userErrors: [] }),
        })
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        const video = await directPlayAt(42)

        await chooseAudioTrack(user, { from: 'English', to: 'French' })

        await waitFor(() => expect(switches).toHaveLength(1))
        // A handover would release the file and show the starting phase without controls.
        await expect
          .poll(() => screen.getByRole('button', { name: 'Audio: English' }))
          .toBeInTheDocument()
        expect(video).toHaveAttribute('src', SOURCE_FILE.streamUrl)
        expect(video.currentTime).toBe(42)
        expect(hls.loadSource).not.toHaveBeenCalled()
      })

      it('shouldReportADirectPlayFailureThatArrivesWhileTheServerRefusesTheSwitch', async () => {
        const reports = serveDirectPlay({ audioTracks: TWO_TRACKS })
        const answered = deferred()
        const switches = serveAudioTrackSwitch({
          answered: answered.promise,
          answer: refusedSwitch,
        })
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        const video = await directPlayAt(42)
        await chooseAudioTrack(user, { from: 'English', to: 'French' })
        await waitFor(() => expect(switches).toHaveLength(1))

        failTheSourceFile(video, 3)
        expect(reports).toEqual([])
        answered.resolve()

        await attachedVideo(replacementStream(1).streamUrl)
        expect(reports).toEqual([
          {
            playbackSessionId: 'playback-1',
            streamSessionId: SOURCE_FILE.id,
            reason: 'DECODE_ERROR',
          },
        ])
      })

      it('shouldAttachTheStreamThePlaybackStatusNamesWhenTheSwitchsAnswerIsLost', async () => {
        serveDirectPlay({ audioTracks: TWO_TRACKS })
        server.use(
          graphql.mutation('SwitchPlaybackAudioTrack', () => HttpResponse.error()),
          graphql.query('PlaybackSession', () =>
            HttpResponse.json({
              data: {
                playbackSession: readyPlaybackSession({
                  id: 'playback-1',
                  streamSession: replacementStream(1),
                }),
              },
            }),
          ),
        )
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        const video = await directPlayAt(42)

        await chooseAudioTrack(user, { from: 'English', to: 'French' })

        await attachedVideo(replacementStream(1).streamUrl)
        loadMetadata(video)
        expect(video.currentTime).toBe(42)
      })

      it('shouldAskForOneSwitchWhenTheViewerPicksAgainBeforeTheServerAnswers', async () => {
        serveDirectPlay({
          audioTracks: [...TWO_TRACKS, { position: 2, language: 'ger', title: null }],
        })
        const answered = deferred()
        const switches = serveAudioTrackSwitch({
          answered: answered.promise,
          answer: () => ({ playbackSession: directPlayStill(), userErrors: [] }),
        })
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        await directPlayAt(42)
        await chooseAudioTrack(user, { from: 'English', to: 'French' })
        await waitFor(() => expect(switches).toHaveLength(1))

        await chooseAudioTrack(user, { from: 'English', to: 'German' })
        answered.resolve()

        await waitFor(() =>
          expect(screen.getByRole('button', { name: 'Audio: English' })).toBeEnabled(),
        )
        expect(switches.map((input) => input.selection.position)).toEqual([1])
      })

      // The server ends the direct-play stream session as it answers, so a range request can fail.
      it('shouldMoveToHlsWhereDirectPlayWasWhenTheSourceFileFailsBeforeTheSwitchIsAnswered', async () => {
        serveDirectPlay({ audioTracks: TWO_TRACKS })
        const answered = deferred()
        const switches = serveAudioTrackSwitch({
          answered: answered.promise,
          answer: () => ({
            playbackSession: readyPlaybackSession({
              id: 'playback-1',
              streamSession: replacementStream(1),
            }),
            userErrors: [],
          }),
        })
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        const video = await directPlayAt(42)
        await chooseAudioTrack(user, { from: 'English', to: 'French' })
        await waitFor(() => expect(switches).toHaveLength(1))

        failTheSourceFile(video, 2)
        answered.resolve()

        await attachedVideo(replacementStream(1).streamUrl)
        loadMetadata(video)
        expect(video.currentTime).toBe(42)
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      })

      it('shouldPlayTheRenditionTheServerStartsOnWhenTheSourceFileFailsWhileTheSwitchsAnswerIsLost', async () => {
        serveDirectPlay({ audioTracks: TWO_TRACKS })
        const answered = deferred()
        let asked = 0
        server.use(
          graphql.mutation('SwitchPlaybackAudioTrack', async () => {
            asked += 1
            await answered.promise
            return HttpResponse.error()
          }),
        )
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        const video = await directPlayAt(42)
        await chooseAudioTrack(user, { from: 'English', to: 'French' })
        await waitFor(() => expect(asked).toBe(1))

        failTheSourceFile(video, 3)
        answered.resolve()

        await attachedVideo(replacementStream(1).streamUrl)
        offerHlsTracks({
          audio: [
            { name: 'English', lang: 'en' },
            { name: 'French', lang: 'fr' },
          ],
          audioTrack: 1,
        })
        expect(hls.audioTrack).toBe(1)
        expectNoCaution(audioChip())
      })

      it('shouldShowThePlaybackFailureWhenTheSourceFileFailsAndTheServerRefusesTheSwitch', async () => {
        serveDirectPlay({ audioTracks: TWO_TRACKS, sourceStatus: 500 })
        const answered = deferred()
        serveAudioTrackSwitch({
          answered: answered.promise,
          answer: refusedSwitch,
        })
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        const video = await directPlayAt(42)
        await chooseAudioTrack(user, { from: 'English', to: 'French' })

        failTheSourceFile(video, 2)
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
        answered.resolve()

        expect(await screen.findByRole('alert')).toHaveTextContent("Playback couldn't start.")
      })

      it('shouldReportTheReplacementsOwnFailureWhenAStallsStatusAttachesItDuringTheSwitch', async () => {
        const reports = serveDirectPlay({ audioTracks: TWO_TRACKS })
        server.use(
          graphql.query('PlaybackSession', () =>
            HttpResponse.json({
              data: {
                playbackSession: readyPlaybackSession({
                  id: 'playback-1',
                  streamSession: replacementStream(1),
                }),
              },
            }),
          ),
        )
        const answered = deferred()
        const switches = serveAudioTrackSwitch({
          answered: answered.promise,
          answer: () => ({ playbackSession: directPlayStill(), userErrors: [] }),
        })
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        const video = await directPlayAt(42)
        vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout'] })
        stallAt(video, 42)
        await act(async () => vi.advanceTimersByTimeAsync(STALL_LIMIT_MS - 10_000))
        await chooseAudioTrack(user, { from: 'English', to: 'French' })
        await vi.waitFor(() => expect(switches).toHaveLength(1))
        await act(async () => vi.advanceTimersByTimeAsync(10_000))
        vi.useRealTimers()
        await attachedVideo(replacementStream(1).streamUrl)

        refuseTheStreamsFormat()

        await waitFor(() =>
          expect(reports).toEqual([
            {
              playbackSessionId: 'playback-1',
              streamSessionId: replacementStream(1).id,
              reason: 'UNSUPPORTED_FORMAT',
            },
          ]),
        )
        answered.resolve()
      })

      it('shouldMoveToHlsWhenTheSourceFileFailsWhileTheStatusAnswersALostSwitch', async () => {
        serveDirectPlay({ audioTracks: TWO_TRACKS })
        const statusAsked = deferred()
        const statusAnswered = deferred()
        server.use(
          graphql.mutation('SwitchPlaybackAudioTrack', () => HttpResponse.error()),
          graphql.query('PlaybackSession', async () => {
            statusAsked.resolve()
            await statusAnswered.promise
            return HttpResponse.json({
              data: {
                playbackSession: readyPlaybackSession({
                  id: 'playback-1',
                  streamSession: replacementStream(1),
                }),
              },
            })
          }),
        )
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        const video = await directPlayAt(42)
        await chooseAudioTrack(user, { from: 'English', to: 'French' })
        await statusAsked.promise

        failTheSourceFile(video, 2)
        statusAnswered.resolve()

        await attachedVideo(replacementStream(1).streamUrl)
        loadMetadata(video)
        expect(video.currentTime).toBe(42)
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      })

      it('shouldPlayTheRenditionTheServerStartsOnWhenTheSourceFileFailsWhileTheStatusOfALostSwitchFails', async () => {
        serveDirectPlay({ audioTracks: TWO_TRACKS })
        const statusAsked = deferred()
        const statusAnswered = deferred()
        server.use(
          graphql.mutation('SwitchPlaybackAudioTrack', () => HttpResponse.error()),
          graphql.query('PlaybackSession', async () => {
            statusAsked.resolve()
            await statusAnswered.promise
            return HttpResponse.error()
          }),
        )
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        const video = await directPlayAt(42)
        await chooseAudioTrack(user, { from: 'English', to: 'French' })
        await statusAsked.promise

        failTheSourceFile(video, 3)
        statusAnswered.resolve()

        await attachedVideo(replacementStream(1).streamUrl)
        offerHlsTracks({
          audio: [
            { name: 'English', lang: 'en' },
            { name: 'French', lang: 'fr' },
          ],
          audioTrack: 1,
        })
        expect(hls.audioTrack).toBe(1)
        expectNoCaution(audioChip())
      })

      it('shouldMoveToHlsWhenTheSourceFileFailsWhileAStallsStatusCheckAnswersALostSwitch', async () => {
        serveDirectPlay({ audioTracks: TWO_TRACKS })
        const switchLost = deferred()
        const checkAsked = deferred()
        const checkAnswered = deferred()
        let statusReads = 0
        const replacement = () =>
          readyPlaybackSession({ id: 'playback-1', streamSession: replacementStream(1) })
        server.use(
          graphql.mutation('SwitchPlaybackAudioTrack', async () => {
            await switchLost.promise
            return HttpResponse.error()
          }),
          // Hold the stall deadline's final read while the switch loses its answer.
          graphql.query('PlaybackSession', async () => {
            statusReads += 1
            if (statusReads === 2) {
              checkAsked.resolve()
              await checkAnswered.promise
            }
            const playbackSession = statusReads === 1 ? directPlayStill() : replacement()
            return HttpResponse.json({ data: { playbackSession } })
          }),
        )
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        const video = await directPlayAt(42)
        vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout'] })
        stallAt(video, 42)
        await act(async () => vi.advanceTimersByTimeAsync(STALL_LIMIT_MS - 10_000))
        await chooseAudioTrack(user, { from: 'English', to: 'French' })
        await act(async () => vi.advanceTimersByTimeAsync(10_000))
        vi.useRealTimers()
        await checkAsked.promise
        failTheSourceFile(video, 2)

        switchLost.resolve()
        checkAnswered.resolve()

        await attachedVideo(replacementStream(1).streamUrl)
        loadMetadata(video)
        expect(video.currentTime).toBe(42)
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      })

      it('shouldAttachTheStreamTheStatusNamesWhenTheSwitchedStreamFailsWhileAStallsStatusCheckIsStillOut', async () => {
        serveDirectPlay({ audioTracks: TWO_TRACKS })
        const answered = deferred()
        serveAudioTrackSwitch({
          answered: answered.promise,
          answer: () => ({
            playbackSession: readyPlaybackSession({
              id: 'playback-1',
              streamSession: replacementStream(1),
            }),
            userErrors: [],
          }),
        })
        const checkAsked = deferred()
        const checkAnswered = deferred()
        let statusReads = 0
        let switchedStreamFailed = false
        const playbackOn = (replacement: number) =>
          readyPlaybackSession({ id: 'playback-1', streamSession: replacementStream(replacement) })
        server.use(
          // Hold the stall deadline's final read across the switch and the next failure.
          graphql.query('PlaybackSession', async () => {
            statusReads += 1
            if (!switchedStreamFailed && statusReads === 2) {
              checkAsked.resolve()
              await checkAnswered.promise
            }
            let playbackSession = playbackOn(switchedStreamFailed ? 2 : 1)
            if (statusReads === 1) playbackSession = directPlayStill()
            return HttpResponse.json({ data: { playbackSession } })
          }),
        )
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        const video = await directPlayAt(42)
        vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout'] })
        stallAt(video, 42)
        await act(async () => vi.advanceTimersByTimeAsync(STALL_LIMIT_MS - 10_000))
        await chooseAudioTrack(user, { from: 'English', to: 'French' })
        await act(async () => vi.advanceTimersByTimeAsync(10_000))
        vi.useRealTimers()
        await checkAsked.promise
        answered.resolve()
        await attachedVideo(replacementStream(1).streamUrl)

        switchedStreamFailed = true
        answerTheNextSegmentWith503({ fatal: true })

        await attachedVideo(replacementStream(2).streamUrl)
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
        checkAnswered.resolve()
      })

      it('shouldShowThePlaybackFailureWhenTheSourceFileFailsAndTheStatusStillNamesItAfterALostSwitch', async () => {
        serveDirectPlay({ audioTracks: TWO_TRACKS, sourceStatus: 500 })
        const statusAsked = deferred()
        server.use(
          graphql.mutation('SwitchPlaybackAudioTrack', () => HttpResponse.error()),
          graphql.query('PlaybackSession', () => {
            statusAsked.resolve()
            return HttpResponse.json({ data: { playbackSession: directPlayStill() } })
          }),
        )
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        const video = await directPlayAt(42)
        vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout'] })
        await chooseAudioTrack(user, { from: 'English', to: 'French' })
        await statusAsked.promise

        failTheSourceFile(video, 2)
        await act(async () => vi.advanceTimersByTimeAsync(PLAYBACK_START_TIMEOUT_MS - 1_000))
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
        await act(async () => vi.advanceTimersByTimeAsync(1_000))
        vi.useRealTimers()

        expect(await screen.findByRole('alert')).toHaveTextContent("Playback couldn't start.")
      })

      it('shouldKeepDirectPlayingWhenAStallThatOutlastedItsLimitEndsWhileTheStatusAnswersALostSwitch', async () => {
        serveDirectPlay({ audioTracks: TWO_TRACKS })
        const switchAsked = deferred()
        const switchLost = deferred()
        let statusReads = 0
        server.use(
          graphql.mutation('SwitchPlaybackAudioTrack', async () => {
            switchAsked.resolve()
            await switchLost.promise
            return HttpResponse.error()
          }),
          graphql.query('PlaybackSession', () => {
            statusReads += 1
            return HttpResponse.json({ data: { playbackSession: directPlayStill() } })
          }),
        )
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        const video = await directPlayAt(42)
        vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout'] })
        stallAt(video, 42)
        await act(async () => vi.advanceTimersByTimeAsync(STALL_LIMIT_MS - 10_000))
        await chooseAudioTrack(user, { from: 'English', to: 'French' })
        await switchAsked.promise
        await act(async () => vi.advanceTimersByTimeAsync(10_000))
        // The waiting element asked for a real end; the second read is the stall's own, and the
        // third is the lost switch's status check.
        await vi.waitFor(() => expect(statusReads).toBe(2))
        await act(async () => vi.advanceTimersByTimeAsync(100))
        switchLost.resolve()
        await vi.waitFor(() => expect(statusReads).toBe(3))

        resumeAfterTheStall(video)
        await act(async () => vi.advanceTimersByTimeAsync(PLAYBACK_START_TIMEOUT_MS))
        vi.useRealTimers()

        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
        expect(video).toHaveAttribute('src', SOURCE_FILE.streamUrl)
        expect(video.currentTime).toBe(43)
      })

      it('shouldMoveToHlsWhenAStallOutlastsItsLimitWhileTheSwitchIsPending', async () => {
        serveDirectPlay({ audioTracks: TWO_TRACKS })
        server.use(
          graphql.query('PlaybackSession', () =>
            HttpResponse.json({ data: { playbackSession: directPlayStill() } }),
          ),
        )
        const answered = deferred()
        const switches = serveAudioTrackSwitch({
          answered: answered.promise,
          answer: () => ({
            playbackSession: readyPlaybackSession({
              id: 'playback-1',
              streamSession: replacementStream(1),
            }),
            userErrors: [],
          }),
        })
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        const video = await directPlayAt(42)
        vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout'] })
        stallAt(video, 42)
        await act(async () => vi.advanceTimersByTimeAsync(STALL_LIMIT_MS - 10_000))
        await chooseAudioTrack(user, { from: 'English', to: 'French' })
        await vi.waitFor(() => expect(switches).toHaveLength(1))

        await act(async () => vi.advanceTimersByTimeAsync(10_000))
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
        vi.useRealTimers()
        answered.resolve()

        await attachedVideo(replacementStream(1).streamUrl)
        loadMetadata(video)
        expect(video.currentTime).toBe(42)
      })

      it.each([
        { case: 'Ended', recover: resumeAfterTheStall },
        {
          // The new wait has not outlasted a limit of its own.
          case: 'EndedAndAnotherWaitBegan',
          recover: (video: HTMLVideoElement) => {
            resumeAfterTheStall(video)
            stallAt(video, video.currentTime)
          },
        },
        {
          // The element fires its playing event from a queued task, after the server answers.
          case: 'HadItsMediaBeforeTheElementSaidSo',
          recover: (video: HTMLVideoElement) => {
            setReadyState(video, HTMLMediaElement.HAVE_ENOUGH_DATA)
            playheadAt(video, video.currentTime + 1)
          },
        },
      ])(
        'shouldKeepDirectPlayingWhenTheServerRefusesTheSwitchAfterAStallThatOutlastedItsLimit$case',
        async ({ recover }) => {
          serveDirectPlay({ audioTracks: TWO_TRACKS })
          let statusReads = 0
          server.use(
            graphql.query('PlaybackSession', () => {
              statusReads += 1
              return HttpResponse.json({ data: { playbackSession: directPlayStill() } })
            }),
          )
          const answered = deferred()
          const switches = serveAudioTrackSwitch({
            answered: answered.promise,
            answer: refusedSwitch,
          })
          const { user } = renderWithProviders(
            <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
          )
          const video = await directPlayAt(42)
          vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout'] })
          stallAt(video, 42)
          await act(async () => vi.advanceTimersByTimeAsync(STALL_LIMIT_MS - 10_000))
          await chooseAudioTrack(user, { from: 'English', to: 'French' })
          await vi.waitFor(() => expect(switches).toHaveLength(1))
          await act(async () => vi.advanceTimersByTimeAsync(10_000))
          // The waiting element asked for a real end; the second read is the stall's own.
          await vi.waitFor(() => expect(statusReads).toBe(2))
          await act(async () => vi.advanceTimersByTimeAsync(100))
          vi.useRealTimers()

          recover(video)
          answered.resolve()

          await waitFor(() => expectCaution(audioChip(), SWITCH_REFUSAL))
          expect(video).toHaveAttribute('src', SOURCE_FILE.streamUrl)
          expect(video.currentTime).toBe(43)
          expect(screen.queryByRole('alert')).not.toBeInTheDocument()
        },
      )

      it('shouldShowThePlaybackFailureWhenAStallOutlastsItsLimitAndTheServerRefusesTheSwitch', async () => {
        serveDirectPlay({ audioTracks: TWO_TRACKS })
        let statusReads = 0
        server.use(
          graphql.query('PlaybackSession', () => {
            statusReads += 1
            return HttpResponse.json({ data: { playbackSession: directPlayStill() } })
          }),
        )
        const answered = deferred()
        const switches = serveAudioTrackSwitch({
          answered: answered.promise,
          answer: refusedSwitch,
        })
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        const video = await directPlayAt(42)
        vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout'] })
        stallAt(video, 42)
        await act(async () => vi.advanceTimersByTimeAsync(STALL_LIMIT_MS - 10_000))
        await chooseAudioTrack(user, { from: 'English', to: 'French' })
        await vi.waitFor(() => expect(switches).toHaveLength(1))
        await act(async () => vi.advanceTimersByTimeAsync(10_000))
        // The waiting element asked for a real end; the second read is the stall's own.
        await vi.waitFor(() => expect(statusReads).toBe(2))
        await act(async () => vi.advanceTimersByTimeAsync(100))
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
        vi.useRealTimers()

        answered.resolve()

        expect(await screen.findByRole('alert')).toHaveTextContent("Playback couldn't start.")
        expect(video).not.toHaveAttribute('src')
      })

      it('shouldReportTheDirectPlayFailureWhenTheSwitchGetsNoAnswerWithinItsDeadline', async () => {
        const reports = serveDirectPlay({ audioTracks: TWO_TRACKS })
        const switches = serveAudioTrackSwitch({
          answered: new Promise<void>(() => undefined),
          answer: () => ({ playbackSession: directPlayStill(), userErrors: [] }),
        })
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        const video = await directPlayAt(42)
        vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout'] })
        await chooseAudioTrack(user, { from: 'English', to: 'French' })
        await vi.waitFor(() => expect(switches).toHaveLength(1))

        failTheSourceFile(video, 3)
        await act(async () => vi.advanceTimersByTimeAsync(PLAYBACK_START_TIMEOUT_MS - 1_000))
        expect(reports).toEqual([])
        await act(async () => vi.advanceTimersByTimeAsync(1_000))
        vi.useRealTimers()

        await waitFor(() =>
          expect(reports).toEqual([
            {
              playbackSessionId: 'playback-1',
              streamSessionId: SOURCE_FILE.id,
              reason: 'DECODE_ERROR',
            },
          ]),
        )
      })

      it('shouldNameTheAudioTrackSwitchWhenTheSwitchPlaysAnEncodeInAuto', async () => {
        serveDirectPlay({ audioTracks: TWO_TRACKS })
        serveAudioTrackSwitch({
          answer: () => ({
            playbackSession: readyPlaybackSession({
              id: 'playback-1',
              streamSession: { ...replacementStream(1), transcodeMode: 'AUDIO_TRANSCODE' },
              requestedChoice: 'ORIGINAL',
              playbackChoice: 'AUTO',
              formatChange: 'AUDIO_TRACK_SWITCHED',
            }),
            userErrors: [],
          }),
        })
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        const video = await directPlayAt(42)
        await chooseAudioTrack(user, { from: 'English', to: 'French' })
        await attachedVideo(replacementStream(1).streamUrl)

        loadFirstFrame(video)

        expectCaution(
          screen.getByRole('button', { name: 'Quality: Auto' }),
          AUDIO_TRACK_SWITCHED_EXPLANATION,
        )
        expectNoCaution(audioChip())
      })
    })

    it('shouldSwitchTheElementsAudioTrackWithoutAskingTheServerWhenThePlayerSelectsTracksInTheFile', async () => {
      serveDirectPlay({ audioTracks: [] })
      const switches: unknown[] = []
      server.use(
        graphql.mutation('SwitchPlaybackAudioTrack', ({ variables }) => {
          switches.push(variables)
          return HttpResponse.json({ data: { switchPlaybackAudioTrack: null } })
        }),
      )
      const { user } = renderWithProviders(
        <Player playbackPlatform={selectingAudioTracks} mediaFileId="abcd" />,
      )
      const { audioTracks } = giveElementTracks(renderedVideo(), {})
      const video = await nativeVideo(SOURCE_FILE.streamUrl)
      const audio: FakeAudioTrack[] = [
        { label: '', language: 'en', enabled: true },
        { label: '', language: 'fr', enabled: false },
      ]
      act(() => listTracks(audioTracks, audio))
      loadFirstFrame(video)

      await user.click(screen.getByRole('button', { name: 'Audio: English' }))
      await user.click(screen.getByRole('menuitemradio', { name: 'French' }))

      expect(audio.map((track) => track.enabled)).toEqual([false, true])
      expect(screen.getByRole('button', { name: 'Audio: French' })).toBeInTheDocument()
      expect(video).toHaveAttribute('src', SOURCE_FILE.streamUrl)
      expect(switches).toEqual([])
    })

    it.each([
      { code: 3, reason: 'DECODE_ERROR' },
      { code: 4, reason: 'UNSUPPORTED_FORMAT' },
    ])(
      'shouldReportTheFormatFailureAndResumeTheHlsFallbackWhereTheSourceFileStoppedWhenTheBrowserCannotPlayIt($reason)',
      async ({ code, reason }) => {
        const reports = serveDirectPlay()
        nameTheSourceFile()
        renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
        const video = await nativeVideo(SOURCE_FILE.streamUrl)
        loadMetadata(video)
        loadFirstFrame(video)
        playheadAt(video, 61.5)
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

        await failEachLoadFor(video, code, 2_000)
        vi.useRealTimers()

        await attachedVideo(replacementStream(1).streamUrl)
        expect(reports).toEqual([
          { playbackSessionId: 'playback-1', streamSessionId: SOURCE_FILE.id, reason },
        ])
        expect(video).not.toHaveAttribute('src')
        loadMetadata(video)
        expect(video.currentTime).toBe(61.5)
        expect(video.paused).toBe(false)
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      },
    )

    it('shouldShowThePlaybackFailureWithoutReportingAFormatWhenTheBrowserAbortsTheSourceFile', async () => {
      const reports = serveDirectPlay()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await nativeVideo(SOURCE_FILE.streamUrl)
      loadMetadata(video)

      failTheSourceFile(video, 1)

      expect(await screen.findByRole('alert')).toHaveTextContent("Playback couldn't start.")
      expect(reports).toEqual([])
      expect(video).not.toHaveAttribute('src')
    })

    it.each([403, 500])(
      'shouldShowThePlaybackFailureWithoutReportingAFormatWhenTheSourceFileAnswers%sAfterTheBrowserFailsIt',
      async (sourceStatus) => {
        const reports = serveDirectPlay({ sourceStatus })
        renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
        const video = await nativeVideo(SOURCE_FILE.streamUrl)

        failTheSourceFile(video, 4)

        expect(await screen.findByRole('alert')).toHaveTextContent("Playback couldn't start.")
        expect(reports).toEqual([])
        expect(hls.loadSource).not.toHaveBeenCalled()
      },
    )

    it('shouldShowThePlaybackFailureWithoutReportingAFormatWhenAGatewayAnswersTheSourceFileWithA200SignInPage', async () => {
      const reports = serveDirectPlay()
      server.use(
        http.get(
          '/api/stream/abcd/source.mp4',
          () =>
            new HttpResponse('<!doctype html><title>Sign in</title>', {
              status: 200,
              headers: { 'Content-Type': 'text/html; charset=utf-8' },
            }),
        ),
      )
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await nativeVideo(SOURCE_FILE.streamUrl)

      failTheSourceFile(video, 4)

      expect(await screen.findByRole('alert')).toHaveTextContent("Playback couldn't start.")
      expect(reports).toEqual([])
      expect(hls.loadSource).not.toHaveBeenCalled()
    })

    it('shouldShowThePlaybackFailureWithoutReportingAFormatWhenTheSourceFileAnswers206ButItsBodyIsEmpty', async () => {
      const reports = serveDirectPlay()
      server.use(
        http.get(
          '/api/stream/abcd/source.mp4',
          () => new HttpResponse(null, { status: 206, headers: { 'Content-Type': 'video/mp4' } }),
        ),
      )
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await nativeVideo(SOURCE_FILE.streamUrl)

      failTheSourceFile(video, 4)

      expect(await screen.findByRole('alert')).toHaveTextContent("Playback couldn't start.")
      expect(reports).toEqual([])
    })

    it('shouldShowThePlaybackFailureWithoutReportingAFormatWhenTheSourceFileBodyStallsBeforeItsFirstByteForTenSeconds', async () => {
      const reports = serveDirectPlay()
      const answered = deferred()
      server.use(
        http.get('/api/stream/abcd/source.mp4', () => {
          answered.resolve()
          return new HttpResponse(new ReadableStream<Uint8Array>(), {
            status: 206,
            headers: { 'Content-Type': 'video/mp4' },
          })
        }),
      )
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await nativeVideo(SOURCE_FILE.streamUrl)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      failTheSourceFile(video, 4)
      await answered.promise
      await act(async () => vi.advanceTimersByTimeAsync(9_999))
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      await act(async () => vi.advanceTimersByTimeAsync(1))
      vi.useRealTimers()

      expect(await screen.findByRole('alert')).toHaveTextContent("Playback couldn't start.")
      expect(reports).toEqual([])
    })

    it('shouldKeepTheStartupDeadlineEndedWhenTheSourceFileLoadedItsMetadataButTheBrowserRefusedToStart', async () => {
      serveDirectPlay()
      vi.useFakeTimers({ shouldAdvanceTime: true })
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await nativeVideo(SOURCE_FILE.streamUrl)
      refuseToStartPlayback(video)

      loadMetadata(video)
      await act(() => vi.advanceTimersByTimeAsync(PLAYBACK_START_TIMEOUT_MS + 1))

      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(video).toHaveAttribute('src', SOURCE_FILE.streamUrl)
    })

    describe('when the server restarts', () => {
      const unavailable = () => new HttpResponse(null, { status: 503 })
      const unanswered = () => HttpResponse.error()
      const neverAnswered = () => new Promise<never>(() => undefined)
      const brokenOff = () =>
        new HttpResponse(
          new ReadableStream<Uint8Array>({
            start: (controller) => controller.error(new Error('connection reset')),
          }),
          { status: 206, headers: { 'Content-Type': 'video/mp4' } },
        )
      const delivered = () =>
        new HttpResponse(new Uint8Array([0]), {
          status: 206,
          headers: { 'Content-Type': 'video/mp4', 'Content-Range': 'bytes 0-0/1' },
        })

      function answerTheSourceFileWith(answer: () => Response | Promise<Response>) {
        server.use(http.get('/api/stream/abcd/source.mp4', answer))
      }

      function findNoPlaybackSession() {
        server.use(
          graphql.query('PlaybackSession', () =>
            HttpResponse.json({ data: { playbackSession: null } }),
          ),
        )
      }

      async function directPlayingAt(seconds: number, created: CreatePlaybackSessionInput[]) {
        serveDirectPlay({ created })
        renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
        const video = await nativeVideo(SOURCE_FILE.streamUrl)
        loadMetadata(video)
        loadFirstFrame(video)
        playheadAt(video, seconds)
        return video
      }

      it.each([
        { failure: 'an empty HTTP 503', code: 4, answer: unavailable },
        { failure: 'no answer', code: 4, answer: unanswered },
        { failure: 'no answer within ten seconds', code: 4, answer: neverAnswered },
        { failure: 'a file that breaks off', code: 4, answer: brokenOff },
        { failure: 'a network error', code: 2, answer: unanswered },
        { failure: 'a network error while the file arrives', code: 2, answer: delivered },
      ])(
        'shouldPlayOnWhereTheViewerWasWhenTheSourceFileLoadsAgainAfter($failure)',
        async ({ code, answer }) => {
          const created: CreatePlaybackSessionInput[] = []
          const video = await directPlayingAt(61.5, created)
          answerTheSourceFileWith(answer)
          vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

          await failEachLoadFor(video, code, 45_000)
          answerTheSourceFileWith(delivered)
          await deliverTheNextLoad(video)
          await act(async () => vi.advanceTimersByTimeAsync(RETRY_PERIOD_MS))

          expect(video.currentTime).toBe(61.5)
          expect(video.paused).toBe(false)
          expect(video).toHaveAttribute('src', SOURCE_FILE.streamUrl)
          expect(created).toHaveLength(1)
          expect(screen.queryByRole('alert')).not.toBeInTheDocument()
        },
      )

      it.each([
        { playing: 'the track the stream decision names', audioTrackPosition: 1, picked: null },
        { playing: 'the track the viewer picked', audioTrackPosition: 0, picked: 'French' },
      ])(
        'shouldPlayTheAudioTrackItPlayedWhenTheSourceFileLoadsAgain($playing)',
        async ({ audioTrackPosition, picked }) => {
          serveDirectPlay({ audioTrackPosition })
          const { user } = renderWithProviders(
            <Player playbackPlatform={selectingAudioTracks} mediaFileId="abcd" />,
          )
          const { audioTracks } = giveElementTracks(renderedVideo(), {})
          const video = await nativeVideo(SOURCE_FILE.streamUrl)
          const fileTracks = (): FakeAudioTrack[] => [
            { label: '', language: 'en', enabled: true },
            { label: '', language: 'fr', enabled: false },
          ]
          loadMetadata(video)
          act(() => listTracks(audioTracks, fileTracks()))
          loadFirstFrame(video)
          if (picked) {
            await user.click(screen.getByRole('button', { name: 'Audio: English' }))
            await user.click(screen.getByRole('menuitemradio', { name: picked }))
          }
          answerTheSourceFileWith(unavailable)
          vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
          await failEachLoadFor(video, 2, 10_000)
          const reloaded = fileTracks()
          const listAgain = () => {
            forgetTracks(audioTracks)
            listTracks(audioTracks, reloaded)
          }
          video.addEventListener('emptied', listAgain, { once: true })

          answerTheSourceFileWith(delivered)
          await deliverTheNextLoad(video)

          expect(reloaded.map((track) => track.enabled)).toEqual([false, true])
          expect(screen.getByRole('button', { name: 'Audio: French' })).toBeInTheDocument()
        },
      )

      it.each([
        { case: 'the browser pauses it after the failure', viewer: () => undefined, paused: false },
        { case: 'the viewer paused before the failure', viewer: pressPause, paused: true },
        {
          case: 'the viewer presses Play, then Pause, during recovery',
          viewer: (video: HTMLVideoElement) => {
            pressPlay(video)
            pressPause(video)
          },
          paused: true,
        },
      ])(
        'shouldKeepThePlayOrPauseOfTheViewerWhenTheSourceFileLoadsAgainAfter($case)',
        async ({ case: when, viewer, paused }) => {
          const video = await directPlayingAt(61.5, [])
          const reports = recordTimelineReports()
          answerTheSourceFileWith(unavailable)
          vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
          const before = when.includes('before')
          if (before) viewer(video)
          failAsChromiumDoes(video, 2)
          await act(async () => vi.advanceTimersByTimeAsync(1_000))
          if (!before) viewer(video)

          answerTheSourceFileWith(delivered)
          await deliverTheNextLoad(video)

          expect(video.currentTime).toBe(61.5)
          expect(video.paused).toBe(paused)
          const pauses = reports.filter((report) => report.state === 'PAUSED')
          expect(pauses.length > 0).toBe(paused)
        },
      )

      it.each([
        { failures: 'one failure', times: 1 },
        { failures: 'a failure after media arrived again', times: 2 },
      ])(
        'shouldPlayOnWhereTheViewerWasWhenTheSourceFileAnswersAgainBeforeThePlayerAsksWhyItFailed($failures)',
        async ({ times }) => {
          const created: CreatePlaybackSessionInput[] = []
          const video = await directPlayingAt(61.5, created)
          answerTheSourceFileWith(delivered)
          nameTheSourceFile()
          vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

          for (let failure = 0; failure < times; failure++) {
            failTheSourceFile(video, 4)
            await deliverTheNextLoad(video)
          }
          await act(async () => vi.advanceTimersByTimeAsync(RETRY_PERIOD_MS))

          expect(video.currentTime).toBe(61.5)
          expect(video.paused).toBe(false)
          expect(video).toHaveAttribute('src', SOURCE_FILE.streamUrl)
          expect(created).toHaveLength(1)
          expect(screen.queryByRole('alert')).not.toBeInTheDocument()
        },
      )

      it('shouldKeepAPlayPressedBeforeTheMetadataWhenChromiumPausesTheSourceFileAsItFails', async () => {
        serveDirectPlay()
        renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
        const video = await nativeVideo(SOURCE_FILE.streamUrl)
        pressPlay(video)
        answerTheSourceFileWith(unavailable)
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

        failAsChromiumDoes(video, 4)
        await act(async () => vi.advanceTimersByTimeAsync(1_000))
        answerTheSourceFileWith(delivered)
        await deliverTheNextLoad(video)

        expect(video.paused).toBe(false)
      })

      it('shouldLoadTheSourceFileAgainWhereTheViewerSeeksWhileThePlayerAsksWhyItFailed', async () => {
        serveDirectPlay()
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        const video = await nativeVideo(SOURCE_FILE.streamUrl)
        loadDuration(video, 600)
        loadMetadata(video)
        loadFirstFrame(video)
        playheadAt(video, 61)
        const sought = deferred()
        answerTheSourceFileWith(async () => {
          await sought.promise
          return unavailable()
        })
        failTheSourceFile(video, 2)

        act(() => screen.getByRole('slider', { name: 'Seek' }).focus())
        await user.keyboard('{ArrowRight}')
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        sought.resolve()
        await deliverTheNextLoad(video)

        expect(video.currentTime).toBe(62)
      })

      it('shouldReportAndLoadTheSourceFileAgainWhereTheViewerPausesWhenTheElementPlaysOnWhileThePlayerAsksWhyItFailed', async () => {
        const video = await directPlayingAt(61, [])
        const reports = recordTimelineReports()
        const paused = deferred()
        answerTheSourceFileWith(async () => {
          await paused.promise
          return unavailable()
        })
        failTheSourceFile(video, 2)

        playheadAt(video, 63)
        pressPause(video)
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        paused.resolve()
        await deliverTheNextLoad(video)

        const pauses = reports.filter((report) => report.state === 'PAUSED')
        expect(pauses.map((report) => report.positionSeconds)).toEqual([63])
        expect(video.currentTime).toBe(63)
        expect(video.paused).toBe(true)
      })

      it('shouldNotReportTheRewindWhenTheSourceFileLoadsAgain', async () => {
        const video = await directPlayingAt(61.5, [])
        const reports = recordTimelineReports()
        answerTheSourceFileWith(unavailable)
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        await failEachLoadFor(video, 2, 10_000)
        // A browser reports the rewind of a load in a later task.
        const reportRewind = () => setTimeout(() => fireEvent(video, new Event('timeupdate')))
        video.addEventListener('emptied', reportRewind, { once: true })

        answerTheSourceFileWith(delivered)
        await deliverTheNextLoad(video)
        await act(async () => vi.advanceTimersByTimeAsync(1_000))

        expect(reports.map((report) => report.positionSeconds)).not.toContain(0)
        expect(video.currentTime).toBe(61.5)
      })

      it('shouldReportWhereTheViewerWasWhenTheViewerPausesBeforeTheReloadedMetadata', async () => {
        const video = await directPlayingAt(61.5, [])
        const reports = recordTimelineReports()
        answerTheSourceFileWith(unavailable)
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        await failEachLoadFor(video, 2, 10_000)
        const playThenPause = () => {
          pressPlay(video)
          pressPause(video)
        }
        video.addEventListener('emptied', () => setTimeout(playThenPause), { once: true })

        answerTheSourceFileWith(delivered)
        await deliverTheNextLoad(video)
        await act(async () => vi.advanceTimersByTimeAsync(1_000))

        expect(reports).toContainEqual(expect.objectContaining({ state: 'PAUSED' }))
        expect(reports.map((report) => report.positionSeconds)).not.toContain(0)
        expect(video.currentTime).toBe(61.5)
        expect(video.paused).toBe(true)
      })

      it('shouldReportTheStartPositionWhenTheViewerPausesBeforeTheMetadataOfTheSourceFileLoadedAgain', async () => {
        serveDirectPlay({ startPositionSeconds: 61 })
        const reports = recordTimelineReports()
        renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
        const video = await nativeVideo(SOURCE_FILE.streamUrl)
        answerTheSourceFileWith(unavailable)
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        await failEachLoadFor(video, 4, 10_000)
        const playThenPause = () => {
          pressPlay(video)
          pressPause(video)
        }
        video.addEventListener('emptied', () => setTimeout(playThenPause), { once: true })

        answerTheSourceFileWith(delivered)
        await deliverTheNextLoad(video)
        await act(async () => vi.advanceTimersByTimeAsync(1_000))

        expect(reports).toContainEqual(
          expect.objectContaining({ state: 'PAUSED', positionSeconds: 61 }),
        )
        expect(reports.map((report) => report.positionSeconds)).not.toContain(0)
      })

      it.each([
        { pressed: 'Play', press: pressPlay, paused: false },
        {
          pressed: 'Play, then Pause',
          press: (video: HTMLVideoElement) => {
            pressPlay(video)
            pressPause(video)
          },
          paused: true,
        },
      ])(
        'shouldKeepWhatTheViewerPressedBeforeTheMetadataWhenTheSourceFileLoadsAgain($pressed)',
        async ({ press, paused }) => {
          serveDirectPlay()
          renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
          const video = await nativeVideo(SOURCE_FILE.streamUrl)
          press(video)
          answerTheSourceFileWith(unavailable)
          vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

          await failEachLoadFor(video, 4, 10_000)
          answerTheSourceFileWith(delivered)
          await deliverTheNextLoad(video)

          expect(video.paused).toBe(paused)
        },
      )

      it('shouldStartANewPlaybackSessionWhereTheViewerWasWhenTheSourceFileAnswersHttp404', async () => {
        const created: CreatePlaybackSessionInput[] = []
        const video = await directPlayingAt(61.5, created)
        findNoPlaybackSession()
        answerTheSourceFileWith(() => new HttpResponse(null, { status: 404 }))

        failTheSourceFile(video, 4)

        await waitFor(() => expect(created).toHaveLength(2))
        expect(created[1]?.startPositionSeconds).toBe(61.5)
      })

      it('shouldPlayTheNewPlaybackSessionWhenChromiumPausesTheSourceFileAsItAnswersHttp404AfterAPlayPressedBeforeTheMetadata', async () => {
        const created: CreatePlaybackSessionInput[] = []
        serveDirectPlay({ created })
        renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
        const video = await nativeVideo(SOURCE_FILE.streamUrl)
        pressPlay(video)
        findNoPlaybackSession()
        answerTheSourceFileWith(() => new HttpResponse(null, { status: 404 }))

        failAsChromiumDoes(video, 4)
        await waitFor(() => expect(created).toHaveLength(2))
        answerTheSourceFileWith(delivered)
        const replayed = await nativeVideo(SOURCE_FILE.streamUrl)
        loadMetadata(replayed)

        expect(replayed.paused).toBe(false)
      })

      it('shouldStartANewPlaybackSessionWhereTheViewerWasWhenTheSourceFileFailsThroughoutTheRetryPeriod', async () => {
        const created: CreatePlaybackSessionInput[] = []
        const video = await directPlayingAt(61.5, created)
        findNoPlaybackSession()
        answerTheSourceFileWith(unavailable)
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

        await failEachLoadFor(video, 4, RETRY_PERIOD_MS - 5_000)
        expect(created).toHaveLength(1)
        await failEachLoadFor(video, 4, 10_000)
        vi.useRealTimers()

        await waitFor(() => expect(created).toHaveLength(2))
        expect(created[1]?.startPositionSeconds).toBe(61.5)
      })

      // Each load delivers the file's opening bytes, whose data the element reports while it seeks
      // where the viewer was, but the range there fails with a network error.
      async function failEachLoadWhereTheViewerWasFor(video: HTMLVideoElement, ms: number) {
        const failWhereTheViewerWas = () =>
          queueMicrotask(() => {
            loadMetadata(video)
            seekUnderway(video)
            fireEvent(video, new Event('loadeddata'))
            failTheSourceFile(video, 2)
          })
        video.addEventListener('emptied', failWhereTheViewerWas)
        failTheSourceFile(video, 2)
        await act(async () => vi.advanceTimersByTimeAsync(ms))
        video.removeEventListener('emptied', failWhereTheViewerWas)
      }

      function seekUnderway(video: HTMLVideoElement) {
        Object.defineProperty(video, 'seeking', { value: true, configurable: true })
        fireEvent(video, new Event('seeking'))
      }

      function landTheSeek(video: HTMLVideoElement) {
        Object.defineProperty(video, 'seeking', { value: false, configurable: true })
        setReadyState(video, HTMLMediaElement.HAVE_FUTURE_DATA)
        fireEvent(video, new Event('seeked'))
      }

      it('shouldStartANewPlaybackSessionWhereTheViewerWasWhenTheSourceFileFailsWhereTheViewerWasThroughoutTheRetryPeriod', async () => {
        const created: CreatePlaybackSessionInput[] = []
        const video = await directPlayingAt(61.5, created)
        findNoPlaybackSession()
        answerTheSourceFileWith(delivered)
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

        await failEachLoadWhereTheViewerWasFor(video, RETRY_PERIOD_MS + 5_000)
        vi.useRealTimers()

        await waitFor(() => expect(created).toHaveLength(2))
        expect(created[1]?.startPositionSeconds).toBe(61.5)
      })

      it.each([
        { viewer: 'playing', paused: false },
        { viewer: 'paused', paused: true },
      ])(
        'shouldEndTheRetryPeriodWhenTheSeekWhereTheViewerWasLandsBeforeItEnds($viewer)',
        async ({ paused }) => {
          const created: CreatePlaybackSessionInput[] = []
          const video = await directPlayingAt(61.5, created)
          if (paused) pressPause(video)
          findNoPlaybackSession()
          answerTheSourceFileWith(delivered)
          vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
          await failEachLoadWhereTheViewerWasFor(video, 45_000)
          let loaded = false
          video.addEventListener('emptied', () => (loaded = true), { once: true })
          await act(async () => vi.advanceTimersByTimeAsync(2_000))
          expect(loaded).toBe(true)

          loadMetadata(video)
          seekUnderway(video)
          fireEvent(video, new Event('loadeddata'))
          landTheSeek(video)
          await act(async () => vi.advanceTimersByTimeAsync(RETRY_PERIOD_MS))

          expect(video.currentTime).toBe(61.5)
          expect(video.paused).toBe(paused)
          expect(created).toHaveLength(1)
          expect(screen.queryByRole('alert')).not.toBeInTheDocument()
        },
      )

      it('shouldStopLoadingTheSourceFileAgainOnceTheRetryPeriodEnds', async () => {
        const created: CreatePlaybackSessionInput[] = []
        const video = await directPlayingAt(61.5, created)
        answerTheSourceFileWith(unavailable)
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        await failEachLoadFor(video, 4, RETRY_PERIOD_MS - 5_000)
        const statusAsked = deferred()
        const statusAnswered = deferred()
        server.use(
          graphql.query('PlaybackSession', async () => {
            statusAsked.resolve()
            await statusAnswered.promise
            return HttpResponse.json({ data: { playbackSession: null } })
          }),
        )
        await failEachLoadFor(video, 4, 7_000)
        await statusAsked.promise
        let reloads = 0
        video.addEventListener('emptied', () => (reloads += 1))

        await failEachLoadFor(video, 4, 10_000)
        expect(reloads).toBe(0)
        statusAnswered.resolve()
        vi.useRealTimers()

        await waitFor(() => expect(created).toHaveLength(2))
      })

      it('shouldNotLoadTheSourceFileAgainWhenTheRetryPeriodEndsBeforeTheNextLoad', async () => {
        const created: CreatePlaybackSessionInput[] = []
        const video = await directPlayingAt(61.5, created)
        answerTheSourceFileWith(unavailable)
        const statusAnswered = deferred()
        server.use(
          graphql.query('PlaybackSession', async () => {
            await statusAnswered.promise
            return HttpResponse.json({ data: { playbackSession: null } })
          }),
        )
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        await failEachLoadFor(video, 4, RETRY_PERIOD_MS - 10_000)
        await act(async () => vi.advanceTimersByTimeAsync(9_000))
        failTheSourceFile(video, 4)
        let reloads = 0
        video.addEventListener('emptied', () => (reloads += 1))

        await act(async () => vi.advanceTimersByTimeAsync(3_000))

        expect(reloads).toBe(0)
        statusAnswered.resolve()
        vi.useRealTimers()
        await waitFor(() => expect(created).toHaveLength(2))
      })

      it('shouldShowTheFirstFrameWhenTheSourceFileFailsJustBeforeTheStartupDeadlineAndAnswersAgainWithinTheMinute', async () => {
        const created: CreatePlaybackSessionInput[] = []
        serveDirectPlay({ created })
        answerTheSourceFileWith(neverAnswered)
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
        const video = await nativeVideo(SOURCE_FILE.streamUrl)
        await act(async () => vi.advanceTimersByTimeAsync(PLAYBACK_START_TIMEOUT_MS - 7_000))

        await failEachLoadFor(video, 4, 20_000)
        answerTheSourceFileWith(delivered)
        await deliverTheNextLoad(video)
        await act(async () => vi.advanceTimersByTimeAsync(PLAYBACK_START_TIMEOUT_MS))

        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
        expect(video).toHaveAttribute('src', SOURCE_FILE.streamUrl)
        expect(created).toHaveLength(1)
      })

      it('shouldShowTheFirstFrameWhenTheSourceFileAnswersAgainAfterTheStartupDeadline', async () => {
        const created: CreatePlaybackSessionInput[] = []
        serveDirectPlay({ sourceStatus: 503, created })
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
        const video = await nativeVideo(SOURCE_FILE.streamUrl)

        await failEachLoadFor(video, 4, PLAYBACK_START_TIMEOUT_MS + 15_000)
        answerTheSourceFileWith(delivered)
        await deliverTheNextLoad(video)
        await act(async () => vi.advanceTimersByTimeAsync(PLAYBACK_START_TIMEOUT_MS))

        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
        expect(video).toHaveAttribute('src', SOURCE_FILE.streamUrl)
        expect(created).toHaveLength(1)
      })
    })
  })

  describe('native HLS when the server restarts', () => {
    const unavailable = () => new HttpResponse(null, { status: 503 })

    function answerTheStreamWith(answer: () => Response) {
      server.use(http.get('/api/stream/abcd/multivariant.m3u8', answer))
    }

    async function nativePlaying() {
      hls.supported = false
      recordCreatedSessions()
      const reads = vi.fn((): Response =>
        HttpResponse.json({
          data: { playbackSession: readyPlaybackSession({ streamSession: SESSION }) },
        }),
      )
      server.use(graphql.query('PlaybackSession', reads))
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await nativeVideo()
      loadMetadata(video)
      loadFirstFrame(video)
      return { video, reads }
    }

    it('shouldShowThePlaybackFailureWithoutReadingTheStatusWhenTheServerRefusesTheNativeStreamAfterANetworkError', async () => {
      const { video, reads } = await nativePlaying()
      answerTheStreamWith(() => new HttpResponse(null, { status: 403 }))

      Object.defineProperty(video, 'error', { configurable: true, value: { code: 2 } })
      fireEvent(video, new Event('error'))

      expect(await screen.findByRole('alert')).toHaveTextContent("Playback couldn't start.")
      expect(reads).not.toHaveBeenCalled()
    })

    it('shouldReadTheStatusWhenTheServerRefusesTheNativeStreamThatTheElementCannotOpen', async () => {
      const { video, reads } = await nativePlaying()
      answerTheStreamWith(() => new HttpResponse(null, { status: 403 }))

      Object.defineProperty(video, 'error', { configurable: true, value: { code: 4 } })
      fireEvent(video, new Event('error'))

      await waitFor(() => expect(reads).toHaveBeenCalledOnce())
    })

    it('shouldPlayOnWhereTheViewerWasWhenTheNativeStreamAnswersAgainBeforeThePlayerAsksWhyItFailed', async () => {
      const { video, reads } = await nativePlaying()
      playheadAt(video, 1234)
      deliverTheNativeStream()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      Object.defineProperty(video, 'error', { configurable: true, value: { code: 4 } })
      fireEvent(video, new Event('error'))
      await deliverTheNextLoad(video)
      await act(async () => vi.advanceTimersByTimeAsync(RETRY_PERIOD_MS))

      expect(video.currentTime).toBe(1234)
      expect(video.paused).toBe(false)
      expect(reads).toHaveBeenCalledOnce()
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    it.each([2, 4])(
      'shouldPlayOnWhereTheViewerWasWhenTheNativeStreamLoadsAgainAfterMediaErrorCode%s',
      async (code) => {
        hls.supported = false
        const created = recordCreatedSessions()
        renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
        const video = await nativeVideo()
        loadMetadata(video)
        loadFirstFrame(video)
        playheadAt(video, 1234)
        answerTheStreamWith(unavailable)
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

        await failEachLoadFor(video, code, 45_000)
        deliverTheNativeStream()
        await deliverTheNextLoad(video)
        await act(async () => vi.advanceTimersByTimeAsync(RETRY_PERIOD_MS))

        expect(video.currentTime).toBe(1234)
        expect(video.paused).toBe(false)
        expect(created).toHaveLength(1)
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      },
    )

    it('shouldPlayTheAudioTrackTheViewerPickedWhenTheNativeStreamLoadsAgain', async () => {
      hls.supported = false
      recordCreatedSessions()
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      const { audioTracks } = giveElementTracks(renderedVideo(), {})
      const video = await nativeVideo()
      const renditions = (): FakeAudioTrack[] => [
        { label: '', language: 'en', enabled: true },
        { label: '', language: 'fr', enabled: false },
      ]
      loadMetadata(video)
      act(() => listTracks(audioTracks, renditions()))
      loadFirstFrame(video)
      await user.click(screen.getByRole('button', { name: 'Audio: English' }))
      await user.click(screen.getByRole('menuitemradio', { name: 'French' }))
      answerTheStreamWith(unavailable)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      await failEachLoadFor(video, 2, 10_000)
      const reloaded = renditions()
      const listAgain = () => {
        forgetTracks(audioTracks)
        listTracks(audioTracks, reloaded)
      }
      video.addEventListener('emptied', listAgain, { once: true })

      deliverTheNativeStream()
      await deliverTheNextLoad(video)

      expect(reloaded.map((track) => track.enabled)).toEqual([false, true])
    })

    it.each([45_000, 49_000])(
      'shouldShowTheFirstFrameWhenTheNativeStreamAnswersAgain%sMsAfterTheViewerPressedPlay',
      async (outage) => {
        hls.supported = false
        const created = recordCreatedSessions()
        answerTheStreamWith(unavailable)
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
        const video = await nativeVideo()
        pressPlay(video)

        await failEachLoadFor(video, 4, outage - 2_000)
        deliverTheNativeStream()
        await deliverTheNextLoad(video)
        await act(async () => vi.advanceTimersByTimeAsync(PLAYBACK_START_TIMEOUT_MS))

        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
        expect(video.paused).toBe(false)
        expect(created).toHaveLength(1)
      },
    )

    it('shouldShowTheFirstFrameWhenTheNativeStreamAnswersAgainAfterTheStartupDeadline', async () => {
      hls.supported = false
      const created = recordCreatedSessions()
      answerTheStreamWith(unavailable)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      const video = await nativeVideo()

      await failEachLoadFor(video, 4, PLAYBACK_START_TIMEOUT_MS + 15_000)
      deliverTheNativeStream()
      await deliverTheNextLoad(video)
      await act(async () => vi.advanceTimersByTimeAsync(PLAYBACK_START_TIMEOUT_MS))

      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(created).toHaveLength(1)
    })
  })

  describe('subtitle tracks that only a new stream session plays', () => {
    const PLAYBACK_ID = `playback-${SESSION.id}`
    const EPISODE = { kind: 'episode', id: 'e1' } as const
    const EXTRACTED = [
      { position: 2, name: 'English', language: 'en', forced: false, preferred: false },
      { position: 3, name: 'Français', language: 'fr', forced: false, preferred: false },
    ]
    // The tracks with the one the Profile's preferences start on marked, as the server marks it.
    const preferring = (name: string) =>
      EXTRACTED.map((track) => ({ ...track, preferred: track.name === name }))
    const RENDITIONS: FakeHlsTrack[] = [
      { name: 'English', lang: 'en' },
      { name: 'Français', lang: 'fr' },
    ]
    const DELIVERY_FAILURE = 'The playback session could not be read.'
    const SWITCH_FAILURE = 'The subtitle track could not be switched right now.'
    const SUBTITLE_SWITCH_LOST = "The server didn't answer, so the subtitles didn't change."
    const FRENCH_FAILED = "Français couldn't start. Choose the subtitle track again."
    const ANNOUNCEMENT_FAILED =
      "The list of subtitle tracks couldn't update, so some may be missing."
    const FRENCH_OVERRIDE = { itemId: 'e1', subtitleLanguage: 'FR', subtitleMode: 'ALWAYS' }
    // A coded error carries a sentence for people, unlike an INTERNAL one (ADR 0026).
    const UNAVAILABLE = { code: 'UNAVAILABLE' }
    const INTERNAL = { code: 'INTERNAL' }
    const SUBTITLE_TRACK_SWITCHED_EXPLANATION = 'To show subtitles, Quality changed to Auto.'
    const CAPACITY_REFUSAL_ERROR = {
      __typename: 'TranscodeCapacityUnavailableError',
      message: CAPACITY_REFUSAL,
    } as const

    // The playback session as the server reads it after the extraction finished: its stream session
    // lists `tracks` for a stream session that replaces it, and serves the tracks numbered `served`.
    function extractionOn(
      streamSessionId: string,
      {
        kind = 'HlsStreamSession',
        tracks = EXTRACTED,
        served = [],
      }: {
        kind?: 'HlsStreamSession' | 'DirectPlayStreamSession'
        tracks?: typeof EXTRACTED
        served?: number[]
      } = {},
    ): SubtitleExtractionFieldsFragment {
      return {
        id: PLAYBACK_ID,
        currentFormatAttempt: {
          __typename: 'ReadyPlaybackFormatAttempt',
          streamSession: {
            __typename: kind,
            id: streamSessionId,
            subtitleTracks: served.map((number) => ({ number })),
            replacementSubtitleTracks: tracks,
          },
        },
      }
    }

    async function announce(payload: Parameters<typeof graphqlSocket.publish>[1]) {
      await vi.waitFor(() =>
        expect(graphqlSocket.isLive('PlaybackSubtitleExtractionFinished')).toBe(true),
      )
      graphqlSocket.publish('PlaybackSubtitleExtractionFinished', payload)
    }

    function announceTheExtraction(playbackSession = extractionOn(SESSION.id)) {
      return announce({ data: { playbackSubtitleExtractionFinished: playbackSession } })
    }

    // Holds each read of the playback session, which then finds the extraction, until the test
    // answers it. The socket reads in place of an announcement that fails.
    function holdTheReads(): ReturnType<typeof deferred>[] {
      const reads: ReturnType<typeof deferred>[] = []
      server.use(
        graphql.query('PlaybackSubtitleExtraction', async () => {
          const read = deferred()
          reads.push(read)
          await read.promise
          return HttpResponse.json({ data: { playbackSession: extractionOn(SESSION.id) } })
        }),
      )
      return reads
    }

    // An announcement that failed with a request error of the server's.
    function failedAnnouncement(extensions: { code: string }) {
      return {
        data: { playbackSubtitleExtractionFinished: null },
        errors: [
          { message: DELIVERY_FAILURE, path: ['playbackSubtitleExtractionFinished'], extensions },
        ],
      }
    }

    function serveSubtitleMode(titleMode: SubtitleMode) {
      server.use(
        graphql.query<PlayerSubtitleModesQuery, PlayerSubtitleModesQueryVariables>(
          'PlayerSubtitleModes',
          ({ variables: { movie } }) =>
            HttpResponse.json({ data: subtitleModesAnswer(movie, { titleMode }) }),
        ),
      )
    }

    // The server answers each switch with the next of `answers`, once `answered` lets it.
    function serveSubtitleTrackSwitch(
      answers: SwitchPlaybackSubtitleTrackMutation['switchPlaybackSubtitleTrack'][],
      answered: Promise<void> = Promise.resolve(),
    ): SwitchPlaybackSubtitleTrackInput[] {
      const switches: SwitchPlaybackSubtitleTrackInput[] = []
      server.use(
        graphql.mutation('SwitchPlaybackSubtitleTrack', async ({ variables }) => {
          switches.push((variables as { input: SwitchPlaybackSubtitleTrackInput }).input)
          await answered
          return HttpResponse.json({ data: { switchPlaybackSubtitleTrack: answers.shift() } })
        }),
      )
      return switches
    }

    function playingOn(
      streamSession: StreamSessionFields,
      userErrors: (typeof CAPACITY_REFUSAL_ERROR)[] = [],
    ) {
      return {
        playbackSession: readyPlaybackSession({ id: PLAYBACK_ID, streamSession }),
        userErrors,
      }
    }

    const startingOn = (startingSubtitleRendition: { name: string; language: string }) => ({
      ...replacementStream(1),
      startingSubtitleRendition,
    })

    function renderEpisode() {
      return renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" mediaTitle={EPISODE} />,
      )
    }

    // An effect starts the switch, and only Testing Library's wait lets React render meanwhile.
    function switchedByItselfTo({ streamUrl }: StreamSessionFields) {
      return waitFor(() => expect(hls.loadSource).toHaveBeenCalledWith(streamUrl))
    }

    async function playingAt(seconds: number): Promise<HTMLVideoElement> {
      const video = await showingVideo(STREAM_URL)
      playheadAt(video, seconds)
      return video
    }

    async function subtitlesMenu(user: UserEvent): Promise<HTMLElement> {
      const chip = screen.getByRole('button', { name: /^Subtitles/ })
      await waitFor(() => expect(chip).not.toHaveAttribute('aria-disabled'))
      return openPicker(user, chip)
    }

    async function subtitleRows(user: UserEvent): Promise<(string | null)[][]> {
      const menu = await subtitlesMenu(user)
      return within(menu)
        .getAllByRole('menuitemradio')
        .map((item) => [item.textContent, item.ariaChecked])
    }

    async function pickSubtitles(user: UserEvent, row: string) {
      const menu = await subtitlesMenu(user)
      await user.click(within(menu).getByRole('menuitemradio', { name: row }))
    }

    it('shouldOfferTheTracksThatFinishedExtractingWhenTheServerAnnouncesThem', async () => {
      serveSession()
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      await playingAt(42)
      expect(screen.getByRole('button', { name: 'Subtitles: Off' })).toHaveAttribute(
        'aria-disabled',
      )

      await announceTheExtraction()

      expect(await subtitleRows(user)).toEqual([
        ['Off', 'true'],
        ['English', 'false'],
        ['Français', 'false'],
      ])
    })

    it('shouldSubscribeForItsPlaybackSessionBeforeItReadsWhenPlaybackStarts', async () => {
      serveSession()
      const reads: { subscribed: boolean; variables: unknown }[] = []
      server.use(
        graphql.query('PlaybackSubtitleExtraction', ({ variables }) => {
          reads.push({
            subscribed: graphqlSocket.isLive('PlaybackSubtitleExtractionFinished'),
            variables,
          })
          return HttpResponse.json({ data: { playbackSession: extractionOn(SESSION.id) } })
        }),
      )
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      await playingAt(42)

      expect(await subtitleRows(user)).toEqual([
        ['Off', 'true'],
        ['English', 'false'],
        ['Français', 'false'],
      ])
      expect(graphqlSocket.state.variables.get('PlaybackSubtitleExtractionFinished')).toEqual({
        playbackSessionId: PLAYBACK_ID,
      })
      expect(reads).toEqual([{ subscribed: true, variables: { id: PLAYBACK_ID } }])
    })

    it('shouldOfferNoTrackWhenTheStreamSessionServesTheExtractionItself', async () => {
      const sourceFile = { id: 'sess-1', streamUrl: '/api/stream/abcd/source.mp4?t=playback-token' }
      server.use(
        http.get('/api/stream/abcd/source.mp4', () => new HttpResponse(null, { status: 206 })),
        graphql.mutation('CreatePlaybackSession', () =>
          HttpResponse.json({
            data: {
              createPlaybackSession: {
                playbackSession: readyDirectPlaySession({
                  id: PLAYBACK_ID,
                  streamSession: sourceFile,
                }),
                userErrors: [],
              },
            },
          }),
        ),
      )
      recordTimelineReports()
      holdTheReads()
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      const video = await nativeVideo(sourceFile.streamUrl)
      loadMetadata(video)
      loadFirstFrame(video)
      await announceTheExtraction(
        extractionOn(sourceFile.id, { kind: 'DirectPlayStreamSession', served: [2, 3] }),
      )

      // Deliveries arrive in order, so the failure's caution shows after the delivery before it.
      await announce(failedAnnouncement(UNAVAILABLE))

      await waitFor(() => expectCaution(subtitlesChip(), DELIVERY_FAILURE))
      const menu = await subtitlesMenu(user)
      expectCautionInHeading(menu, DELIVERY_FAILURE)
      expect(
        within(menu)
          .getAllByRole('menuitemradio')
          .map((item) => [item.textContent, item.ariaChecked]),
      ).toEqual([['Off', 'true']])
    })

    it('shouldSwitchByItselfToTheTrackTheServerPrefersWhereTheViewerWatches', async () => {
      serveSession()
      serveSubtitleMode('ALWAYS')
      const switches = serveSubtitleTrackSwitch([
        playingOn(startingOn({ name: 'English', language: 'en' })),
      ])
      renderEpisode()
      const video = await playingAt(42)

      await announceTheExtraction(extractionOn(SESSION.id, { tracks: preferring('English') }))

      await switchedByItselfTo(replacementStream(1))
      expect(switches).toEqual([
        {
          playbackSessionId: PLAYBACK_ID,
          streamSessionId: SESSION.id,
          subtitleTrackPosition: 2,
          positionSeconds: 42,
        },
      ])
      loadMetadata(video)
      expect(video.currentTime).toBe(42)
      expect(video.paused).toBe(false)
      offerHlsTracks({ subtitles: RENDITIONS })
      await waitFor(() => expect(hls.subtitleTrack).toBe(0))
      expect(screen.getByRole('button', { name: 'Subtitles: English' })).toBeInTheDocument()
    })

    it('shouldSendNoSwitchByItselfWhenTheServerPrefersNoTrack', async () => {
      serveSession()
      serveSubtitleMode('ALWAYS')
      const switches = serveSubtitleTrackSwitch([
        playingOn(startingOn({ name: 'Français', language: 'fr' })),
      ])
      serveOverrideStores()
      const { user } = renderEpisode()
      await playingAt(42)
      await announceTheExtraction()

      await pickSubtitles(user, 'Français')

      await attachedVideo(replacementStream(1).streamUrl)
      expect(switches.map(({ subtitleTrackPosition }) => subtitleTrackPosition)).toEqual([3])
    })

    it('shouldPlayOnUntilTheServerStartsThePickedTrackWhereTheViewerWatchesWhenTheModeShowsNone', async () => {
      serveSession()
      serveSubtitleMode('OFF')
      const answered = deferred()
      const switches = serveSubtitleTrackSwitch(
        [playingOn(startingOn({ name: 'Français', language: 'fr' }))],
        answered.promise,
      )
      const { user } = renderEpisode()
      const video = await playingAt(42)
      await announceTheExtraction()

      await pickSubtitles(user, 'Français')

      await waitFor(() =>
        expect(switches).toEqual([
          {
            playbackSessionId: PLAYBACK_ID,
            streamSessionId: SESSION.id,
            subtitleTrackPosition: 3,
            positionSeconds: 42,
          },
        ]),
      )
      expect(hls.loadSource).toHaveBeenCalledTimes(1)
      answered.resolve()
      await attachedVideo(replacementStream(1).streamUrl)
      loadMetadata(video)
      expect(video.currentTime).toBe(42)
      expect(video.paused).toBe(false)
      offerHlsTracks({ subtitles: RENDITIONS })
      await waitFor(() => expect(hls.subtitleTrack).toBe(1))
      expect(await subtitleRows(user)).toEqual([
        ['Off', 'false'],
        ['English', 'false'],
        ['Français', 'true'],
      ])
    })

    it('shouldKeepOffWhenTheViewerPicksItWhileTheSwitchToAnExtractedTrackIsPending', async () => {
      serveSession()
      serveSubtitleMode('OFF')
      const answered = deferred()
      const switches = serveSubtitleTrackSwitch(
        [playingOn(startingOn({ name: 'Français', language: 'fr' }))],
        answered.promise,
      )
      serveOverrideStores()
      const { user } = renderEpisode()
      const video = await playingAt(42)
      await announceTheExtraction()
      await pickSubtitles(user, 'Français')
      await waitFor(() => expect(switches).toHaveLength(1))

      await pickSubtitles(user, 'Off')
      answered.resolve()

      await attachedVideo(replacementStream(1).streamUrl)
      loadMetadata(video)
      offerHlsTracks({ subtitles: RENDITIONS })
      expect(hls.subtitleTrack).toBe(-1)
      expect(screen.getByRole('button', { name: 'Subtitles: Off' })).toBeInTheDocument()
    })

    it('shouldKeepPlayingAndShowTheServersWordsInTheSubtitlesCautionWhenTheServerRefusesTheSwitch', async () => {
      serveSession()
      serveSubtitleMode('OFF')
      serveSubtitleTrackSwitch([playingOn(SESSION, [CAPACITY_REFUSAL_ERROR])])
      const { user } = renderEpisode()
      const announced = watchAnnouncements()
      const video = await playingAt(42)
      await announceTheExtraction()

      await pickSubtitles(user, 'Français')

      await waitFor(() => expectCaution(subtitlesChip(), CAPACITY_REFUSAL))
      expect(await settledAnnouncements(announced)).toEqual([CAPACITY_REFUSAL])
      expect(hls.loadSource).toHaveBeenCalledTimes(1)
      expect(video.currentTime).toBe(42)
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expectNoCaution(qualityChip())
      expectNoCaution(audioChip())
      const menu = await subtitlesMenu(user)
      expectCautionInHeading(menu, CAPACITY_REFUSAL)
      expect(marksIn(menu)).toEqual([])
      expect(
        within(menu)
          .getAllByRole('menuitemradio')
          .map((item) => [item.textContent, item.ariaChecked]),
      ).toEqual([
        ['Off', 'true'],
        ['English', 'false'],
        ['Français', 'false'],
      ])
    })

    it('shouldTakeDownTheSubtitlesCautionOnceThePlaybackOfAnotherQualityPlaysTheRefusedTrack', async () => {
      const listingFrench = {
        ...SESSION,
        id: 'sess-2',
        streamUrl: choiceStreamUrl(2),
        subtitleTracks: [
          { position: 3, name: 'Français', language: 'fr', forced: false, originalDocument: null },
        ],
      }
      const asked: (number | null | undefined)[] = []
      server.use(
        graphql.mutation('CreatePlaybackSession', ({ variables }) => {
          const { subtitleTrackPosition } = (variables as { input: CreatePlaybackSessionInput })
            .input
          asked.push(subtitleTrackPosition)
          const streamSession = asked.length === 1 ? SESSION : listingFrench
          return HttpResponse.json({
            data: {
              createPlaybackSession: {
                playbackSession: readyPlaybackSession({
                  streamSession,
                  offeredChoices: OFFERED_FOR_FULL_HD,
                }),
                userErrors: [],
              },
            },
          })
        }),
        graphql.mutation('DestroyPlaybackSession', ({ variables }) =>
          HttpResponse.json({
            data: { destroyPlaybackSession: destroyedPlaybackSession(variables) },
          }),
        ),
      )
      recordTimelineReports()
      serveSubtitleMode('OFF')
      serveSubtitleTrackSwitch([playingOn(SESSION, [CAPACITY_REFUSAL_ERROR])])
      serveOverrideStores()
      const { user } = renderEpisode()
      await playingAt(42)
      await announceTheExtraction()
      await pickSubtitles(user, 'Français')
      await waitFor(() => expectCaution(subtitlesChip(), CAPACITY_REFUSAL))

      await pickQuality(user, '720p')
      await showingVideo(listingFrench.streamUrl)

      expect(asked).toEqual([undefined, 3])
      await waitFor(() => expectNoCaution(subtitlesChip()))
    })

    it.each(['Off', 'English'])(
      'shouldTakeDownTheSubtitlesCautionWhenTheViewerPicksAnyRow(picked: %s)',
      async (row) => {
        serveSession()
        serveSubtitleMode('OFF')
        serveSubtitleTrackSwitch([
          playingOn(SESSION, [CAPACITY_REFUSAL_ERROR]),
          playingOn(startingOn({ name: 'English', language: 'en' })),
        ])
        serveOverrideStores()
        const { user } = renderEpisode()
        await playingAt(42)
        await announceTheExtraction()
        await pickSubtitles(user, 'Français')
        await waitFor(() => expectCaution(subtitlesChip(), CAPACITY_REFUSAL))

        await pickSubtitles(user, row)

        expectNoCaution(subtitlesChip())
      },
    )

    describe('when the answer to the switch is lost', () => {
      const failedWith = (extensions: { code: string }) => () =>
        HttpResponse.json({
          data: { switchPlaybackSubtitleTrack: null },
          errors: [{ message: SWITCH_FAILURE, path: ['switchPlaybackSubtitleTrack'], extensions }],
        })

      function loseTheSwitch(
        lose: () => Response | Promise<Response>,
        playbackSession: () => Response | Promise<Response> = () =>
          HttpResponse.json({ data: { playbackSession: playingOn(SESSION).playbackSession } }),
      ) {
        server.use(
          graphql.mutation('SwitchPlaybackSubtitleTrack', lose),
          graphql.query('PlaybackSession', playbackSession),
        )
      }

      it.each([
        {
          lostTo: 'a network error',
          lose: () => HttpResponse.error(),
          shown: SUBTITLE_SWITCH_LOST,
        },
        { lostTo: 'an UNAVAILABLE error', lose: failedWith(UNAVAILABLE), shown: SWITCH_FAILURE },
        { lostTo: 'an INTERNAL error', lose: failedWith(INTERNAL), shown: SUBTITLE_SWITCH_LOST },
      ])(
        'shouldKeepPlayingAndShowACautionOnSubtitlesWhenTheStatusShowsNoSwitch(lost to: $lostTo)',
        async ({ lose, shown }) => {
          serveSession()
          serveSubtitleMode('OFF')
          const sent = deferred()
          const answered = deferred()
          const statusAsked = deferred()
          loseTheSwitch(
            async () => {
              sent.resolve()
              await answered.promise
              return lose()
            },
            () => {
              statusAsked.resolve()
              return HttpResponse.json({
                data: { playbackSession: playingOn(SESSION).playbackSession },
              })
            },
          )
          const { user } = renderEpisode()
          const video = await playingAt(42)
          await announceTheExtraction()
          await pickSubtitles(user, 'Français')
          await sent.promise
          vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

          answered.resolve()

          await statusAsked.promise
          await act(async () => vi.advanceTimersByTimeAsync(PLAYBACK_START_TIMEOUT_MS - 1))
          expectNoCaution(subtitlesChip())
          await act(async () => vi.advanceTimersByTimeAsync(1))
          vi.useRealTimers()
          await waitFor(() => expectCaution(subtitlesChip(), shown))
          expect(hls.loadSource).toHaveBeenCalledTimes(1)
          expect(video.paused).toBe(false)
          expect(screen.queryByRole('alert')).not.toBeInTheDocument()
        },
      )

      it('shouldShowACautionOnSubtitlesWhenTheStatusCannotBeRead', async () => {
        serveSession()
        serveSubtitleMode('OFF')
        loseTheSwitch(
          () => HttpResponse.error(),
          () => HttpResponse.error(),
        )
        const { user } = renderEpisode()
        await playingAt(42)
        await announceTheExtraction()

        await pickSubtitles(user, 'Français')

        await waitFor(() => expectCaution(subtitlesChip(), SUBTITLE_SWITCH_LOST))
        expect(hls.loadSource).toHaveBeenCalledTimes(1)
      })

      it.each([
        { told: 'no failure', trackSwitchFailure: null, shown: SUBTITLE_SWITCH_LOST },
        {
          told: 'the failed switch',
          trackSwitchFailure: { track: 'SUBTITLE' as const, message: FRENCH_FAILED },
          shown: FRENCH_FAILED,
        },
      ])(
        'shouldShowACautionOnSubtitlesAtTheFirstFrameWhenTheStatusNamesAStreamOnTheEarlierChoice(status tells: $told)',
        async ({ trackSwitchFailure, shown }) => {
          serveSession()
          serveSubtitleMode('OFF')
          loseTheSwitch(
            () => HttpResponse.error(),
            () =>
              HttpResponse.json({
                data: {
                  playbackSession: readyPlaybackSession({
                    id: PLAYBACK_ID,
                    streamSession: replacementStream(1),
                    trackSwitchFailure,
                  }),
                },
              }),
          )
          const { user } = renderEpisode()
          await playingAt(42)
          await announceTheExtraction()
          await pickSubtitles(user, 'Français')
          const video = await attachedVideo(replacementStream(1).streamUrl)
          loadMetadata(video)
          expectNoCaution(subtitlesChip())

          loadFirstFrame(video)

          await waitFor(() => expectCaution(subtitlesChip(), shown))
        },
      )

      it('shouldShowNoSubtitlesCautionWhenTheStatusShowsTheSwitch', async () => {
        serveSession()
        serveSubtitleMode('OFF')
        const switched = {
          ...startingOn({ name: 'Français', language: 'fr' }),
          subtitleTracks: [
            { position: 2, name: 'English', language: 'en', forced: false, originalDocument: null },
            {
              position: 3,
              name: 'Français',
              language: 'fr',
              forced: false,
              originalDocument: null,
            },
          ],
        }
        loseTheSwitch(failedWith(INTERNAL), () =>
          HttpResponse.json({ data: { playbackSession: playingOn(switched).playbackSession } }),
        )
        const { user } = renderEpisode()
        const announced = watchAnnouncements()
        await playingAt(42)
        await announceTheExtraction()

        await pickSubtitles(user, 'Français')

        const video = await attachedVideo(switched.streamUrl)
        loadMetadata(video)
        loadFirstFrame(video)
        offerHlsTracks({ subtitles: RENDITIONS })
        await waitFor(() => expect(hls.subtitleTrack).toBe(1))
        expectNoCaution(subtitlesChip())
        expect(await settledAnnouncements(announced)).toEqual([])
      })

      it('shouldShowNoSubtitlesCautionWhenTheViewerPicksAgainWhileTheStatusChecksTheSwitch', async () => {
        serveSession()
        serveSubtitleMode('OFF')
        const statusAsked = deferred()
        const statusAnswered = deferred()
        loseTheSwitch(
          () => HttpResponse.error(),
          async () => {
            statusAsked.resolve()
            await statusAnswered.promise
            return HttpResponse.error()
          },
        )
        serveOverrideStores()
        const { user } = renderEpisode()
        await playingAt(42)
        await announceTheExtraction()
        vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout'] })
        await pickSubtitles(user, 'Français')
        await statusAsked.promise
        await pickSubtitles(user, 'Off')

        statusAnswered.resolve()

        await act(async () => vi.advanceTimersByTimeAsync(1_000))
        vi.useRealTimers()
        expectNoCaution(subtitlesChip())
      })
    })

    it('shouldSwitchByItselfOnceWhenTheServerRefusesThatSwitch', async () => {
      serveSession()
      serveSubtitleMode('ALWAYS')
      const switches = serveSubtitleTrackSwitch([
        playingOn(SESSION, [CAPACITY_REFUSAL_ERROR]),
        playingOn(startingOn({ name: 'Français', language: 'fr' })),
      ])
      holdTheReads()
      const { user } = renderEpisode()
      await playingAt(42)
      const preferringEnglish = extractionOn(SESSION.id, { tracks: preferring('English') })
      await announceTheExtraction(preferringEnglish)
      await waitFor(() => expectCaution(subtitlesChip(), CAPACITY_REFUSAL))
      await announceTheExtraction(preferringEnglish)
      await announce(failedAnnouncement(UNAVAILABLE))
      await waitFor(() => expectCaution(subtitlesChip(), DELIVERY_FAILURE))

      await pickSubtitles(user, 'Français')

      await attachedVideo(replacementStream(1).streamUrl)
      expect(switches.map(({ subtitleTrackPosition }) => subtitleTrackPosition)).toEqual([2, 3])
    })

    // The extraction notice comes while an audio switch of a direct-play stream session waits for
    // its answer: a refusal that keeps the stream session, unless it switches to another one.
    async function extractionDuringAnAudioSwitch({
      switchingTo,
      tracks = EXTRACTED,
    }: { switchingTo?: ReturnType<typeof replacementStream>; tracks?: typeof EXTRACTED } = {}) {
      const sourceFile = {
        id: SESSION.id,
        streamUrl: '/api/stream/abcd/source.mp4?t=playback-token',
        audioTrackPosition: 0,
        audioTracks: [
          { position: 0, language: 'eng', title: null },
          { position: 1, language: 'fre', title: null },
        ],
      }
      const directPlay = readyDirectPlaySession({ id: PLAYBACK_ID, streamSession: sourceFile })
      const audioAnswered = deferred()
      const audioSwitches: unknown[] = []
      server.use(
        http.get('/api/stream/abcd/source.mp4', () => new HttpResponse(null, { status: 206 })),
        graphql.mutation('CreatePlaybackSession', () =>
          HttpResponse.json({
            data: { createPlaybackSession: { playbackSession: directPlay, userErrors: [] } },
          }),
        ),
        graphql.mutation('SwitchPlaybackAudioTrack', async ({ variables }) => {
          audioSwitches.push(variables)
          await audioAnswered.promise
          const refusal = { playbackSession: directPlay, userErrors: [CAPACITY_REFUSAL_ERROR] }
          return HttpResponse.json({
            data: { switchPlaybackAudioTrack: switchingTo ? playingOn(switchingTo) : refusal },
          })
        }),
      )
      recordTimelineReports()
      const { user } = renderEpisode()
      const video = await nativeVideo(sourceFile.streamUrl)
      loadMetadata(video)
      loadFirstFrame(video)
      playheadAt(video, 42)
      await user.click(screen.getByRole('button', { name: 'Audio: English' }))
      await user.click(screen.getByRole('menuitemradio', { name: 'French' }))
      await waitFor(() => expect(audioSwitches).toHaveLength(1))
      // Nothing on the page shows that the player asked for the subtitle switch. An effect asks, and
      // `act` runs it before the audio switch gets its answer.
      await act(() =>
        announceTheExtraction(
          extractionOn(sourceFile.id, { kind: 'DirectPlayStreamSession', tracks }),
        ),
      )
      expect(screen.getByRole('button', { name: 'Subtitles: Off' })).not.toHaveAttribute(
        'aria-disabled',
      )
      return { user, video, answerTheAudioSwitch: audioAnswered.resolve }
    }

    it('shouldSwitchByItselfToTheViewersPickWhenAnAudioSwitchMovesToAStreamSessionThatListsIt', async () => {
      serveSubtitleMode('OFF')
      const switches = serveSubtitleTrackSwitch([
        playingOn(startingOn({ name: 'Français', language: 'fr' })),
      ])
      serveOverrideStores()
      const { user, answerTheAudioSwitch } = await extractionDuringAnAudioSwitch({
        switchingTo: replacementStream(1),
      })
      await pickSubtitles(user, 'Français')
      answerTheAudioSwitch()
      loadFirstFrame(await attachedVideo(replacementStream(1).streamUrl))

      await announceTheExtraction(
        extractionOn(replacementStream(1).id, { tracks: preferring('English') }),
      )

      await waitFor(() => expect(switches).toHaveLength(1))
      expect(switches[0]).toMatchObject({
        streamSessionId: replacementStream(1).id,
        subtitleTrackPosition: 3,
      })
    })

    it('shouldShowThePreferredTrackWhenTheStreamSessionAnAudioSwitchMovesToDoesNotListTheViewersPick', async () => {
      serveSubtitleMode('OFF')
      const target = {
        ...replacementStream(2),
        startingSubtitleRendition: { name: 'English', language: 'en' },
      }
      const switches = serveSubtitleTrackSwitch([playingOn(target)])
      serveOverrideStores()
      const { user, video, answerTheAudioSwitch } = await extractionDuringAnAudioSwitch({
        switchingTo: replacementStream(1),
      })
      await pickSubtitles(user, 'Français')
      answerTheAudioSwitch()
      loadFirstFrame(await attachedVideo(replacementStream(1).streamUrl))

      await announceTheExtraction(
        extractionOn(replacementStream(1).id, {
          tracks: preferring('English').filter(({ name }) => name === 'English'),
        }),
      )

      await waitFor(() => expect(switches).toHaveLength(1))
      expect(switches[0]).toMatchObject({ subtitleTrackPosition: 2 })
      await attachedVideo(target.streamUrl)
      loadMetadata(video)
      offerHlsTracks({ subtitles: [{ name: 'English', lang: 'en' }] })
      await waitFor(() => expect(hls.subtitleTrack).toBe(0))
      expect(screen.getByRole('button', { name: 'Subtitles: English' })).toBeInTheDocument()
    })

    it('shouldKeepOfferingTheTracksOfTheStreamSessionThatPlaysWhenAReadForTheOneBeforeItAnswersLast', async () => {
      serveSubtitleMode('OFF')
      serveOverrideStores()
      const readAnswered = deferred()
      server.use(
        graphql.query('PlaybackSubtitleExtraction', async () => {
          await readAnswered.promise
          return HttpResponse.json({
            data: {
              playbackSession: extractionOn(SESSION.id, { kind: 'DirectPlayStreamSession' }),
            },
          })
        }),
      )
      const { user, answerTheAudioSwitch } = await extractionDuringAnAudioSwitch({
        switchingTo: replacementStream(1),
      })
      answerTheAudioSwitch()
      await attachedVideo(replacementStream(1).streamUrl)
      await announceTheExtraction(extractionOn(replacementStream(1).id))

      const lateRead = answerDelivered('PlaybackSubtitleExtraction')
      await act(async () => {
        readAnswered.resolve()
        await lateRead
      })

      expect(screen.getByRole('button', { name: 'Subtitles: Off' })).not.toHaveAttribute(
        'aria-disabled',
      )
      expect(await subtitleRows(user)).toEqual([
        ['Off', 'true'],
        ['English', 'false'],
        ['Français', 'false'],
      ])
    })

    it('shouldSwitchByItselfOnceAnAudioSwitchUnderWayKeepsTheStreamSession', async () => {
      serveSubtitleMode('ALWAYS')
      const switches = serveSubtitleTrackSwitch([
        playingOn(startingOn({ name: 'English', language: 'en' })),
      ])
      const { answerTheAudioSwitch } = await extractionDuringAnAudioSwitch({
        tracks: preferring('English'),
      })

      answerTheAudioSwitch()

      await switchedByItselfTo(replacementStream(1))
      expect(switches).toEqual([
        {
          playbackSessionId: PLAYBACK_ID,
          streamSessionId: SESSION.id,
          subtitleTrackPosition: 2,
          positionSeconds: 42,
        },
      ])
    })

    it('shouldSendNoSwitchByItselfWhenTheViewerPicksOffWhileItWaitsForAnAudioSwitch', async () => {
      serveSubtitleMode('ALWAYS')
      const answered = deferred()
      const switches = serveSubtitleTrackSwitch(
        [playingOn(startingOn({ name: 'English', language: 'en' }))],
        answered.promise,
      )
      serveOverrideStores()
      const { user, answerTheAudioSwitch } = await extractionDuringAnAudioSwitch({
        tracks: preferring('Français'),
      })

      await pickSubtitles(user, 'Off')
      answerTheAudioSwitch()
      await waitFor(() => expectCaution(audioChip(), CAPACITY_REFUSAL))
      await pickSubtitles(user, 'English')

      await waitFor(() => expect(switches).toHaveLength(1))
      expect(switches[0]).toMatchObject({ subtitleTrackPosition: 2 })
      answered.resolve()
      await attachedVideo(replacementStream(1).streamUrl)
    })

    it('shouldSendTheViewersPickInsteadOfTheWaitingSwitchByItselfWhenTheViewerPicksDuringAnAudioSwitch', async () => {
      serveSubtitleMode('ALWAYS')
      const switches = serveSubtitleTrackSwitch([
        playingOn(startingOn({ name: 'Français', language: 'fr' })),
      ])
      serveOverrideStores()
      const { user, video, answerTheAudioSwitch } = await extractionDuringAnAudioSwitch({
        tracks: preferring('English'),
      })

      await pickSubtitles(user, 'Français')
      answerTheAudioSwitch()

      await switchedByItselfTo(replacementStream(1))
      loadMetadata(video)
      offerHlsTracks({ subtitles: RENDITIONS })
      expect(switches.map(({ subtitleTrackPosition }) => subtitleTrackPosition)).toEqual([3])
      expect(screen.getByRole('button', { name: 'Subtitles: Français' })).toBeInTheDocument()
    })

    it('shouldPlayTheStreamSessionInTheRefusalWhereTheViewerWatchesWhenTheServerEndedAnEncodeFirst', async () => {
      serveSession()
      serveSubtitleMode('OFF')
      serveSubtitleTrackSwitch([playingOn(replacementStream(1), [CAPACITY_REFUSAL_ERROR])])
      const { user } = renderEpisode()
      const video = await playingAt(42)
      await announceTheExtraction()

      await pickSubtitles(user, 'Français')

      await attachedVideo(replacementStream(1).streamUrl)
      expectCaution(subtitlesChip(), CAPACITY_REFUSAL)
      loadMetadata(video)
      expect(video.currentTime).toBe(42)
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    it('shouldShowTheServersWordsWhenTheRefusalArrivesAfterTheStatusCheckPlaysAnotherStreamSession', async () => {
      serveSession()
      serveSubtitleMode('OFF')
      const answered = deferred()
      const switches = serveSubtitleTrackSwitch(
        [playingOn(replacementStream(1), [CAPACITY_REFUSAL_ERROR])],
        answered.promise,
      )
      server.use(
        graphql.query('PlaybackSession', () =>
          HttpResponse.json({
            data: { playbackSession: playingOn(replacementStream(1)).playbackSession },
          }),
        ),
      )
      const { user } = renderEpisode()
      await playingAt(42)
      await announceTheExtraction()
      await pickSubtitles(user, 'Français')
      await waitFor(() => expect(switches).toHaveLength(1))
      answerTheNextSegmentWith503({ fatal: true })
      await attachedVideo(replacementStream(1).streamUrl)

      answered.resolve()

      await waitFor(() => expectCaution(subtitlesChip(), CAPACITY_REFUSAL))
    })

    it('shouldStoreThePickedTracksLanguageForThatEpisodeOnceWhenTheViewerPicksIt', async () => {
      serveSession()
      serveSubtitleMode('OFF')
      serveSubtitleTrackSwitch([
        playingOn(SESSION, [CAPACITY_REFUSAL_ERROR]),
        playingOn(startingOn({ name: 'Français', language: 'fr' })),
      ])
      const overrides = serveOverrideStores()
      const { user } = renderEpisode()
      await playingAt(42)
      await announceTheExtraction()

      await pickSubtitles(user, 'Français')

      await waitFor(() => expectCaution(subtitlesChip(), CAPACITY_REFUSAL))
      await waitFor(() => expect(overrides).toEqual([FRENCH_OVERRIDE]))
      await pickSubtitles(user, 'Français')
      await attachedVideo(replacementStream(1).streamUrl)
      expect(overrides).toEqual([FRENCH_OVERRIDE])
    })

    it('shouldStoreForcedWhenTheViewerPicksAnExtractedForcedTrackInThePlayingAudiosLanguage', async () => {
      serveSession()
      serveSubtitleMode('OFF')
      serveSubtitleTrackSwitch([playingOn(replacementStream(1))])
      const overrides = serveOverrideStores()
      const { user } = renderEpisode()
      await playingAt(42)
      offerHlsTracks({ audio: [{ name: 'English', lang: 'en' }], audioTrack: 0 })
      await announceTheExtraction(
        extractionOn(SESSION.id, {
          tracks: [
            ...EXTRACTED,
            { position: 4, name: 'English Forced', language: 'en', forced: true, preferred: false },
          ],
        }),
      )

      await pickSubtitles(user, 'English Forced')

      await waitFor(() => expect(overrides).toEqual([{ itemId: 'e1', subtitleMode: 'FORCED' }]))
    })

    it('shouldStoreForcedWhenTheViewerPicksARefusedExtractedForcedTrackAgainAfterSwitchingToItsAudiosLanguage', async () => {
      serveSession()
      serveSubtitleMode('OFF')
      serveSubtitleTrackSwitch([
        playingOn(SESSION, [CAPACITY_REFUSAL_ERROR]),
        playingOn(SESSION, [CAPACITY_REFUSAL_ERROR]),
      ])
      const overrides = serveOverrideStores()
      const { user } = renderEpisode()
      await playingAt(42)
      offerHlsTracks({
        audio: [
          { name: 'English', lang: 'en' },
          { name: 'Français', lang: 'fr' },
        ],
        audioTrack: 0,
      })
      await announceTheExtraction(
        extractionOn(SESSION.id, {
          tracks: [
            ...EXTRACTED,
            { position: 4, name: 'French Forced', language: 'fr', forced: true, preferred: false },
          ],
        }),
      )
      await pickSubtitles(user, 'French Forced')
      await waitFor(() => expectCaution(subtitlesChip(), CAPACITY_REFUSAL))
      await user.click(screen.getByRole('button', { name: 'Audio: English' }))
      await user.click(screen.getByRole('menuitemradio', { name: 'Français' }))

      await pickSubtitles(user, 'French Forced')

      await waitFor(() =>
        expect(overrides).toEqual([
          { itemId: 'e1', audioLanguage: 'FR' },
          { itemId: 'e1', subtitleMode: 'FORCED' },
        ]),
      )
    })

    it('shouldStoreForcedOnceWhenTheViewerPicksARefusedExtractedForcedTrackAgainUnderTheSameAudio', async () => {
      serveSession()
      serveSubtitleMode('OFF')
      serveSubtitleTrackSwitch([
        playingOn(SESSION, [CAPACITY_REFUSAL_ERROR]),
        playingOn(SESSION, [CAPACITY_REFUSAL_ERROR]),
      ])
      const overrides = serveOverrideStores()
      const { user } = renderEpisode()
      await playingAt(42)
      offerHlsTracks({
        audio: [
          { name: 'English', lang: 'en' },
          { name: 'Français', lang: 'fr' },
        ],
        audioTrack: 0,
      })
      await announceTheExtraction(
        extractionOn(SESSION.id, {
          tracks: [
            ...EXTRACTED,
            { position: 4, name: 'English Forced', language: 'en', forced: true, preferred: false },
          ],
        }),
      )
      await pickSubtitles(user, 'English Forced')
      await waitFor(() => expectCaution(subtitlesChip(), CAPACITY_REFUSAL))

      await pickSubtitles(user, 'English Forced')
      await user.click(screen.getByRole('button', { name: 'Audio: English' }))
      await user.click(screen.getByRole('menuitemradio', { name: 'Français' }))

      await waitFor(() =>
        expect(overrides).toEqual([
          { itemId: 'e1', subtitleMode: 'FORCED' },
          { itemId: 'e1', audioLanguage: 'FR' },
        ]),
      )
    })

    it('shouldShowThePickedExtractedTrackAgainWhenTheViewerChangesQualityAfterward', async () => {
      serveSession()
      serveSubtitleTrackSwitch([playingOn(startingOn({ name: 'Français', language: 'fr' }))])
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      const video = await playingAt(42)
      await announceTheExtraction()
      await pickSubtitles(user, 'Français')
      await attachedVideo(replacementStream(1).streamUrl)
      loadMetadata(video)
      offerHlsTracks({ subtitles: RENDITIONS })
      server.use(
        graphql.mutation('CreatePlaybackSession', () =>
          HttpResponse.json({
            data: {
              createPlaybackSession: {
                playbackSession: readyPlaybackSession({
                  streamSession: replacementStream(2),
                  requestedChoice: 'HIGH_720P',
                  playbackChoice: 'HIGH_720P',
                }),
                userErrors: [],
              },
            },
          }),
        ),
      )

      await pickQuality(user, '720p')

      await attachedVideo(replacementStream(2).streamUrl)
      loadMetadata(video)
      offerHlsTracks({ subtitles: RENDITIONS })
      await waitFor(() => expect(hls.subtitleTrack).toBe(1))
      expect(screen.getByRole('button', { name: 'Subtitles: Français' })).toBeInTheDocument()
    })

    it('shouldShowAndStoreTheLaterPickWhenTheViewerPicksAnotherExtractedTrackWhileTheFirstSwitchIsPending', async () => {
      serveSession()
      serveSubtitleMode('OFF')
      const answered = deferred()
      const switches = serveSubtitleTrackSwitch(
        [playingOn(startingOn({ name: 'Français', language: 'fr' }))],
        answered.promise,
      )
      const overrides = serveOverrideStores()
      const { user } = renderEpisode()
      const video = await playingAt(42)
      await announceTheExtraction()
      await pickSubtitles(user, 'Français')
      await waitFor(() => expect(switches).toHaveLength(1))

      await pickSubtitles(user, 'English')
      answered.resolve()

      await attachedVideo(replacementStream(1).streamUrl)
      loadMetadata(video)
      offerHlsTracks({ subtitles: RENDITIONS })
      await waitFor(() => expect(hls.subtitleTrack).toBe(0))
      expect(screen.getByRole('button', { name: 'Subtitles: English' })).toBeInTheDocument()
      await waitFor(() =>
        expect(overrides).toEqual([
          FRENCH_OVERRIDE,
          { itemId: 'e1', subtitleLanguage: 'EN', subtitleMode: 'ALWAYS' },
        ]),
      )
    })

    it('shouldShowACautionOnQualityThatItChangedToAutoToShowSubtitlesWhenTheSwitchPlaysAnEncode', async () => {
      serveSession()
      serveSubtitleMode('ALWAYS')
      serveSubtitleTrackSwitch([
        {
          playbackSession: readyPlaybackSession({
            id: PLAYBACK_ID,
            streamSession: { ...replacementStream(1), transcodeMode: 'FULL_TRANSCODE' },
            requestedChoice: 'ORIGINAL',
            playbackChoice: 'AUTO',
            formatChange: 'SUBTITLE_TRACK_SWITCHED',
          }),
          userErrors: [],
        },
      ])
      const { user } = renderEpisode()
      const video = await playingAt(42)
      await announceTheExtraction(extractionOn(SESSION.id, { tracks: preferring('English') }))
      await switchedByItselfTo(replacementStream(1))

      loadFirstFrame(video)

      expectCaution(qualityChip(), SUBTITLE_TRACK_SWITCHED_EXPLANATION)
      expect(marksIn(await openQualityMenu(user))).toEqual(['Original: the message'])
    })

    it('shouldKeepPlayingAndShowTheServersWordsInTheSubtitlesCautionWhenAnAnnouncementFailsUntilTheReadInItsPlaceBringsTheTracks', async () => {
      serveSession()
      const reads = holdTheReads()
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      const announced = watchAnnouncements()
      await playingAt(42)
      await waitFor(() => expect(reads).toHaveLength(1))

      await announce(failedAnnouncement(UNAVAILABLE))

      await waitFor(() => expectCaution(subtitlesChip(), DELIVERY_FAILURE))
      expect(await settledAnnouncements(announced)).toEqual([DELIVERY_FAILURE])
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(hls.loadSource).toHaveBeenCalledTimes(1)
      // The read that began before the failure may lack the tracks that the failure was about.
      reads[0]?.resolve()
      const menu = await subtitlesMenu(user)
      await waitFor(() => expect(within(menu).getAllByRole('menuitemradio')).toHaveLength(3))
      expectCautionInHeading(menu, DELIVERY_FAILURE)
      await waitFor(() => expect(reads).toHaveLength(2))
      reads[1]?.resolve()
      await waitFor(() => expectNoCaution(subtitlesChip()))
    })

    it('shouldTakeDownTheAnnouncementsCautionWhenALaterAnnouncementBringsTheTracks', async () => {
      serveSession()
      holdTheReads()
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      await playingAt(42)
      await announce(failedAnnouncement(UNAVAILABLE))
      await waitFor(() => expectCaution(subtitlesChip(), DELIVERY_FAILURE))

      await announceTheExtraction()

      await waitFor(() => expectNoCaution(subtitlesChip()))
      expect(await subtitleRows(user)).toEqual([
        ['Off', 'true'],
        ['English', 'false'],
        ['Français', 'false'],
      ])
    })

    it('shouldShowTheRefusedSwitchsWordsAgainWhenTheLaterAnnouncementsFailureIsOver', async () => {
      serveSession()
      serveSubtitleMode('OFF')
      serveSubtitleTrackSwitch([playingOn(SESSION, [CAPACITY_REFUSAL_ERROR])])
      holdTheReads()
      const { user } = renderEpisode()
      const announced = watchAnnouncements()
      await playingAt(42)
      await announceTheExtraction()
      await pickSubtitles(user, 'Français')
      await waitFor(() => expectCaution(subtitlesChip(), CAPACITY_REFUSAL))
      await announce(failedAnnouncement(INTERNAL))
      await waitFor(() => expectCaution(subtitlesChip(), ANNOUNCEMENT_FAILED))

      await announceTheExtraction()

      await waitFor(() => expectCaution(subtitlesChip(), CAPACITY_REFUSAL))
      expect(await settledAnnouncements(announced)).toEqual([
        CAPACITY_REFUSAL,
        ANNOUNCEMENT_FAILED,
        CAPACITY_REFUSAL,
      ])
    })

    it('shouldKeepPlayingAndShowTheServersWordsInTheSubtitlesCautionWhenTheReadFails', async () => {
      serveSession()
      server.use(
        graphql.query('PlaybackSubtitleExtraction', () =>
          HttpResponse.json({
            data: { playbackSession: null },
            errors: [
              { message: DELIVERY_FAILURE, path: ['playbackSession'], extensions: UNAVAILABLE },
            ],
          }),
        ),
      )
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      await playingAt(42)

      await waitFor(() => expectCaution(subtitlesChip(), DELIVERY_FAILURE))
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(hls.loadSource).toHaveBeenCalledTimes(1)
    })

    it('shouldKeepPlayingAndExplainInTheSubtitlesCautionWhenAnAnnouncementFailsWithoutASentenceForPeople', async () => {
      serveSession()
      holdTheReads()
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      await playingAt(42)

      await announce(failedAnnouncement(INTERNAL))

      await waitFor(() => expectCaution(subtitlesChip(), ANNOUNCEMENT_FAILED))
      expect(hls.loadSource).toHaveBeenCalledTimes(1)
    })

    it('shouldExplainInTheSubtitlesCautionWhenTheReadFailsOnTheWayThenOfferWhatTheReadFindsWhenTheNetworkReturns', async () => {
      serveSession()
      const reads: boolean[] = []
      let extracted = false
      server.use(
        graphql.query('PlaybackSubtitleExtraction', () => {
          reads.push(extracted)
          if (!extracted) return HttpResponse.error()
          return HttpResponse.json({ data: { playbackSession: extractionOn(SESSION.id) } })
        }),
      )
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      await playingAt(42)
      await waitFor(() => expectCaution(subtitlesChip(), ANNOUNCEMENT_FAILED))
      expect(reads).toEqual([false])
      extracted = true

      window.dispatchEvent(new Event('online'))

      await waitFor(() => expectNoCaution(subtitlesChip()))
      expect(await subtitleRows(user)).toEqual([
        ['Off', 'true'],
        ['English', 'false'],
        ['Français', 'false'],
      ])
    })

    it('shouldKeepTheSubtitlesCautionWhenTheReadWhileTheNetworkReturnsFindsTheNextStreamPending', async () => {
      serveSession()
      const reads: string[] = []
      server.use(
        graphql.query('PlaybackSubtitleExtraction', () => {
          reads.push(reads.length === 0 ? 'failed' : 'pending')
          if (reads.length === 1) return HttpResponse.error()
          return HttpResponse.json({
            data: {
              playbackSession: {
                id: PLAYBACK_ID,
                currentFormatAttempt: { __typename: 'PendingPlaybackFormatAttempt' },
              },
            },
          })
        }),
      )
      renderWithProviders(<Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />)
      await playingAt(42)
      await waitFor(() => expectCaution(subtitlesChip(), ANNOUNCEMENT_FAILED))

      window.dispatchEvent(new Event('online'))

      // Reads that overlap share one, so the network's return starts another read only once the
      // pending read has ended, and the player has heard what it found.
      await waitFor(() => {
        window.dispatchEvent(new Event('online'))
        expect(reads).toEqual(['failed', 'pending', 'pending'])
      })
      expectCaution(subtitlesChip(), ANNOUNCEMENT_FAILED)
    })

    // Focus is on the caution's symbol in the open Subtitles menu. The next read finds `tracks`, so
    // the caution goes when the network returns.
    async function focusTheSubtitlesCaution(tracks = EXTRACTED): Promise<HTMLVideoElement> {
      serveSession()
      let extracted = false
      server.use(
        graphql.query('PlaybackSubtitleExtraction', () => {
          if (!extracted) return HttpResponse.error()
          return HttpResponse.json({
            data: { playbackSession: extractionOn(SESSION.id, { tracks }) },
          })
        }),
      )
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      const video = await playingAt(42)
      await waitFor(() => expectCaution(subtitlesChip(), ANNOUNCEMENT_FAILED))
      await openPicker(user, subtitlesChip())
      await user.tab({ shift: true })
      expect(headingCaution(ANNOUNCEMENT_FAILED)).toHaveFocus()
      extracted = true
      return video
    }

    it('shouldMoveFocusToTheCheckedRowWhenTheCautionGoesWhileFocusIsOnItsSymbolInTheHeading', async () => {
      await focusTheSubtitlesCaution()

      window.dispatchEvent(new Event('online'))

      await waitFor(() => expectNoCaution(subtitlesChip()))
      const menu = screen.getByRole('menu', { name: 'Subtitles' })
      expect(within(menu).getByRole('menuitemradio', { name: 'Off' })).toHaveFocus()
    })

    it('shouldNeitherPlayNorPauseWhenTheViewerPressesSpaceAsTheFocusedCautionGoes', async () => {
      const video = await focusTheSubtitlesCaution()
      const paused = video.paused

      window.dispatchEvent(new Event('online'))

      // The first check that passes runs in the same turn as the update that removes the caution.
      const focused = await waitFor(() => {
        expectNoCaution(subtitlesChip())
        return document.activeElement
      })
      fireEvent.keyDown(focused ?? document.body, { key: ' ' })
      expect(video.paused).toBe(paused)
    })

    it('shouldMoveFocusToTheChipWhenTheCautionGoesAndLeavesTheSubtitlesMenuWithoutAChoice', async () => {
      await focusTheSubtitlesCaution([])

      window.dispatchEvent(new Event('online'))

      const focused = await waitFor(() => {
        expect(screen.queryByRole('menu')).not.toBeInTheDocument()
        return document.activeElement
      })
      expect(focused).toBe(subtitlesChip())
    })

    it('shouldStopFollowingTheExtractionWhenThePlayerCloses', async () => {
      serveSession()
      const { unmount } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      await playingAt(42)
      await vi.waitFor(() =>
        expect(graphqlSocket.isLive('PlaybackSubtitleExtractionFinished')).toBe(true),
      )

      unmount()

      await vi.waitFor(() =>
        expect(graphqlSocket.isLive('PlaybackSubtitleExtractionFinished')).toBe(false),
      )
    })

    describe('image tracks', () => {
      // The server ends each name with the track's format and keeps two English tracks apart by a
      // number (ADR 0114).
      const IMAGE_TRACKS: PlaybackSessionFieldsFragment['imageSubtitleTracks'] = [
        imageTrack({ position: 4, name: 'English · PGS', language: 'eng' }),
        imageTrack({ position: 5, name: 'English · PGS 2', language: 'eng' }),
        imageTrack({ position: 6, name: 'Français · VobSub', format: 'VOBSUB', language: 'fre' }),
        imageTrack({ position: 7, name: 'English Forced · PGS', language: 'eng', forced: true }),
      ]
      // The text tracks that every stream session of the file serves as RENDITIONS.
      const TEXT_TRACKS = [
        { position: 2, name: 'English', language: 'en', forced: false, originalDocument: null },
        { position: 3, name: 'Français', language: 'fr', forced: false, originalDocument: null },
      ]
      const IMAGE_ROWS = [
        ['English · PGS', 'false'],
        ['English · PGS 2', 'false'],
        ['Français · VobSub', 'false'],
        ['English Forced · PGS', 'false'],
      ]

      function imageTrack(
        track: Pick<ImageSubtitleTrack, 'position' | 'name' | 'language'> &
          Partial<ImageSubtitleTrack>,
      ): ImageSubtitleTrack {
        return { format: 'PGS', forced: false, hearingImpaired: false, ...track }
      }

      // Logs each creation's input. The server burns in the named image track, none for a named
      // text track, and otherwise the image track the Profile prefers.
      function serveImageTracks({
        firstStream = SESSION,
        preferredImageTrack = null,
      }: {
        firstStream?: StreamSessionFields
        preferredImageTrack?: number | null
      } = {}): CreatePlaybackSessionInput[] {
        const creations: CreatePlaybackSessionInput[] = []
        server.use(
          graphql.mutation('CreatePlaybackSession', ({ variables }) => {
            const { input } = variables as { input: CreatePlaybackSessionInput }
            creations.push(input)
            const stream = creations.length === 1 ? firstStream : choiceStream(creations.length)
            const named = input.subtitleTrackPosition ?? null
            const burnedIn =
              named === null ? preferredImageTrack : (imageTrackAt(named)?.position ?? null)
            return HttpResponse.json({
              data: { createPlaybackSession: drawing(burningIn(burnedIn, stream)) },
            })
          }),
        )
        recordTimelineReports()
        return creations
      }

      function imageTrackAt(position: number) {
        return IMAGE_TRACKS.find((track) => track.position === position)
      }

      function choiceStream(creation: number) {
        return { ...SESSION, id: `sess-${creation}`, streamUrl: choiceStreamUrl(creation) }
      }

      function burningIn(
        position: number | null,
        stream: StreamSessionFields,
      ): StreamSessionFields {
        return { ...stream, burnedInSubtitleTrackPosition: position }
      }

      // The playback session on `streamSession`, which lists the file's image tracks as every
      // playback session of the file does.
      function drawing(
        streamSession: StreamSessionFields,
        userErrors: (typeof CAPACITY_REFUSAL_ERROR)[] = [],
      ) {
        return {
          playbackSession: readyPlaybackSession({
            id: PLAYBACK_ID,
            streamSession: { subtitleTracks: TEXT_TRACKS, ...streamSession },
            imageSubtitleTracks: IMAGE_TRACKS,
          }),
          userErrors,
        }
      }

      async function drawnFrom(
        user: UserEvent,
        row: string,
        streamSession: StreamSessionFields,
      ): Promise<HTMLVideoElement> {
        await pickSubtitles(user, row)
        const video = await attachedVideo(streamSession.streamUrl)
        loadMetadata(video)
        loadFirstFrame(video)
        offerHlsTracks({ subtitles: RENDITIONS })
        return video
      }

      it('shouldListTheFilesImageTracksWhenTheStreamHasNoRenditions', async () => {
        serveImageTracks()
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        await playingAt(42)

        expect(await subtitleRows(user)).toEqual([['Off', 'true'], ...IMAGE_ROWS])
      })

      it('shouldMarkTheImageTrackThatThePlaybackSessionBurnsInFromItsStart', async () => {
        server.use(
          graphql.mutation('CreatePlaybackSession', () =>
            HttpResponse.json({ data: { createPlaybackSession: drawing(burningIn(4, SESSION)) } }),
          ),
        )
        recordTimelineReports()
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        await playingAt(42)
        offerHlsTracks({ subtitles: RENDITIONS })

        expect(await subtitleRows(user)).toEqual([
          ['Off', 'false'],
          ['English', 'false'],
          ['Français', 'false'],
          ['English · PGS', 'true'],
          ['English · PGS 2', 'false'],
          ['Français · VobSub', 'false'],
          ['English Forced · PGS', 'false'],
        ])
        expect(hls.subtitleTrack).toBe(-1)
      })

      it('shouldKeepOffMarkedWhenTheServerBurnsInTheForcedImageTrackAsTheViewerTurnsSubtitlesOff', async () => {
        serveImageTracks()
        serveSubtitleTrackSwitch([
          drawing(burningIn(5, replacementStream(1))),
          drawing(burningIn(7, replacementStream(2))),
        ])
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        await playingAt(42)
        await drawnFrom(user, 'English · PGS 2', replacementStream(1))

        await pickSubtitles(user, 'Off')

        await attachedVideo(replacementStream(2).streamUrl)
        expect(await screen.findByRole('button', { name: 'Subtitles: Off' })).toBeInTheDocument()
      })

      it('shouldPlayARenditionPickedAfterAnotherWithoutTheServerWhileTheStreamSessionBurnsInNoTrack', async () => {
        serveImageTracks()
        const switches = serveSubtitleTrackSwitch([])
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        await playingAt(42)
        offerHlsTracks({ subtitles: RENDITIONS })
        await pickSubtitles(user, 'English')
        await waitFor(() => expect(hls.subtitleTrack).toBe(0))

        await pickSubtitles(user, 'Français')

        await waitFor(() => expect(hls.subtitleTrack).toBe(1))
        expect(screen.getByRole('button', { name: 'Subtitles: Français' })).toBeInTheDocument()
        expect(switches).toEqual([])
        expect(hls.loadSource).toHaveBeenCalledTimes(1)
      })

      it('shouldLetTheServerBurnInTheForcedImageTrackWhenTheViewerTurnsSubtitlesOffFromARendition', async () => {
        serveImageTracks()
        const switches = serveSubtitleTrackSwitch([drawing(burningIn(7, replacementStream(1)))])
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        await playingAt(42)
        offerHlsTracks({ subtitles: RENDITIONS })
        await pickSubtitles(user, 'Français')
        await waitFor(() => expect(hls.subtitleTrack).toBe(1))

        await pickSubtitles(user, 'Off')

        await attachedVideo(replacementStream(1).streamUrl)
        expect(switches.map(({ subtitleTrackPosition }) => subtitleTrackPosition)).toEqual([null])
        expect(await screen.findByRole('button', { name: 'Subtitles: Off' })).toBeInTheDocument()
      })

      it('shouldKeepTheStreamSessionWhenTheViewerTurnsSubtitlesOffFromARenditionAndNoImageTrackApplies', async () => {
        serveImageTracks()
        const switches = serveSubtitleTrackSwitch([drawing(SESSION)])
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        await playingAt(42)
        offerHlsTracks({ subtitles: RENDITIONS })
        await pickSubtitles(user, 'Français')
        await waitFor(() => expect(hls.subtitleTrack).toBe(1))

        await pickSubtitles(user, 'Off')

        await waitFor(() => expect(switches).toHaveLength(1))
        expect(switches[0]?.subtitleTrackPosition).toBeNull()
        expect(await screen.findByRole('button', { name: 'Subtitles: Off' })).toBeInTheDocument()
        expect(hls.loadSource).toHaveBeenCalledTimes(1)
      })

      async function deliverTrackReply(reply: ReturnType<typeof deferred>, operation: string) {
        const delivered = answerDelivered(operation)
        await act(async () => {
          reply.resolve()
          await delivered
        })
      }

      describe('audio renditions and forced images', () => {
        const stream = replacementStream(1)
        const nextStream = replacementStream(2)
        const noImage = { burnedIn: null }
        const english = { name: 'English', lang: 'en' }
        const englishSelector = { selection: { renditionName: english.name } }
        const french = { name: 'fr', lang: 'fr' }
        const commentary = { name: 'English Commentary', lang: 'en' }
        const german = { name: ' Deutsch ', lang: 'de' }
        const germanChoice = chosenAudio({ position: 4, renditionName: german.name })
        const englishChoice = chosenAudio({ position: 0, renditionName: english.name })
        const frenchChoice = chosenAudio({ position: 2, renditionName: french.name })
        const commentaryChoice = chosenAudio({ position: 6, renditionName: commentary.name })
        const sameLabel = { name: 'Deutsch', lang: 'de' }
        const encoded = { name: 'English · TrueHD 7.1', lang: 'en' }
        const encodedChoice = chosenAudio({ position: 3, renditionName: encoded.name })
        // A dependent track before French gets neither row. The TrueHD track at position 3
        // has both a rendition at index 2 and a replacement at index 5.
        const original = { position: 3, language: 'en', mediaEndSeconds: 600 }
        const copy = { ...original, name: 'English · TrueHD 7.1 2' }
        const signs = { name: 'German Forced · DVB', language: 'deu', forced: true }
        const germanSigns = imageTrack({ ...signs, position: 8, format: 'DVB' })
        type PlaybackOptions = {
          audioSelection?: PlaybackSessionFieldsFragment['audioSelection']
          from?: string
          stream?: StreamSessionFields
          burnedIn?: number | null
          replacements?: (typeof copy)[]
          failure?: string
        }
        function playingWith(options: PlaybackOptions = {}) {
          const { stream = SESSION, burnedIn = 7, failure, from, replacements } = options
          const playbackSession = readyPlaybackSession({
            id: PLAYBACK_ID,
            audioSelection: options.audioSelection ?? null,
            imageSubtitleTracks: [...IMAGE_TRACKS, germanSigns],
            trackSwitchFailure: failure ? { track: 'AUDIO', message: failure } : null,
            streamSession: {
              subtitleTracks: TEXT_TRACKS,
              ...stream,
              burnedInSubtitleTrackPosition: burnedIn,
              transcodeMode: burnedIn === null ? 'REMUX' : 'VIDEO_TRANSCODE',
              replacementAudioTracks: replacements ?? (stream.id === SESSION.id ? [copy] : []),
            },
          })
          if (from) playbackSession.decisions = switchDecisions({ from, to: stream.id })
          return { playbackSession, userErrors: [] }
        }
        type StartOptions = PlaybackOptions & { mode?: SubtitleMode }
        async function startOn(options: StartOptions = {}) {
          const { burnedIn = 7, mode = 'FORCED' } = options
          serveSubtitleMode(mode)
          const answer = answerWith({ createPlaybackSession: playingWith(options) })
          server.use(graphql.mutation('CreatePlaybackSession', answer))
          recordTimelineReports()
          const overrides = serveOverrideStores()
          const { user, unmount } = renderEpisode()
          const video = await playingAt(73.25)
          const audio = [english, french, encoded, commentary, german]
          offerHlsTracks({ audio, audioTrack: burnedIn === 7 ? 0 : 1, subtitles: RENDITIONS })
          return { user, video, overrides, unmount }
        }
        type Playlist = Parameters<typeof offerHlsTracks>[0]
        async function attachAudio({ streamUrl, ...tracks }: Playlist & { streamUrl: string }) {
          const video = await attachedVideo(streamUrl)
          loadMetadata(video)
          offerHlsTracks({ audioTrack: 0, ...tracks })
          return video
        }
        function playAfterSwitch(options?: PlaybackOptions) {
          return serveAudioTrackSwitch({ answer: () => playingWith(options) })
        }
        type Answer = Parameters<typeof serveAudioTrackSwitch>[0]['answer']
        function holdAudioSwitch(answer: Answer) {
          const reply = deferred()
          return { reply, switches: serveAudioTrackSwitch({ answered: reply.promise, answer }) }
        }
        async function deliverAudioReply(reply: ReturnType<typeof deferred>, lost = false) {
          if (lost) return act(async () => reply.resolve())
          return deliverTrackReply(reply, 'SwitchPlaybackAudioTrack')
        }
        function expectAudioLanguages(overrides: SetLanguageOverrideInput[], languages: string[]) {
          return waitFor(() => expect(overrides.map((o) => o.audioLanguage)).toEqual(languages))
        }
        function usePlaybackClock() {
          vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout'] })
        }
        async function passDeadline() {
          await act(async () => vi.advanceTimersByTimeAsync(PLAYBACK_START_TIMEOUT_MS))
          vi.useRealTimers()
        }
        type Switches = SwitchPlaybackAudioTrackInput[]
        type StartingPick = { switches: Switches; track?: typeof german; burnedIn?: number | null }
        async function startSwitch({ switches, track = german, burnedIn = 7 }: StartingPick) {
          const viewer = await startOn({ burnedIn })
          await pickAudio(viewer.user, track === german ? 'Deutsch' : track.name)
          await expectRenditionSwitch(switches, track.name)
          return viewer
        }
        const session = { playbackSessionId: PLAYBACK_ID, streamSessionId: SESSION.id }
        const atPlayhead = { ...session, positionSeconds: 73.25 }
        function expectRenditionSwitch(switches: Switches, name: string, position = 73.25) {
          const input = {
            ...session,
            selection: { renditionName: name },
            positionSeconds: position,
          }
          return waitFor(() => expect(switches).toEqual([input]))
        }
        it.each([
          { change: 'adds', from: null, to: 7, row: 'English', name: 'English' },
          { change: 'changes', from: 7, to: 8, row: 'Deutsch', name: ' Deutsch ' },
          { change: 'removes', from: 7, to: null, row: 'French', name: 'fr' },
        ])(
          'shouldReplaceTheStreamAtThePlayheadWhenTheForcedImageChanges(audio switch: $change)',
          async ({ from, to, row, name }) => {
            const audioSelection = {
              English: englishChoice,
              fr: frenchChoice,
              [german.name]: germanChoice,
            }[name]
            const switches = playAfterSwitch({ stream, burnedIn: to, audioSelection })
            const { user, video } = await startOn({ burnedIn: from })
            hls.destroy.mockImplementationOnce(() => video.load())
            await pickAudio(user, row)
            await expectRenditionSwitch(switches, name)
            await showingVideo(stream.streamUrl)
            expect(video.currentTime).toBe(73.25)
            expect(video.paused).toBe(false)
            expect(screen.getByRole('button', { name: 'Subtitles: Off' })).toBeInTheDocument()
          },
        )
        function failGermanLoad(reason: string) {
          if (reason === 'playlist') failAudioPlaylist(4)
          if (reason === 'fragment') failAudioFragment(4)
        }
        const repeats = [false, true, 'Deutsch', copy.name, 'playlist', 'fragment']
        it.each([
          { track: encoded, repeat: false },
          ...repeats.map((repeat) => ({ track: commentary, repeat })),
        ])(
          'shouldKeepPlayingAndSaveOnceWhenTheForcedImageIsUnchanged($track.name, repeated $repeat)',
          async ({ track, repeat }) => {
            const audioSelection = track === encoded ? encodedChoice : commentaryChoice
            const { reply, switches } = holdAudioSwitch(() => playingWith({ audioSelection }))
            const { user, video, overrides } = await startSwitch({ switches, track })
            const hold = deferred()
            const cancel = typeof repeat === 'string'
            if (cancel) {
              usePlaybackClock()
              hls.audioSwitch =
                repeat === 'playlist' || repeat === 'fragment' ? 'loading' : 'delayed'
              await pickAudio(user, repeat === copy.name ? repeat : 'Deutsch')
              failGermanLoad(repeat)
            }
            if (repeat) await pickAudio(user, track.name)
            if (hls.audioSwitch === 'loading') act(() => hls.finishAudioSwitch(3))
            if (cancel) await serveStatus({ ...playingWith(), hold, start: true })
            await deliverAudioReply(reply)
            if (cancel) await passDeadline()
            hold.resolve()
            expect(hls.destroy).not.toHaveBeenCalled()
            await expectAudioLanguages(overrides, ['EN'])
            expect(switches).toHaveLength(1)
            expect(audioChip()).toHaveAccessibleName(`Audio: ${track.name}`)
            expect(hls.loadSource).toHaveBeenCalledTimes(1)
            expect(video.currentTime).toBe(73.25)
            expect(video.paused).toBe(false)
          },
        )
        it('shouldUseTheFilePositionWhenTheViewerChoosesTheCopyBesideItsRendition', async () => {
          const switches = playAfterSwitch({
            stream,
            from: SESSION.id,
            audioSelection: chosenAudio({ position: 3 }),
          })
          const { user } = await startOn()
          await pickAudio(user, copy.name)
          await showingVideo(stream.streamUrl)
          expect(switches).toEqual([{ ...atPlayhead, selection: { position: 3 } }])
        })
        it.each([
          { subtitles: 'English Forced · PGS', track: german, label: 'Deutsch', options: {} },
          { subtitles: 'Off', track: english, label: 'English', options: noImage },
        ])(
          'shouldKeepExplicitSubtitlesWhenSwitchingToAudioWithAnotherForcedImage($subtitles)',
          async ({ subtitles, track, label, options }) => {
            const off = subtitles === 'Off'
            const switches = playAfterSwitch({
              ...options,
              audioSelection: off ? englishChoice : germanChoice,
            })
            if (!off) serveSubtitleTrackSwitch([playingWith()])
            const { user } = await startOn({ ...options, mode: off ? 'OFF' : 'FORCED' })
            if (!off) await pickSubtitles(user, subtitles)
            const name = `Subtitles: ${subtitles}`
            await screen.findByRole('button', { name })
            await pickAudio(user, label)
            await expectRenditionSwitch(switches, track.name)
            await screen.findByRole('button', { name: `Audio: ${label}` })
            expect(subtitlesChip()).toHaveAccessibleName(name)
            expect(hls.loadSource).toHaveBeenCalledTimes(1)
          },
        )
        const unavailable = 'The playlist no longer offers that rendition.'
        it.each([
          {
            reason: 'default',
            audioSelection: {
              ...chosenAudio({ position: 4, renditionName: german.name }),
              chosenByViewer: false,
            },
          },
          {
            reason: 'different NAME',
            audioSelection: chosenAudio({ position: 4, renditionName: sameLabel.name }),
          },
          { reason: 'no audio', audioSelection: null },
        ])(
          'shouldRestoreEnglishWhenTheKeptStreamDoesNotConfirmGerman($reason)',
          async ({ audioSelection }) => {
            const switches = playAfterSwitch({ audioSelection })
            const { user, overrides } = await startSwitch({ switches })
            await screen.findByRole('button', { name: 'Audio: English' })
            expect(overrides).toEqual([])
            playAfterSwitch({
              audioSelection: chosenAudio({ position: 4, renditionName: german.name }),
            })
            await pickAudio(user, 'Deutsch')
            await expectAudioLanguages(overrides, ['DE'])
          },
        )
        it.each(['exact', 'short copy', 'label', 'refused'])(
          'shouldRequireTheConfirmedPlaylistNameOnThePlayingStreamWhenTheReplyArrivesLate($0)',
          async (match) => {
            const { reply, switches } = holdAudioSwitch(() =>
              match === 'refused' ? refuseAudio(unavailable) : networkFailure(),
            )
            const { overrides } = await startSwitch({ switches })
            const reads = vi.fn(networkFailure)
            server.use(graphql.query('PlaybackSession', reads))
            const audioSelection =
              match === 'label'
                ? chosenAudio({ position: 4, renditionName: sameLabel.name })
                : germanChoice
            const stream =
              match === 'short copy' ? { ...SESSION, mediaEndSeconds: REAL_END_SECONDS } : SESSION
            const { playbackSession } = playingWith({ audioSelection, stream })
            await publishPlayback(playbackSession)
            await publishPlayback(playbackSession)
            expect(overrides).toEqual([])
            await deliverAudioReply(reply, match !== 'refused')
            const confirmed = match === 'exact' || match === 'short copy'
            if (confirmed) await expectAudioLanguages(overrides, ['DE'])
            if (!confirmed) {
              await waitFor(() => expect(audioChip()).toHaveAccessibleName('Audio: English'))
              expect(overrides).toEqual([])
            }
            expect(reads).toHaveBeenCalledTimes(match === 'label' ? 1 : 0)
            expect(switches).toHaveLength(1)
            expect(hls.loadSource).toHaveBeenCalledOnce()
          },
        )
        it.each(
          [false, true].flatMap((replace) =>
            ['segment first', 'switch first', 'duplicate end'].map((order) => ({ order, replace })),
          ),
        )(
          'shouldConfirmTheNamedTrackDespiteEarlierAnswersDuringALostSwitch($order, replacement $replace)',
          async ({ order, replace }) => {
            const { reply, switches } = holdAudioSwitch(networkFailure)
            const burnedIn = replace ? null : 7
            const { overrides, video } = await startSwitch({ switches, burnedIn })
            const segment = deferred()
            const switched = deferred()
            const old = playingWith({
              audioSelection: englishChoice,
              stream: { ...SESSION, mediaEndSeconds: REAL_END_SECONDS },
              burnedIn,
            }).playbackSession
            const current = playingWith({
              audioSelection: germanChoice,
              stream: replace ? nextStream : SESSION,
              from: replace ? SESSION.id : undefined,
              burnedIn: replace ? 8 : 7,
            }).playbackSession
            const segmentFailed = order !== 'duplicate end'
            const reads = vi.fn(async (): Promise<Response> => {
              const beforeLoss = segmentFailed && reads.mock.calls.length === 1
              await (beforeLoss ? segment : switched).promise
              return HttpResponse.json({ data: { playbackSession: beforeLoss ? old : current } })
            })
            server.use(graphql.query('PlaybackSession', reads))
            if (segmentFailed) {
              answerTheNextSegmentWith503({ fatal: false })
              await waitFor(() => expect(reads).toHaveBeenCalledOnce())
            }
            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
            await deliverAudioReply(reply, true)
            await act(async () => vi.advanceTimersByTimeAsync(4_000))
            const count = segmentFailed ? 2 : 1
            expect(reads).toHaveBeenCalledTimes(count)
            if (!segmentFailed) {
              await publishPlayback(old)
              await publishPlayback(old)
            }
            if (order === 'segment first') await deliverTrackReply(segment, 'PlaybackSession')
            expect(overrides).toEqual([])
            await act(async () => switched.resolve())
            await act(async () => vi.advanceTimersByTimeAsync(1_000))
            if (order === 'switch first') await act(async () => segment.resolve())
            const loads = [[STREAM_URL]]
            if (replace) {
              expect(hls.loadSource).toHaveBeenLastCalledWith(nextStream.streamUrl)
              expect(overrides).toEqual([])
              loadFirstFrame(
                await attachAudio({ streamUrl: nextStream.streamUrl, audio: [german, french] }),
              )
              loads.push([nextStream.streamUrl])
            }
            await act(async () => vi.advanceTimersByTimeAsync(60_000))
            expect(overrides.map((o) => o.audioLanguage)).toEqual(['DE'])
            expect(audioChip()).toHaveAccessibleName('Audio: Deutsch')
            expect(video.paused).toBe(false)
            expect(screen.queryByRole('alert')).not.toBeInTheDocument()
            expect(reads).toHaveBeenCalledTimes(count)
            expect(hls.loadSource.mock.calls).toEqual(loads)
            expect(switches).toHaveLength(1)
          },
        )

        it('shouldUseTheEarlierSegmentDeadlineForALostSwitchWhenNeitherReadAnswers', async () => {
          const { reply, switches } = holdAudioSwitch(networkFailure)
          const { overrides, video } = await startSwitch({ switches })
          const hold = deferred()
          const reads = vi.fn(async (): Promise<Response> => {
            await hold.promise
            return HttpResponse.json({ data: { playbackSession: playingWith().playbackSession } })
          })
          server.use(graphql.query('PlaybackSession', reads))
          vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
          answerTheNextSegmentWith503({ fatal: false })
          await act(async () => vi.advanceTimersByTimeAsync(18_000))
          expect(reads).toHaveBeenCalledOnce()
          await deliverAudioReply(reply, true)
          await act(async () => vi.advanceTimersByTimeAsync(11_999))
          expect(reads).toHaveBeenCalledTimes(2)
          expectNoCaution(audioChip())
          await act(async () => vi.advanceTimersByTimeAsync(1))
          expectCaution(audioChip(), AUDIO_SWITCH_LOST)
          expect(audioChip()).toHaveAccessibleName('Audio: English')
          await act(async () => hold.resolve())
          await act(async () => vi.advanceTimersByTimeAsync(60_000))
          expect(overrides).toEqual([])
          expect(video.paused).toBe(false)
          expect(switches).toHaveLength(1)
          expect(reads).toHaveBeenCalledTimes(2)
          expect(hls.loadSource).toHaveBeenCalledOnce()
        })

        it('shouldReadAgainForALostSwitchAfterTheFailedSegmentReadFinished', async () => {
          const { user, overrides } = await startOn()
          const switches = serveAudioTrackSwitch({ answer: networkFailure })
          const reads = vi.fn((): Response => {
            const audioSelection = reads.mock.calls.length === 1 ? englishChoice : germanChoice
            const { playbackSession } = playingWith({ audioSelection })
            return HttpResponse.json({ data: { playbackSession } })
          })
          server.use(graphql.query('PlaybackSession', reads))
          const delivered = answerDelivered('PlaybackSession')
          answerTheNextSegmentWith503({ fatal: false })
          await act(() => delivered)
          expect(reads).toHaveBeenCalledOnce()
          await pickAudio(user, 'Deutsch')
          await expectRenditionSwitch(switches, german.name)
          await expectAudioLanguages(overrides, ['DE'])
          expect(reads).toHaveBeenCalledTimes(2)
          expect(hls.loadSource).toHaveBeenCalledOnce()
        })

        it('shouldReadOnceAfterALostReplyThenSaveOnlyWhenTheNamedTrackIsConfirmed', async () => {
          const { reply, switches } = holdAudioSwitch(networkFailure)
          const { overrides, unmount } = await startSwitch({ switches })
          const reads = vi.fn()
          server.use(
            graphql.query('PlaybackSession', () => {
              reads()
              return HttpResponse.json({ data: { playbackSession: playingWith().playbackSession } })
            }),
          )
          vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
          await deliverAudioReply(reply, true)
          await act(async () => vi.advanceTimersByTimeAsync(12_000))
          expect(reads).toHaveBeenCalledOnce()
          expect(overrides).toEqual([])
          const { playbackSession } = playingWith({ audioSelection: germanChoice })
          await publishPlayback(playbackSession)
          await publishPlayback(playbackSession)
          await act(async () => vi.advanceTimersByTimeAsync(8_000))
          expect(overrides.map((item) => item.audioLanguage)).toEqual(['DE'])
          expect(switches).toHaveLength(1)
          expect(hls.loadSource).toHaveBeenCalledOnce()
          unmount()
          await act(async () => vi.advanceTimersByTimeAsync(60_000))
          expect(reads).toHaveBeenCalledOnce()
        })
        it('shouldSaveTheCompletedRenditionWhenStatusConfirmsItAfterALostReply', async () => {
          const switches = serveAudioTrackSwitch({ answer: networkFailure })
          void serveStatus(
            playingWith({
              audioSelection: chosenAudio({ position: 4, renditionName: german.name }),
            }),
          )
          const { overrides } = await startSwitch({ switches })
          await expectAudioLanguages(overrides, ['DE'])
          expectNoCaution(audioChip())
          expect(hls.loadSource).toHaveBeenCalledTimes(1)
        })
        it('shouldNotSaveTheRequestedRenditionWhenPendingPlaybackReturnsToTheOriginalStream', async () => {
          const { user, overrides, video } = await startOn()
          const pending = replacementPlayback({ pending: true })
          serveAudioTrackSwitch({ answer: () => pending })
          await pickAudio(user, 'Deutsch')
          await waitFor(() => expect(hls.destroy).toHaveBeenCalledOnce())
          void serveStatus(playingWith({ audioSelection: englishChoice }))
          window.dispatchEvent(new Event('online'))
          await waitFor(() => expect(hls.loadSource).toHaveBeenCalledTimes(2))
          loadMetadata(video)
          offerHlsTracks({ audio: [english, french], audioTrack: 0 })
          loadFirstFrame(video)
          playAfterSwitch({ audioSelection: frenchChoice })
          await pickAudio(user, 'French')
          await expectAudioLanguages(overrides, ['FR'])
        })
        it.each([
          { rejected: stream.id, message: AUDIO_SWITCH_LOST },
          { rejected: SESSION.id, message: AUDIO_SWITCH_LOST },
          { rejected: 'rendition', message: unavailable },
          { rejected: 'empty payload', message: AUDIO_SWITCH_LOST },
        ])(
          'shouldRestoreTheEarlierAudioWhenTheReplyCannotConfirmThePick($rejected)',
          async ({ rejected, message }) => {
            function answer() {
              if (rejected === 'empty payload')
                return HttpResponse.json({ data: { switchPlaybackAudioTrack: null } })
              if (rejected === 'rendition')
                return { ...playingWith(), userErrors: refuseAudio(message).userErrors }
              const target = rejected === SESSION.id ? SESSION : stream
              const other = replacementPlayback({ stream: target })
              other.playbackSession.id = 'another-playback'
              return other
            }
            if (rejected === 'empty payload')
              server.use(graphql.query('PlaybackSession', () => HttpResponse.error()))
            const switches = serveAudioTrackSwitch({ answer })
            const { overrides } = await startSwitch({ switches })
            await waitFor(() => expectCaution(audioChip(), message))
            expect(audioChip()).toHaveAccessibleName('Audio: English')
            expect(hls.loadSource).toHaveBeenCalledTimes(1)
            expect(overrides).toEqual([])
          },
        )
        it('shouldKeepTheNewStreamWhenAnEarlierRenditionSwitchAnswersLate', async () => {
          const { reply, switches } = holdAudioSwitch(() => replacementPlayback({ stream }))
          await startSwitch({ switches })
          moveToAnotherStream(PLAYBACK_ID, {})
          await showingVideo(nextStream.streamUrl)
          await deliverAudioReply(reply)
          expect(hls.loadSource).toHaveBeenCalledTimes(2)
          expect(hls.loadSource).toHaveBeenLastCalledWith(nextStream.streamUrl)
        })
        it.each(['idle', 'same', 'replacement'])(
          'shouldReportTheNextChoiceAtItsOwnPlayheadWhenTheEarlierSwitchKeptTheStream($0)',
          async (status) => {
            const moved = status === 'replacement'
            const target = moved ? stream : SESSION
            const next = moved
              ? replacementPlayback()
              : playingWith({ audioSelection: encodedChoice })
            const { reply, switches } = delayedSwitches([
              playingWith({ audioSelection: commentaryChoice }),
              next,
            ])
            const { user, video } = await startSwitch({ switches, track: commentary })
            playheadAt(video, 91.75)
            await pickAudio(user, moved ? 'Deutsch' : encoded.name)
            const hold = deferred()
            const start = status !== 'idle'
            if (start) await serveStatus({ ...playingWith({ stream: target }), hold, start })
            await deliverAudioReply(reply)
            if (start) expect(switches).toHaveLength(1)
            await act(async () => hold.resolve())
            if (moved) {
              await attachAudio({ streamUrl: stream.streamUrl, audio: [commentary, german] })
              expect(switches).toHaveLength(1)
              loadFirstFrame(video)
              loadFirstFrame(
                await attachAudio({ streamUrl: nextStream.streamUrl, audio: [german] }),
              )
            }
            const at = { ...atPlayhead, streamSessionId: target.id, positionSeconds: 91.75 }
            const selection = { renditionName: moved ? german.name : encoded.name }
            await waitFor(() => expect(switches[1]).toEqual({ ...at, selection }))
            expect(switches).toHaveLength(2)
            expect(hls.loadSource).toHaveBeenCalledTimes(moved ? 3 : 1)
          },
        )
        it.each(['loading', 'delayed'] as const)(
          'shouldReportTheConfirmedPlayheadWhenTheRenditionFinishesSwitching($0)',
          async (timing) => {
            const switches = playAfterSwitch({ audioSelection: germanChoice })
            const { user, video, overrides } = await startOn()
            hls.audioSwitch = timing
            await pickAudio(user, 'Deutsch')
            act(() => hls.emit('hlsAudioTrackSwitched', { id: 4, attrs: { NAME: 'unrelated' } }))
            expect(switches).toEqual([])
            expect(overrides).toEqual([])
            playheadAt(video, 88.5)
            act(() => hls.finishAudioSwitch(4))
            await expectRenditionSwitch(switches, german.name, 88.5)
            await expectAudioLanguages(overrides, ['DE'])
          },
        )
        it.each(['playlist failure', 'timeout', 'ignored', 'unchanged'])(
          'shouldKeepThePlayingLanguageWhenTheRenditionDoesNotLoad($0)',
          async (reason) => {
            const loads = reason === 'playlist failure' || reason === 'timeout'
            const switches = playAfterSwitch(loads ? undefined : { stream, burnedIn: 8 })
            const { user, overrides } = await startOn()
            if (loads) hls.audioSwitch = 'loading'
            if (reason === 'timeout') usePlaybackClock()
            if (reason === 'ignored') hls.audioSwitch = 'delayed'
            await pickAudio(user, reason === 'unchanged' ? english.name : 'Deutsch')
            if (!loads) expect(audioChip()).toHaveAccessibleName('Audio: English')
            hls.audioSwitch = 'immediate'
            if (reason === 'playlist failure') failAudioPlaylist(4)
            if (reason === 'timeout') await passDeadline()
            expect(switches).toEqual([])
            expect(overrides).toEqual([])
            await screen.findByRole('button', { name: 'Audio: English' })
            expect(hls.audioTrack).toBe(0)
            expect(hls.loadSource).toHaveBeenCalledTimes(1)
          },
        )
        it('shouldNeverSendAnElementLabelAsAPlaylistNameWhenHlsIsNative', async () => {
          hls.supported = false
          serveImageTracks({ preferredImageTrack: 7 })
          const switches = playAfterSwitch()
          const overrides = serveOverrideStores()
          const player = <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />
          const { user } = renderWithProviders(player)
          giveElementTracks(renderedVideo(), {
            audio: [
              { label: 'Stereo', language: 'en', enabled: true },
              { label: 'Localized description', language: 'de', enabled: false },
            ],
          })
          const video = await nativeVideo()
          loadMetadata(video)
          loadFirstFrame(video)
          await pickAudio(user, 'Localized description')
          expect(overrides).toEqual([])
          expect(switches).toEqual([])
          expect(video).toHaveAttribute('src', STREAM_URL)
        })
        async function startNativeEpisode({
          audio,
          replacements,
        }: {
          audio: FakeAudioTrack[]
          replacements: (typeof copy)[]
        }) {
          hls.supported = false
          serveSubtitleMode('OFF')
          serveSession({ ...SESSION, replacementAudioTracks: replacements })
          const overrides = serveOverrideStores()
          const { user } = renderEpisode()
          const { audioTracks } = giveElementTracks(renderedVideo(), { audio })
          const video = await nativeVideo()
          loadMetadata(video)
          loadFirstFrame(video)
          playheadAt(video, atPlayhead.positionSeconds)
          function replaceAudio(tracks: FakeAudioTrack[]) {
            act(() => {
              Object.assign(audioTracks, { length: 0 })
              listTracks(audioTracks, tracks)
            })
          }
          return { user, video, overrides, replaceAudio }
        }
        it.each(
          ['first', 'late', 'lost', 'unchanged'].flatMap((order) =>
            ['read', 'push'].map((via) => ({ order, via })),
          ),
        )(
          'shouldKeepTheLastPlayingLanguageWhenNativeHlsChangesAudioBeforeAFileReply($order, $via)',
          async ({ order, via }) => {
            const { user, video, overrides, replaceAudio } = await startNativeEpisode({
              replacements: [copy],
              audio: [{ label: 'French', language: 'fr', enabled: true }],
            })
            const result = playingWith({
              ...noImage,
              stream,
              audioSelection: chosenAudio({ position: copy.position, renditionName: english.name }),
            })
            const lost = order === 'lost'
            const { reply, switches } = holdAudioSwitch(() => (lost ? networkFailure() : result))
            await pickAudio(user, copy.name)
            const request = { ...atPlayhead, selection: { position: 3 } }
            await waitFor(() => expect(switches).toEqual([request]))
            if (via === 'push') await publishPlayback(result.playbackSession)
            if (via === 'read') {
              void serveStatus(result)
              deliverTheNativeStream()
              Object.defineProperty(video, 'error', { configurable: true, value: { code: 4 } })
              fireEvent(video, new Event('error'))
            }
            await nativeVideo(stream.streamUrl)
            Object.defineProperty(video, 'error', { configurable: true, value: null })
            const local = [
              { label: 'English', language: 'en', enabled: true },
              { label: 'Localized description', language: 'de', enabled: false },
            ]
            replaceAudio(local)
            loadMetadata(video)
            loadFirstFrame(video)
            expect(audioChip()).toHaveAccessibleName('Audio: English')
            if (order === 'first') await deliverAudioReply(reply)
            const changed = order !== 'unchanged'
            const label = changed ? 'Localized description' : 'English'
            await pickAudio(user, label)
            const languages = order === 'first' ? ['EN', 'DE'] : ['DE']
            if (changed) await expectAudioLanguages(overrides, languages)
            if (order !== 'first') await deliverAudioReply(reply, lost)
            await user.click(audioChip())
            expect(switches).toEqual([request])
            expect(audioChip()).toHaveAccessibleName(`Audio: ${label}`)
            expect(local.map((track) => track.enabled)).toEqual([!changed, changed])
            await expectAudioLanguages(overrides, changed ? languages : ['EN'])
          },
        )

        function refuseAudio(message = CAPACITY_REFUSAL) {
          const userErrors = [
            {
              __typename: 'AudioRenditionNotFoundError' as const,
              message,
              inputPath: ['selection', 'renditionName'],
            },
          ]
          return { ...playingWith(noImage), userErrors }
        }
        const described = { ...copy, position: 5, name: 'Japanese Described', language: 'ja' }
        const twoFiles = { burnedIn: null, replacements: [copy, described] }
        const japanese = { name: 'Japanese', lang: 'ja' }
        const inEnglish = { stream, from: SESSION.id, replacements: [described] }
        const inJapanese = {
          stream: nextStream,
          from: stream.id,
          audioSelection: chosenAudio({ position: 5, renditionName: japanese.name }),
        }
        async function playEnglishBeforeReply({
          position = 3,
          lost = false,
          subtitlesOff = false,
        } = {}) {
          const file = { ...copy, position }
          const viewer = await startOn({
            ...noImage,
            replacements: [file, described],
            mode: subtitlesOff ? 'OFF' : 'FORCED',
          })
          const first = playingWith({
            ...inEnglish,
            burnedIn: subtitlesOff ? null : 7,
            audioSelection: chosenAudio({ position, renditionName: english.name }),
          })
          const { switches, reply } = holdAudioSwitch(() => (lost ? networkFailure() : first))
          await pickAudio(viewer.user, file.name)
          await waitFor(() =>
            expect(switches).toEqual([{ ...atPlayhead, selection: { position } }]),
          )
          await publishPlayback(first.playbackSession)
          loadFirstFrame(
            await attachAudio({ streamUrl: stream.streamUrl, audio: [english, german] }),
          )
          expect(viewer.overrides).toEqual([])
          return { ...viewer, answer: () => deliverAudioReply(reply, lost) }
        }
        it.each(
          [0, 3].flatMap((position) =>
            ['first', 'late', 'lost'].map((order) => ({ position, order })),
          ),
        )(
          'shouldStoreFileLanguagesInPlaybackOrderWhenStatusPlaysEnglishBeforeItsReply($position, $order)',
          async ({ order, position }) => {
            const { user, video, overrides, answer } = await playEnglishBeforeReply({
              position,
              lost: order === 'lost',
            })
            if (order === 'first') await answer()
            await expectAudioLanguages(overrides, order === 'first' ? ['EN'] : [])
            const second = playAfterSwitch(inJapanese)
            playheadAt(video, 85)
            await pickAudio(user, described.name)
            const request = {
              ...session,
              streamSessionId: stream.id,
              positionSeconds: 85,
              selection: { position: 5 },
            }
            await waitFor(() => expect(second).toEqual([request]))
            loadFirstFrame(
              await attachAudio({ streamUrl: nextStream.streamUrl, audio: [japanese, french] }),
            )
            const languages = order === 'first' ? ['EN', 'JA'] : ['JA']
            await expectAudioLanguages(overrides, languages)
            if (order !== 'first') await answer()
            await user.click(audioChip())
            expect(audioChip()).toHaveAccessibleName('Audio: Japanese')
            expect(overrides.map((o) => o.audioLanguage)).toEqual(languages)
          },
        )
        const germanResults = ['replacement', 'kept', 'refused', 'load failure'] as const
        it.each(germanResults.flatMap((result) => [false, true].map((lost) => ({ result, lost }))))(
          'shouldStoreTheLastPlayingAudioWhenARenditionFollowsARefusedFile($result, lost $lost)',
          async ({ result, lost }) => {
            const replacement = result === 'replacement'
            const { user, overrides, answer } = await playEnglishBeforeReply({
              position: 0,
              lost,
              subtitlesOff: !replacement,
            })
            const refusal = { playbackSession: null, userErrors: [CAPACITY_REFUSAL_ERROR] }
            const japanesePick = serveAudioTrackSwitch({ answer: () => refusal })
            await pickAudio(user, described.name)
            await waitFor(() => expectCaution(audioChip(), CAPACITY_REFUSAL))
            const at = { ...atPlayhead, streamSessionId: stream.id }
            const selected = playingWith({
              stream: replacement ? nextStream : stream,
              burnedIn: replacement ? 8 : null,
              audioSelection: germanChoice,
            })
            const germanPick = serveAudioTrackSwitch({
              answer: () => (result === 'refused' ? refusal : selected),
            })
            if (result === 'load failure') hls.audioSwitch = 'loading'
            await pickAudio(user, 'Deutsch')
            if (result === 'load failure') failAudioPlaylist(1)
            if (replacement)
              loadFirstFrame(
                await attachAudio({ streamUrl: nextStream.streamUrl, audio: [german, english] }),
              )
            const played = replacement || result === 'kept'
            const label = played ? 'Audio: Deutsch' : 'Audio: English'
            await waitFor(() => expect(audioChip()).toHaveAccessibleName(label))
            if (played) await expectAudioLanguages(overrides, ['DE'])
            if (!played) expect(overrides).toEqual([])
            await answer()
            await user.click(audioChip())
            expect(audioChip()).toHaveAccessibleName(label)
            expect(japanesePick).toEqual([{ ...at, selection: { position: 5 } }])
            const rendition = { ...at, selection: { renditionName: german.name } }
            expect(germanPick).toEqual(result === 'load failure' ? [] : [rendition])
            await expectAudioLanguages(overrides, played ? ['DE'] : ['EN'])
          },
        )

        it.each(['first', 'late', 'lost'])(
          'shouldStoreAudioInPlaybackOrderWhenGermanCancelsAQueuedFile($0)',
          async (order) => {
            const { user, overrides, answer } = await playEnglishBeforeReply({
              lost: order === 'lost',
            })
            if (order === 'first') await answer()
            await expectAudioLanguages(overrides, order === 'first' ? ['EN'] : [])
            const hold = deferred()
            const current = playingWith({
              ...inEnglish,
              audioSelection: chosenAudio({ position: 3, renditionName: english.name }),
            })
            await serveStatus({ ...current, hold, start: true })
            const next = playAfterSwitch({
              stream: nextStream,
              from: stream.id,
              burnedIn: 8,
              audioSelection: germanChoice,
            })
            await pickAudio(user, described.name)
            await pickAudio(user, 'Deutsch')
            expect(next).toEqual([])
            await act(async () => hold.resolve())
            loadFirstFrame(
              await attachAudio({ streamUrl: nextStream.streamUrl, audio: [german, english] }),
            )
            const languages = order === 'first' ? ['EN', 'DE'] : ['DE']
            await expectAudioLanguages(overrides, languages)
            if (order !== 'first') await answer()
            await user.click(audioChip())
            expect(audioChip()).toHaveAccessibleName('Audio: Deutsch')
            const selection = { renditionName: german.name }
            expect(next).toEqual([{ ...atPlayhead, streamSessionId: stream.id, selection }])
            expect(overrides.map((o) => o.audioLanguage)).toEqual(languages)
          },
        )
        it.each(['refused', 'cancelled'])(
          'shouldStoreEnglishWhenTheLaterFileChoiceNeverPlays($0)',
          async (outcome) => {
            const { user, overrides, answer } = await playEnglishBeforeReply()
            const next = serveAudioTrackSwitch({
              answer: () => ({ playbackSession: null, userErrors: [CAPACITY_REFUSAL_ERROR] }),
            })
            const hold = deferred()
            if (outcome === 'cancelled')
              await serveStatus({ ...playingWith(inEnglish), hold, start: true })
            await pickAudio(user, described.name)
            if (outcome === 'cancelled') await pickAudio(user, english.name)
            await act(async () => hold.resolve())
            if (outcome === 'refused')
              await waitFor(() => expectCaution(audioChip(), CAPACITY_REFUSAL))
            await answer()
            await expectAudioLanguages(overrides, ['EN'])
            expect(next).toHaveLength(outcome === 'refused' ? 1 : 0)
            expect(audioChip()).toHaveAccessibleName('Audio: English')
          },
        )
        it('shouldStoreThePlayingFileWhenTheLaterReplacementFailsBeforeItsFrame', async () => {
          const { user, overrides, answer } = await playEnglishBeforeReply()
          playAfterSwitch(inJapanese)
          await pickAudio(user, described.name)
          await attachedVideo(nextStream.streamUrl)
          const returned = replacementStream(3)
          const playback = playingWith({
            stream: returned,
            failure: CAPACITY_REFUSAL,
            audioSelection: encodedChoice,
          })
          await serveStatus({ ...playback, start: true })
          loadFirstFrame(
            await attachAudio({ streamUrl: returned.streamUrl, audio: [encoded, german] }),
          )
          await waitFor(() => expectCaution(audioChip(), CAPACITY_REFUSAL))
          expect(overrides).toEqual([])
          await answer()
          await expectAudioLanguages(overrides, ['EN'])
        })

        it.each(['retained', 'cleared', 'lost', 'refused', 'different NAME', 'default'])(
          'shouldRespectTheExplicitCommentaryChoiceAfterGermanFailed($0)',
          async (marker) => {
            const { user, overrides } = await startOn()
            const failure = 'Still playing English'
            const recovery = {
              stream: nextStream,
              failure,
              audioSelection: { ...englishChoice, chosenByViewer: false },
            }
            const first = playAfterSwitch({ stream, audioSelection: germanChoice, burnedIn: 8 })
            await pickAudio(user, 'Deutsch')
            await expectRenditionSwitch(first, german.name)
            await attachedVideo(stream.streamUrl)
            await serveStatus({ ...playingWith(recovery), start: true })
            loadFirstFrame(
              await attachAudio({
                streamUrl: nextStream.streamUrl,
                audio: [english, commentary, german],
              }),
            )
            await waitFor(() => expectCaution(audioChip(), failure))
            expect(overrides).toEqual([])
            const audioSelection =
              marker === 'different NAME'
                ? englishChoice
                : { ...commentaryChoice, chosenByViewer: marker !== 'default' }
            const kept = playingWith({
              stream: nextStream,
              failure: marker === 'cleared' ? undefined : failure,
              audioSelection,
            })
            const lost = marker === 'lost'
            if (lost) void serveStatus(kept)
            const { reply, switches } = holdAudioSwitch(() => {
              if (lost) return networkFailure()
              return marker === 'refused' ? { ...kept, userErrors: [CAPACITY_REFUSAL_ERROR] } : kept
            })
            await pickAudio(user, commentary.name)
            const selection = { renditionName: commentary.name }
            await waitFor(() =>
              expect(switches).toEqual([
                { ...atPlayhead, streamSessionId: nextStream.id, selection },
              ]),
            )
            await deliverAudioReply(reply, lost)
            const confirmed = lost || marker === 'retained' || marker === 'cleared'
            expect(hls.audioTrack).toBe(confirmed ? 1 : 0)
            expect(audioChip()).toHaveAccessibleName(
              confirmed ? 'Audio: English Commentary' : 'Audio: English',
            )
            await expectAudioLanguages(overrides, confirmed ? ['EN'] : [])
          },
        )

        it.each(['complete', 'loading'])(
          'shouldSendTheFilePickBeforeItsEndWhenFrenchIsRestoring($0)',
          async (timing) => {
            const { reply, switches } = holdAudioSwitch(() => ({
              playbackSession: null,
              userErrors: [CAPACITY_REFUSAL_ERROR],
            }))
            const { user, video, overrides } = await startOn(noImage)
            playheadAt(video, 594)
            await pickAudio(user, 'Deutsch')
            await expectRenditionSwitch(switches, german.name, 594)
            hls.audioSwitch = 'loading'
            await deliverAudioReply(reply)
            await waitFor(() => expect(hls.audioTrack).toBe(1))
            const next = holdAudioSwitch(() =>
              playingWith({
                stream,
                from: SESSION.id,
                audioSelection: chosenAudio({ position: 3 }),
              }),
            )
            playheadAt(video, 595)
            if (timing === 'complete') act(() => hls.finishAudioSwitch(1))
            await pickAudio(user, copy.name)
            const request = { ...session, positionSeconds: 595, selection: { position: 3 } }
            await waitFor(() => expect(next.switches).toEqual([request]))
            playheadAt(video, 602)
            if (timing === 'loading') act(() => hls.finishAudioSwitch(1))
            expect(overrides).toEqual([])
            await deliverAudioReply(next.reply)
            loadFirstFrame(await attachAudio({ streamUrl: stream.streamUrl, audio: [english] }))
            await expectAudioLanguages(overrides, ['EN'])
            expect(audioChip()).toHaveAccessibleName('Audio: English')
            expect(next.switches).toEqual([request])
          },
        )
        it('shouldReleaseTheFileRetryWhenRollbackStillWaitsForGerman', async () => {
          const { user, video, overrides } = await startOn(twoFiles)
          hls.audioSwitch = 'loading'
          await pickAudio(user, 'Deutsch')
          const refusal = holdAudioSwitch(() => ({
            playbackSession: null,
            userErrors: [CAPACITY_REFUSAL_ERROR],
          }))
          await pickAudio(user, described.name)
          await waitFor(() => expect(refusal.switches).toHaveLength(1))
          await deliverAudioReply(refusal.reply)
          await waitFor(() => expectCaution(audioChip(), CAPACITY_REFUSAL))
          const next = playAfterSwitch({
            stream,
            from: SESSION.id,
            audioSelection: chosenAudio({ position: 3 }),
          })
          playheadAt(video, 595)
          await pickAudio(user, copy.name)
          const request = { ...session, positionSeconds: 595, selection: { position: 3 } }
          await waitFor(() => expect(next).toEqual([request]))
          loadFirstFrame(await attachAudio({ streamUrl: stream.streamUrl, audio: [english] }))
          await expectAudioLanguages(overrides, ['EN'])
        })

        async function pauseBeforeGermanPlays() {
          const switches = playAfterSwitch({
            stream,
            burnedIn: 8,
            audioSelection: germanChoice,
            replacements: [described],
          })
          const viewer = await startOn()
          pressPause(viewer.video)
          await pickAudio(viewer.user, 'Deutsch')
          await attachAudio({ streamUrl: stream.streamUrl, audio: [german, english] })
          expect(viewer.video.paused).toBe(true)
          await expectRenditionSwitch(switches, german.name)
          return viewer
        }
        it.each(['frame', 'expired', 'cancelled'])(
          'shouldBoundTheWaitForAPausedReplacementWhenMetadataArrives($0)',
          async (outcome) => {
            usePlaybackClock()
            const { user, video, overrides, unmount } = await pauseBeforeGermanPlays()
            const next = playAfterSwitch(inJapanese)
            await pickAudio(user, described.name)
            expect(next).toEqual([])
            if (outcome === 'cancelled') unmount()
            if (outcome === 'frame') {
              loadFirstFrame(video)
              vi.useRealTimers()
            }
            if (outcome !== 'frame') await passDeadline()
            if (outcome === 'cancelled') {
              expect({ next, overrides }).toEqual({ next: [], overrides: [] })
              return
            }
            const request = {
              ...atPlayhead,
              streamSessionId: stream.id,
              selection: { position: 5 },
            }
            await waitFor(() => expect(next).toEqual([request]))
            await attachAudio({ streamUrl: nextStream.streamUrl, audio: [japanese] })
            const languages = outcome === 'frame' ? ['DE'] : []
            await expectAudioLanguages(overrides, languages)
            loadFirstFrame(video)
            await expectAudioLanguages(overrides, [...languages, 'JA'])
            expect(video.paused).toBe(true)
          },
        )
        it('shouldKeepThePausedStreamWithoutSavingGermanWhenItsFirstFrameIsLate', async () => {
          usePlaybackClock()
          const { user, video, overrides } = await pauseBeforeGermanPlays()
          await passDeadline()
          expect(hls.destroy).toHaveBeenCalledTimes(1)
          loadFirstFrame(video)
          expect(video.paused).toBe(true)
          playAfterSwitch({ stream, audioSelection: englishChoice })
          await pickAudio(user, english.name)
          await expectAudioLanguages(overrides, ['EN'])
          expect(hls.loadSource).toHaveBeenCalledTimes(2)
        })
        it('shouldGiveTheNewSourceItsOwnDeadlineWhenItTakesOverBeforeThePausedFrame', async () => {
          usePlaybackClock()
          const { user, video, overrides } = await pauseBeforeGermanPlays()
          const current = replacementStream(3)
          const next = playAfterSwitch({ ...inJapanese, from: current.id })
          await pickAudio(user, described.name)
          await act(async () => vi.advanceTimersByTimeAsync(20_000))
          const newSource = playingWith({
            stream: current,
            audioSelection: englishChoice,
            replacements: [described],
          })
          await serveStatus({ ...newSource, start: true })
          await attachAudio({ streamUrl: current.streamUrl, audio: [english] })
          await act(async () => vi.advanceTimersByTimeAsync(15_000))
          expect({ next, overrides }).toEqual({ next: [], overrides: [] })
          loadFirstFrame(video)
          vi.useRealTimers()
          const request = { ...atPlayhead, streamSessionId: current.id, selection: { position: 5 } }
          await waitFor(() => expect(next).toEqual([request]))
          loadFirstFrame(await attachAudio({ streamUrl: nextStream.streamUrl, audio: [japanese] }))
          await expectAudioLanguages(overrides, ['JA'])
        })

        it.each([
          { picks: ['German'], selected: 'German', languages: ['DE'] },
          { picks: ['French'], selected: 'French', languages: [] },
          { picks: [], selected: 'Japanese', languages: ['JA'] },
          { picks: ['German', described.name], selected: 'Japanese', languages: ['DE', 'JA'] },
        ])(
          'shouldHonorTheLastNativePickWhenTheFirstFileIsRefused($picks, $selected)',
          async ({ picks, selected, languages }) => {
            const local = [
              { label: 'French', language: 'fr', enabled: true },
              { label: 'German', language: 'de', enabled: false },
            ]
            const { user, video, overrides, replaceAudio } = await startNativeEpisode({
              audio: local,
              replacements: [copy, described],
            })
            const answers = [
              { playbackSession: null, userErrors: [CAPACITY_REFUSAL_ERROR] },
              playingWith({
                ...noImage,
                stream,
                from: SESSION.id,
                audioSelection: chosenAudio({ position: 5 }),
              }),
            ]
            const { reply, switches } = holdAudioSwitch(
              () => answers.shift() ?? expect.fail('Unexpected audio switch'),
            )
            await pickAudio(user, copy.name)
            const first = { ...atPlayhead, selection: { position: 3 } }
            await waitFor(() => expect(switches).toEqual([first]))
            await pickAudio(user, described.name)
            for (const pick of picks) await pickAudio(user, pick)
            expect(switches).toEqual([first])
            await deliverAudioReply(reply)
            const file = selected === 'Japanese'
            if (file) {
              await nativeVideo(stream.streamUrl)
              replaceAudio([{ label: selected, language: 'ja', enabled: true }])
              loadMetadata(video)
              loadFirstFrame(video)
            }
            await user.click(audioChip())
            const second = { ...atPlayhead, selection: { position: 5 } }
            expect(switches).toEqual(file ? [first, second] : [first])
            expect(audioChip()).toHaveAccessibleName(`Audio: ${selected}`)
            if (!file) expect(local.find((track) => track.enabled)?.label).toBe(selected)
            await expectAudioLanguages(overrides, languages)
          },
        )

        const refusedFile = { first: copy, earlier: 'both refused', languages: [] }
        it.each([
          { first: copy, last: described, earlier: 'refused', languages: ['JA'] },
          { first: copy, last: described, earlier: 'refused while loading', languages: ['JA'] },
          { first: described, last: copy, earlier: 'refused', languages: ['EN'] },
          { first: copy, last: described, earlier: 'accepted', languages: ['EN', 'JA'] },
          { first: copy, last: copy, earlier: 'accepted', languages: ['EN'] },
          { ...refusedFile, last: copy },
          { ...refusedFile, last: copy, earlier: 'both refused while loading' },
          { ...refusedFile, last: described },
        ])(
          'shouldKeepTheLastConfirmedAudioWhenGermanWaitsBetweenFilePicks($first.position then $last.position, $earlier)',
          async ({ first, last, earlier, languages }) => {
            const final = first === last ? stream : nextStream
            const accepted = earlier === 'accepted'
            const from = accepted ? stream.id : SESSION.id
            const burnedIn = last === copy ? 7 : null
            const refused = earlier.startsWith('both')
            const loading = earlier.endsWith('loading')
            const initialFile = {
              stream,
              from: SESSION.id,
              replacements: [described],
              audioSelection: chosenAudio({ position: first.position }),
            }
            const answers = [
              accepted ? playingWith(initialFile) : refuseAudio(),
              refused
                ? refuseAudio()
                : playingWith({
                    stream: final,
                    from,
                    burnedIn,
                    audioSelection: chosenAudio({ position: last.position }),
                  }),
            ]
            const { reply, switches } = delayedSwitches(answers)
            const { user, video, overrides } = await startOn(twoFiles)
            await pickAudio(user, first.name)
            await waitFor(() => expect(switches).toHaveLength(1))
            if (loading) hls.audioSwitch = 'loading'
            await pickAudio(user, 'Deutsch')
            await pickAudio(user, last.name)
            if (!refused) playheadAt(video, 82.5)
            reply.resolve()
            if (refused) await waitFor(() => expectCaution(audioChip(), CAPACITY_REFUSAL))
            if (refused && loading) {
              hls.audioSwitch = 'immediate'
              act(() => hls.finishAudioSwitch(4))
            }
            if (accepted) {
              await attachAudio({ streamUrl: stream.streamUrl, audio: [english, german] })
              expect(switches).toHaveLength(1)
              loadFirstFrame(video)
            }
            const row = last === copy ? english : { name: described.name, lang: 'ja' }
            if (!refused && first !== last) {
              const at = { ...atPlayhead, streamSessionId: from, positionSeconds: 82.5 }
              const next = { ...at, selection: { position: last.position } }
              await waitFor(() => expect(switches[1]).toEqual(next))
              await showingVideo(final.streamUrl)
              offerHlsTracks({ audio: [german, row], audioTrack: 1 })
            }
            const name = refused ? 'French' : row.name
            await waitFor(() => expect(audioChip()).toHaveAccessibleName(`Audio: ${name}`))
            await expectAudioLanguages(overrides, languages)
            const positions = first === last ? [3] : [first.position, last.position]
            expect(switches.map((input) => input.selection.position)).toEqual(positions)
            if (!refused) expectNoCaution(audioChip())
          },
        )
        it.each(['loading', 'delayed', 'fragment error'] as const)(
          'shouldKeepPlayingOnlyOnSuccessfulRollbackWhenGermanIsRefused($0)',
          async (timing) => {
            const { reply, switches } = holdAudioSwitch(refuseAudio)
            const { user, video, overrides } = await startSwitch({ switches, ...noImage })
            hls.audioSwitch = timing === 'delayed' ? timing : 'loading'
            reply.resolve()
            if (timing === 'fragment error') {
              await waitFor(() => expect(hls.audioTrack).toBe(1))
              failAudioFragment(1)
              expect(hls.audioTrack).not.toBe(4)
              expect(await screen.findByRole('alert')).toHaveTextContent("Playback couldn't start")
              expect(switches).toHaveLength(1)
              expect(overrides).toEqual([])
              return
            }
            await waitFor(() => expectCaution(audioChip(), CAPACITY_REFUSAL))
            await pickAudio(user, 'Deutsch')
            act(() => hls.finishAudioSwitch(1))
            expect(screen.queryByRole('button', { name: 'Retry playback' })).not.toBeInTheDocument()
            expect(audioChip()).toHaveAccessibleName('Audio: French')
            expectNoCaution(audioChip())
            expect(video.paused).toBe(false)
            expect(switches).toHaveLength(1)
            expect(overrides).toEqual([])
          },
        )
        type Held = { hold?: ReturnType<typeof deferred>; fail?: boolean; start?: boolean }
        type Status = ReturnType<typeof playingWith> & Held
        function serveStatus({ playbackSession, hold, fail, start }: Status) {
          const reading = deferred()
          const respond = async () => {
            reading.resolve()
            await hold?.promise
            return fail ? networkFailure() : HttpResponse.json({ data: { playbackSession } })
          }
          server.use(graphql.query('PlaybackSession', respond))
          if (start) answerTheNextSegmentWith503({ fatal: false })
          return reading.promise
        }
        async function pendingStatus(destroyed: number) {
          holdTheNextStreamPending(PLAYBACK_ID, {})
          answerTheNextSegmentWith503({ fatal: false })
          await waitFor(() => expect(hls.destroy).toHaveBeenCalledTimes(destroyed))
        }
        const attempt = playbackDecision({ streamSessionId: nextStream.id })
        const ready = playbackDecision({ streamSessionId: stream.id })
        const failure: DecisionReason[] = ['HARDWARE_ENCODER_FAILED']
        const history = [ready, { ...attempt, reasons: failure }]
        type Replacement = { stream?: StreamSessionFields; pending?: boolean; failed?: boolean }
        function replacementPlayback(options: Replacement = {}) {
          const { stream = nextStream, pending, failed } = options
          const failure = failed ? CAPACITY_REFUSAL : undefined
          const result = playingWith({
            stream,
            burnedIn: 8,
            failure,
            audioSelection: pending ? null : germanChoice,
          })
          if (!pending) return result
          const __typename = 'PendingPlaybackFormatAttempt' as const
          result.playbackSession.currentFormatAttempt = { __typename, streamSessionId: stream.id }
          return result
        }
        async function completeSoftwareHandover(status: Status, fail: boolean) {
          if (fail) await publishPlayback(status.playbackSession)
          if (
            status.playbackSession.currentFormatAttempt.__typename !==
            'PendingPlaybackFormatAttempt'
          )
            return
          await waitFor(() => expect(hls.destroy).toHaveBeenCalledTimes(2))
          await publishPlayback(software.playbackSession)
        }
        function announceSoftware(playing: Status, early: boolean) {
          if (early) return publishPlayback(playing.playbackSession)
          void serveStatus({ ...playing, start: true })
        }
        const timings = ['proven', 'pending reply'].flatMap((answer) => [
          { answer, status: 'detached', pick: 'before' },
          ...['before', 'after'].flatMap((pick) =>
            ['held', 'idle'].map((status) => ({ answer, pick, status })),
          ),
        ])
        const late = ['accepted', 'lost', 'ready reply'].flatMap((answer) =>
          ['held', 'detached'].map((status) => ({ answer, status, pick: 'before' })),
        )
        const recovery = { answer: 'pending reply', pick: 'recovered' }
        const failedReads = ['held', 'idle', 'detached'].map((status) => ({ ...recovery, status }))
        const software = playingWith({
          stream: nextStream,
          burnedIn: 8,
          replacements: [copy],
          audioSelection: germanChoice,
        })
        software.playbackSession.decisions = history
        it('shouldSendTheFilePickBeforeItsEndWhenEnglishIsStillLoadingOnSoftware', async () => {
          const audio = [german, french, english]
          const viewer = await recoverWhileChoosingGerman({ audio, original: true })
          const { user, video, overrides, reply } = viewer
          hls.audioSwitch = 'loading'
          await deliverAudioReply(reply)
          await waitFor(() => expect(hls.audioTrack).toBe(2))
          await serveStatus({ ...software, start: true })
          await attachAudio({
            streamUrl: nextStream.streamUrl,
            audio: audio.reverse(),
            audioTrack: 2,
          })
          loadFirstFrame(video)
          await waitFor(() => expect(hls.audioTrack).toBe(0))
          const final = replacementStream(3)
          const choices = playAfterSwitch({
            stream: final,
            from: nextStream.id,
            audioSelection: chosenAudio({ position: 3 }),
          })
          playheadAt(video, 595)
          await pickAudio(user, copy.name)
          const at = { ...session, streamSessionId: nextStream.id, positionSeconds: 595 }
          await waitFor(() => expect(choices).toEqual([{ ...at, selection: { position: 3 } }]))
          await expectAudioLanguages(overrides, ['DE'])
          loadFirstFrame(await attachAudio({ streamUrl: final.streamUrl, audio: [english] }))
          await expectAudioLanguages(overrides, ['DE', 'EN'])
          expect(choices).toHaveLength(1)
        })
        const file = { answer: 'proven', status: 'held', pick: 'file' }
        const orders = ['failed', 'failed pending', 'settled', 'settled pending']
        const picks = ['before', 'file', 'loading']
        const fileReads = ['early', 'early pending', 'healthy', 'healthy pending']
        const active = ['accepted', 'lost'].flatMap((answer) => [
          { answer, status: 'held', pick: 'original' },
          { answer, status: 'during', pick: 'original' },
          ...orders.flatMap((status) => picks.map((pick) => ({ answer, status, pick }))),
          ...fileReads.map((status) => ({ answer, status, pick: 'file' })),
        ])
        it.each([...timings, ...failedReads, ...late, file, ...active])(
          'shouldSendTheNextPickToSoftwareWhenHardwareAlreadyPlayedGerman($answer, $status, $pick)',
          async ({ answer, pick, status }) => {
            const early = status.startsWith('early')
            const fail = early || pick === 'recovered' || status.startsWith('failed')
            const pending = status.endsWith('pending')
            const settled = status.startsWith('settled')
            const audio = [german, french, english]
            const original = pick === 'original'
            const viewer = await recoverWhileChoosingGerman({ answer, audio, original })
            const { user, video, overrides, reply, switches } = viewer
            playheadAt(video, 75.5)
            const [en, fr] = [replacementStream(3), replacementStream(4)]
            function answerPick() {
              const id = choices.at(-1)?.streamSessionId
              if (id === nextStream.id)
                return playingWith({
                  stream: en,
                  from: id,
                  audioSelection: pick === 'file' ? chosenAudio({ position: 3 }) : englishChoice,
                })
              return id === en.id
                ? playingWith({ stream: fr, burnedIn: null, audioSelection: frenchChoice })
                : software
            }
            const choices: Switches = serveAudioTrackSwitch({ answer: answerPick })
            const row = pick === 'file' ? copy.name : english.name
            if (original || pick === 'loading') hls.audioSwitch = 'loading'
            if (settled || status === 'during') await deliverAudioReply(reply, answer === 'lost')
            if (settled) await expectAudioLanguages(overrides, ['DE'])
            if (!settled && picks.includes(pick)) await pickAudio(user, row)
            if (status === 'detached') await pendingStatus(2)
            const hold = deferred()
            const statusReply = pending ? replacementPlayback({ pending }) : software
            const start = status !== 'idle' && status !== 'detached'
            if (status === 'during') await waitFor(() => expect(hls.audioTrack).toBe(2))
            const read = serveStatus({ ...statusReply, hold, fail, start })
            if (status === 'detached') window.dispatchEvent(new Event('online'))
            if (status !== 'idle') await read
            if (early) await act(async () => hold.resolve())
            if (!settled && status !== 'during') await deliverAudioReply(reply, answer === 'lost')
            if (['accepted', 'lost'].includes(answer)) await expectAudioLanguages(overrides, ['DE'])
            if (settled || pick === 'after') await pickAudio(user, row)
            expect(choices).toEqual([])
            await read
            if (!early) await act(async () => hold.resolve())
            hls.audioSwitch = 'immediate'
            await completeSoftwareHandover(statusReply, fail)
            await attachAudio({
              streamUrl: nextStream.streamUrl,
              audio: [...audio].reverse(),
              audioTrack: 2,
            })
            expect(choices).toEqual([])
            loadFirstFrame(video)
            if (pick === 'recovered') await pickAudio(user, english.name)
            loadFirstFrame(await attachAudio({ streamUrl: en.streamUrl, audio, audioTrack: 2 }))
            expect(audioChip()).toHaveAccessibleName('Audio: English')
            expect(subtitlesChip()).toHaveAccessibleName('Subtitles: Off')
            expect(video.currentTime).toBe(75.5)
            await pickAudio(user, 'French')
            loadFirstFrame(await attachAudio({ streamUrl: fr.streamUrl, audio, audioTrack: 1 }))
            await expectAudioLanguages(overrides, ['DE', 'EN', 'FR'])
            const at = { playbackSessionId: PLAYBACK_ID, positionSeconds: 75.5 }
            const next = pick === 'file' ? { selection: { position: 3 } } : englishSelector
            expect([...switches, ...choices]).toEqual([
              { ...atPlayhead, selection: { renditionName: german.name } },
              { ...at, streamSessionId: nextStream.id, ...next },
              { ...at, streamSessionId: en.id, selection: { renditionName: french.name } },
            ])
            const loads = [SESSION, stream, nextStream, en, fr].map((s) => [s.streamUrl])
            expect(hls.loadSource.mock.calls).toEqual(loads)
          },
        )
        it.each(['cancel', 'playlist', 'fragment', 'reselect', 'delayed', 'return'])(
          'shouldKeepTheLastRenditionWhenAFilePickIsCancelledDuringAStatusRead($0)',
          async (timing) => {
            const cancel = timing !== 'reselect' && timing !== 'delayed'
            const { user, video, overrides } = await startOn(noImage)
            const switches = playAfterSwitch(
              cancel
                ? { ...noImage, audioSelection: englishChoice }
                : { stream, burnedIn: 8, audioSelection: germanChoice },
            )
            const hold = deferred()
            if (cancel) usePlaybackClock()
            await serveStatus({ ...playingWith(noImage), hold, start: true })
            if (timing === 'delayed') hls.audioSwitch = 'delayed'
            if (timing === 'return') hls.audioSwitch = 'loading'
            if (!cancel || timing === 'return') await pickAudio(user, 'Deutsch')
            await pickAudio(user, copy.name)
            if (timing === 'delayed') act(() => hls.finishAudioSwitch(4))
            if (timing === 'return') failAudioPlaylist(4)
            const returning = timing === 'cancel' || timing === 'return'
            if (cancel) hls.audioSwitch = returning ? 'immediate' : 'loading'
            await pickAudio(user, returning ? 'French' : 'Deutsch')
            if (cancel) {
              hls.audioSwitch = 'immediate'
              failGermanLoad(timing)
              await passDeadline()
            }
            expect(hls.destroy).not.toHaveBeenCalled()
            if (cancel) expect(hls.audioTrack).toBe(1)
            expect(video.paused).toBe(false)
            expect({ switches, overrides }).toEqual({ switches: [], overrides: [] })
            playheadAt(video, 75.5)
            hold.resolve()
            if (cancel) await pickAudio(user, english.name)
            await expectRenditionSwitch(switches, cancel ? english.name : german.name, 75.5)
            if (!cancel)
              loadFirstFrame(await attachAudio({ streamUrl: stream.streamUrl, audio: [german] }))
            await expectAudioLanguages(overrides, [cancel ? 'EN' : 'DE'])
            expect(audioChip()).toHaveAccessibleName(cancel ? 'Audio: English' : 'Audio: Deutsch')
          },
        )
        it.each(['proven', 'accepted'])(
          'shouldDropTheQueuedFileWhenSoftwareStatusTimesOut($0)',
          async (answer) => {
            const pick = await recoverWhileChoosingGerman({ answer })
            playheadAt(pick.video, 75.5)
            const choices = serveAudioTrackSwitch({ answer: () => software })
            await pickAudio(pick.user, copy.name)
            const hold = deferred()
            usePlaybackClock()
            const start = answer === 'accepted'
            const reading = serveStatus({ ...software, fail: true, hold, start })
            await deliverAudioReply(pick.reply)
            await reading
            hold.resolve()
            await passDeadline()
            expect(choices).toEqual([])
            expect(hls.loadSource).toHaveBeenCalledTimes(2)
            expect(await screen.findByRole('alert')).toHaveTextContent("Playback couldn't start")
            await expectAudioLanguages(pick.overrides, ['DE'])
          },
        )
        const pendingFrame = { path: 'pending software', frame: 'German', expected: ['EN'] }
        const confirmed = ['DE', 'EN']
        const unverified = ['different NAME', 'failed'].map((path) => ({ path, expected: ['EN'] }))
        const plays = (path: string) => ({ path, expected: confirmed })
        const onSoftware = ['before frame', 'after frame', 'pending software'].map(plays)
        const onHardware = ['before frame', 'after frame', 'different NAME'].map(plays)
        const after = { path: 'after frame', expected: ['EN'] }
        it.each<{ path: string; frame?: string; answer?: string; expected: string[] }>([
          ...['ready reply', 'pending reply'].flatMap((answer) => [
            { ...pendingFrame, answer, expected: confirmed },
            { path: 'wrong reason', answer, expected: ['EN'] },
            { ...plays('before recovery'), frame: 'German', answer },
            { ...pendingFrame, answer, frame: 'failed' },
            { ...pendingFrame, answer, frame: 'no NAME' },
          ]),
          ...['refused', 'unrelated', 'foreign', 'nonadjacent', 'missing', 'pending missing'].map(
            (answer) => ({ ...pendingFrame, answer }),
          ),
          { ...pendingFrame, answer: 'proven', expected: confirmed },
          { ...pendingFrame, answer: 'pending reply', expected: [], path: 'cancel pending' },
          ...['unchanged order', 'reordered', 'refused French'].map(plays),
          ...unverified,
          ...['refused', 'unrelated'].flatMap((answer) => [
            { ...after, answer },
            { ...after, frame: 'German', answer },
          ]),
          ...['accepted', 'lost', 'ready reply', 'pending reply'].flatMap((answer) => [
            ...[...onSoftware, ...unverified].map((test) => ({ ...test, answer })),
            ...onHardware.map((test) => ({ ...test, answer, frame: 'German' })),
            ...['another NAME', 'no NAME', 'failed'].map((frame) => ({ ...after, frame, answer })),
          ]),
          { path: 'cancelled', answer: 'accepted', expected: [] },
        ])(
          'shouldSaveTheRenditionThatPlaysWhenSoftwareContinues($path, $answer, hardware $frame)',
          async ({ path, frame, answer, expected }) => {
            const first = frame === 'another NAME' ? sameLabel : german
            const hardwareTrack = frame === 'no NAME' ? { ...first, attrs: {} } : first
            const track = path === 'different NAME' ? sameLabel : german
            const hardware = { audio: [hardwareTrack, french, english], failed: frame === 'failed' }
            const pick = { answer, replyFirst: !answer, beforeFrame: true, ...hardware }
            const { user, video, overrides, reply, unmount } =
              await recoverWhileChoosingGerman(pick)
            if (frame) loadFirstFrame(video)
            const pending = path === 'pending software' || path === 'cancel pending'
            const early = pending || path === 'before recovery'
            if (frame && early) playheadAt(video, 75.5)
            const playing = replacementPlayback({ failed: path === 'failed' })
            const { playbackSession } = playing
            if (answer?.endsWith('reply') || (early && !answer?.includes('missing')))
              playbackSession.decisions = path === 'wrong reason' ? [ready, attempt] : history
            if (answer === 'nonadjacent') playbackSession.decisions = [ready, other, history[1]]
            const release = () => deliverAudioReply(reply, answer === 'lost')
            if (pending) await pendingStatus(2)
            if (early) await release()
            if (pending) await expectAudioLanguages(overrides, answer === 'proven' ? ['DE'] : [])
            if (path === 'cancel pending') {
              unmount()
              expect(hls.loadSource).toHaveBeenCalledTimes(2)
              return
            }
            await announceSoftware(playing, early)
            const audio =
              answer || path === 'reordered' ? [english, french, track] : [track, french, english]
            await attachAudio({
              streamUrl: nextStream.streamUrl,
              audio,
              audioTrack: audio.indexOf(track),
            })
            const before = path === 'before frame'
            if (!early) expect(overrides).toEqual([])
            if (before) await release()
            if (path === 'refused French') {
              const { userErrors } = refuseAudio()
              serveAudioTrackSwitch({ answer: () => ({ ...playing, userErrors }) })
              await pickAudio(user, 'French')
            }
            if (!frame) expect(overrides).toEqual([])
            loadFirstFrame(video)
            if (path === 'cancelled') {
              unmount()
              await act(async () => reply.resolve())
              expect(overrides).toEqual([])
              return
            }
            if (answer && !early && !before) await release()
            expect(hls.loadSource).toHaveBeenCalledTimes(3)
            expect(hls.loadSource).toHaveBeenLastCalledWith(nextStream.streamUrl)
            if (path === 'refused French' || path === 'failed')
              await waitFor(() => expectCaution(audioChip(), CAPACITY_REFUSAL))
            expect(audioChip()).toHaveAccessibleName('Audio: Deutsch')
            expect(subtitlesChip()).toHaveAccessibleName('Subtitles: Off')
            expect(video.currentTime).toBe(frame && early ? 75.5 : 73.25)
            await returnToEnglish(user)
            await expectAudioLanguages(overrides, expected)
          },
        )
        async function returnToEnglish(user: UserEvent) {
          const next = replacementStream(3)
          playAfterSwitch({ stream: next, audioSelection: englishChoice })
          await pickAudio(user, english.name)
          loadFirstFrame(await attachAudio({ streamUrl: next.streamUrl, audio: [english, german] }))
        }
        const continuation = { ...ready, reasons: failure }
        const fallback = [attempt, continuation]
        const [initial, other] = switchDecisions({ from: SESSION.id, to: 'other' })
        const withoutSamples: DecisionReason[] = ['COPIED_AUDIO_WITHOUT_SAMPLES']
        const recovered = { ...attempt, reasons: withoutSamples }
        const discarded = { ...attempt, reasons: ['COPY_FAILED'] as DecisionReason[] }
        it.each([
          'delayed',
          'lost',
          'refused',
          'default',
          'other track',
          'still offered',
          'no audio',
        ])('shouldConfirmAnExplicitFileAtZeroWhenStatusPlaysBeforeTheReply($0)', async (answer) => {
          const file = { ...copy, position: 0 }
          const { user, video, overrides } = await startOn({ replacements: [file] })
          const explicit = chosenAudio({ position: 0, renditionName: encoded.name })
          const result = playingWith({
            stream: nextStream,
            replacements: answer === 'still offered' ? [file] : [],
            audioSelection:
              answer === 'no audio'
                ? null
                : {
                    ...explicit,
                    position: answer === 'other track' ? 3 : 0,
                    chosenByViewer: answer !== 'default',
                  },
          })
          const lost = answer === 'lost'
          const { switches, reply } = holdAudioSwitch(() => {
            if (lost) return HttpResponse.error()
            if (answer === 'refused') return refuseAudio()
            return result
          })
          await pickAudio(user, file.name)
          await waitFor(() =>
            expect(switches).toEqual([{ ...atPlayhead, selection: { position: 0 } }]),
          )
          await publishPlayback(result.playbackSession)
          await attachAudio({ streamUrl: nextStream.streamUrl, audio: [encoded, german] })
          expect(overrides).toEqual([])
          loadFirstFrame(video)
          await deliverAudioReply(reply, lost)
          expect(hls.loadSource).toHaveBeenCalledTimes(2)
          playAfterSwitch({
            stream: nextStream,
            audioSelection: chosenAudio({ position: 4, renditionName: german.name }),
          })
          await pickAudio(user, 'Deutsch')
          const saved = lost || answer === 'delayed'
          await expectAudioLanguages(overrides, saved ? ['EN', 'DE'] : ['DE'])
        })
        const paths = [
          { path: 'discarded copy', decisions: [initial, discarded], english: true },
          { path: 'discarded stale copy', decisions: [initial, discarded] },
          { path: 'unrecorded encode', decisions: [initial, recovered], english: true },
          { path: 'pending encode', decisions: [initial, recovered], english: true, pending: true },
          { path: 'missing samples', decisions: [initial, ready, recovered], english: true },
          { path: 'no file step', decisions: [initial, recovered] },
          { path: 'same choice', decisions: [initial, history[1]] },
          { path: 'file', decisions: [initial, attempt], english: true },
          { path: 'file then fallback', decisions: [initial, ...history], english: true },
          { path: 'other stream', decisions: [other, ...history] },
          { path: 'missing', decisions: [] },
        ]
        it.each(paths.flatMap((row) => [true, false].map((lost) => ({ ...row, lost }))))(
          'shouldOnlySaveThePlayingFileWhenTheDefaultChanges($path lost $lost)',
          async ({ decisions, english: switched, lost, pending }) => {
            const late = { ...copy, name: 'English Original', mediaEndSeconds: 607.5 }
            const hardware = { burnedIn: 8, replacements: [late] }
            const { user, video, overrides } = await startOn(hardware)
            const alternate = { ...german, name: 'German commentary' }
            offerHlsTracks({ audio: [alternate, german], audioTrack: 0 })
            const kept = playAfterSwitch({
              ...hardware,
              audioSelection: chosenAudio({ position: 4, renditionName: german.name }),
            })
            await pickAudio(user, 'Deutsch')
            await expectRenditionSwitch(kept, german.name)
            await expectAudioLanguages(overrides, ['DE'])
            const result = playingWith({
              stream: nextStream,
              burnedIn: switched ? 7 : 8,
              audioSelection: switched
                ? chosenAudio({ position: 3 })
                : chosenAudio({ position: 4, renditionName: german.name }),
            })
            result.playbackSession.decisions = decisions
            void serveStatus(result)
            const first = pending ? replacementPlayback({ pending }) : result
            if (pending && lost)
              server.use(
                graphql.query(
                  'PlaybackSession',
                  answerWith({ playbackSession: first.playbackSession }),
                  { once: true },
                ),
              )
            const answer = () => (lost ? HttpResponse.error() : first)
            const choices = serveAudioTrackSwitch({ answer })
            playheadAt(video, 75.5)
            await pickAudio(user, late.name)
            if (pending) {
              await waitFor(() => expect(hls.destroy).toHaveBeenCalledOnce())
              await publishPlayback(result.playbackSession)
            }
            const audio = [english, german, french]
            await attachAudio({
              streamUrl: nextStream.streamUrl,
              audio,
              audioTrack: switched ? 0 : 1,
            })
            const choice = { ...atPlayhead, positionSeconds: 75.5, selection: { position: 3 } }
            expect(choices).toEqual([choice])
            expect(overrides).toHaveLength(1)
            loadFirstFrame(video)
            expect(hls.loadSource.mock.calls).toEqual([[SESSION.streamUrl], [nextStream.streamUrl]])
            expect(audioChip()).toHaveAccessibleName(switched ? 'Audio: English' : 'Audio: Deutsch')
            const fr = replacementStream(3)
            playAfterSwitch({ stream: fr, burnedIn: null, audioSelection: frenchChoice })
            await pickAudio(user, 'French')
            loadFirstFrame(await attachAudio({ streamUrl: fr.streamUrl, audio, audioTrack: 2 }))
            await expectAudioLanguages(overrides, switched ? ['DE', 'EN', 'FR'] : ['DE', 'FR'])
          },
        )
        const withGerman = (path: string) => [path, fallback, confirmed] as const
        const onlyEnglish = (path: string) => [path, fallback, ['EN']] as const
        it.each([
          ...['ready', 'pending', 'pending reply', 'ready reply'].map(withGerman),
          onlyEnglish('stale pending'),
          ...['empty payload', 'network failure'].map(withGerman),
          ['wrong reason', [attempt, { ...ready, reasons: ['VIDEO_CODEC_UNKNOWN'] }], ['EN']],
          ['no reason', [attempt, ready], ['EN']],
          ['historical failure', [{ ...attempt, reasons: failure }, ready], ['EN']],
          ['unrelated', [other, continuation], ['EN']],
          ['wrong software', [attempt, { ...other, reasons: failure }], ['EN']],
          ['nonadjacent', [attempt, other, continuation], ['EN']],
          ...['different NAME', 'failed', 'refused', 'different playback'].map(onlyEnglish),
        ] as const)(
          'shouldSaveOnlyVerifiedAudioWhenSoftwareIsTheFirstReplacement(%s)',
          async (path, decisions, expected) => {
            const { reply, switches } = holdAudioSwitch(() => {
              if (path === 'empty payload') return { playbackSession: null, userErrors: [] }
              if (path === 'network failure') return HttpResponse.error()
              if (path === 'stale pending')
                return replacementPlayback({ stream: SESSION, pending: true })
              if (path.endsWith('reply'))
                return replacementPlayback({ stream, pending: path === 'pending reply' })
              if (path === 'refused') return refuseAudio()
              return replacementPlayback()
            })
            const { user, overrides } = await startSwitch({ switches })
            if (path === 'pending') await pendingStatus(1)
            const { playbackSession } = replacementPlayback({ stream, failed: path === 'failed' })
            if (path === 'different playback') playbackSession.id = 'other-playback'
            const status = { playbackSession: { ...playbackSession, decisions } }
            server.use(graphql.query('PlaybackSession', answerWith(status)))
            const foreign = path === 'different playback' && answerDelivered('PlaybackSession')
            if (path === 'pending') await publishPlayback(status.playbackSession)
            if (path !== 'pending') answerTheNextSegmentWith503({ fatal: false })
            if (foreign) {
              await act(() => foreign)
              expect(hls.destroy).not.toHaveBeenCalled()
              expect(hls.loadSource).toHaveBeenCalledExactlyOnceWith(STREAM_URL)
              // Only the foreign playback named a continuation. Ours must prove it independently.
              await publishPlayback({
                ...playbackSession,
                id: PLAYBACK_ID,
                decisions: [attempt, ready],
              })
            }
            const audio = [english, path === 'different NAME' ? sameLabel : german]
            loadFirstFrame(await attachAudio({ streamUrl: stream.streamUrl, audio, audioTrack: 1 }))
            expect(overrides).toEqual([])
            await deliverAudioReply(reply, path === 'network failure')
            if (expected[0] === 'DE') await expectAudioLanguages(overrides, ['DE'])
            expect(hls.loadSource).toHaveBeenCalledTimes(2)
            expect(hls.loadSource).toHaveBeenLastCalledWith(stream.streamUrl)
            await returnToEnglish(user)
            await expectAudioLanguages(overrides, [...expected])
          },
        )
        it('shouldUseTheReadyAudioReplyWhenTheEventAlreadyNamedThatPendingStream', async () => {
          const { reply, switches } = holdAudioSwitch(() => replacementPlayback())
          const { overrides } = await startSwitch({ switches })
          const reads = vi.fn(networkFailure)
          server.use(graphql.query('PlaybackSession', reads))
          await publishPlayback(replacementPlayback({ pending: true }).playbackSession)
          await deliverAudioReply(reply)
          expect(hls.loadSource).toHaveBeenLastCalledWith(nextStream.streamUrl)
          const video = await attachAudio({
            streamUrl: nextStream.streamUrl,
            audio: [german, french],
          })
          expect(overrides).toEqual([])
          loadFirstFrame(video)
          await expectAudioLanguages(overrides, ['DE'])
          await publishPlayback(replacementPlayback().playbackSession)
          expect(switches).toHaveLength(1)
          expect(reads).not.toHaveBeenCalled()
          expect(hls.loadSource).toHaveBeenCalledTimes(2)
          await expectAudioLanguages(overrides, ['DE'])
        })
        it.each(['healthy', 'before', 'after'])(
          'shouldSaveGermanOnceWhenStatusIsPending(read failure $0 reply)',
          async (order) => {
            const replacement = replacementPlayback()
            const { reply, switches } = holdAudioSwitch(() => replacement)
            const { overrides } = await startSwitch({ switches, ...noImage })
            await pendingStatus(1)
            const hold = deferred()
            if (order !== 'healthy') {
              const read = serveStatus({ ...replacement, hold, fail: true })
              window.dispatchEvent(new Event('online'))
              await read
            }
            if (order !== 'before') await deliverAudioReply(reply)
            await act(async () => hold.resolve())
            if (order === 'before') await deliverAudioReply(reply)
            await publishPlayback(replacement.playbackSession)
            const video = await attachAudio({
              streamUrl: nextStream.streamUrl,
              audio: [german, french],
            })
            expect(overrides).toEqual([])
            loadFirstFrame(video)
            await expectAudioLanguages(overrides, ['DE'])
            expect(hls.loadSource).toHaveBeenCalledTimes(2)
          },
        )
        async function recoverWhileChoosingGerman({
          answer = 'accepted',
          original = false,
          beforeFrame = false,
          replyFirst = false,
          playsGerman = true,
          failed = false,
          audio = [german, french],
        } = {}) {
          const status = replyFirst && !beforeFrame && answer !== 'lost' ? deferred() : undefined
          const failure = failed ? CAPACITY_REFUSAL : undefined
          const burnedIn = playsGerman ? 8 : null
          const replacement = playingWith({
            stream,
            burnedIn,
            failure,
            replacements: [copy],
            audioSelection: playsGerman ? germanChoice : frenchChoice,
          })
          const { reply, switches } = holdAudioSwitch(() => {
            if (answer === 'superseded') return replacementPlayback()
            if (answer === 'failed before the first frame') return replacementPlayback({ stream })
            if (answer === 'lost') return HttpResponse.error()
            if (answer === 'refused') return refuseAudio()
            if (answer === 'unrelated') return playingWith({ stream: replacementStream(4) })
            if (answer === 'accepted') return replacement
            const pending = answer === 'pending reply' || answer === 'pending missing'
            const result = replacementPlayback({ pending })
            if (answer === 'proven') result.playbackSession.decisions = history
            if (answer === 'foreign') result.playbackSession.id = 'foreign'
            return result
          })
          const { user, overrides, unmount } = await startSwitch({ switches, ...noImage })
          if (original) await pickAudio(user, english.name)
          if (answer === 'superseded') {
            moveToAnotherStream(PLAYBACK_ID, {}, nextStream)
            await attachedVideo(nextStream.streamUrl)
          }
          const start = !replyFirst || !!status
          const reading = serveStatus({ ...replacement, hold: status, start })
          if (status) await reading
          if (replyFirst) reply.resolve()
          const video = await attachedVideo(stream.streamUrl)
          status?.resolve()
          loadMetadata(video)
          offerHlsTracks({ audio, audioTrack: playsGerman ? 0 : 1 })
          expect(overrides).toEqual([])
          if (!beforeFrame) loadFirstFrame(video)
          function queueRefusedPick(row: string) {
            const { userErrors } = refuseAudio()
            serveAudioTrackSwitch({ answer: () => ({ ...replacement, userErrors }) })
            return pickAudio(user, row)
          }
          return { reply, user, video, overrides, queueRefusedPick, unmount, switches }
        }
        it.each([
          { answer: 'accepted', germanPlayed: true },
          { answer: 'lost', germanPlayed: true },
          { answer: 'accepted', germanPlayed: true, queued: 'French' },
          { answer: 'lost', germanPlayed: true, queued: 'French' },
          { answer: 'accepted', germanPlayed: true, replyFirst: true },
          { answer: 'lost', germanPlayed: true, replyFirst: true },
          { answer: 'accepted', germanPlayed: true, queued: 'reselect' },
          { answer: 'lost', germanPlayed: true, queued: 'reselect' },
          { answer: 'refused', caution: CAPACITY_REFUSAL },
          { answer: 'unrelated' },
          { answer: 'superseded' },
          { answer: 'failed before the first frame', caution: CAPACITY_REFUSAL },
          { answer: 'lost', caution: AUDIO_SWITCH_LOST },
          { answer: 'lost', caution: AUDIO_SWITCH_LOST, replyFirst: true },
          { answer: 'accepted', playing: french },
          { answer: 'accepted', playing: sameLabel },
          { answer: 'accepted', playing: french, queued: 'English' },
          { answer: 'accepted', playing: french, queued: 'English', replyFirst: true },
          { answer: 'accepted', playing: sameLabel, queued: 'English', replyFirst: true },
        ])(
          'shouldSaveOnlyTheRecoveredLanguageWhenChoosingGerman($answer, German played $germanPlayed, $playing.name, queued $queued, reply first $replyFirst)',
          async ({ answer, germanPlayed = false, playing, queued, replyFirst, caution }) => {
            const failed = answer === 'failed before the first frame'
            const audio = playing && [german, playing, english]
            const pick = { answer, replyFirst, playsGerman: germanPlayed, failed, audio }
            const viewer = await recoverWhileChoosingGerman(pick)
            const { user, video, overrides, reply, queueRefusedPick } = viewer
            const switches = playAfterSwitch({ stream: nextStream })
            if (queued === 'reselect') {
              await pickAudio(user, copy.name)
              await pickAudio(user, 'Deutsch')
            }
            const refused = queued && queued !== 'reselect'
            if (refused) await queueRefusedPick(queued)
            if (!replyFirst) await deliverAudioReply(reply, answer === 'lost')
            const warning = refused ? CAPACITY_REFUSAL : caution
            if (warning) await waitFor(() => expectCaution(audioChip(), warning))
            await expectAudioLanguages(overrides, germanPlayed ? ['DE'] : [])
            if (germanPlayed && !warning) expectNoCaution(audioChip())
            const label = germanPlayed || playing === sameLabel ? 'Deutsch' : 'French'
            expect(video.currentTime).toBe(73.25)
            expect(audioChip()).toHaveAccessibleName(`Audio: ${label}`)
            expect(switches).toEqual([])
            expect(hls.loadSource).toHaveBeenCalledTimes(answer === 'superseded' ? 3 : 2)
          },
        )
        it.each(['repeat', 'repeat kept', 'playing', 'loading', 'kept'])(
          'shouldRestoreFrenchWhenAFileChoiceFollowingGermanDoesNotReplaceTheStream($0)',
          async (timing) => {
            const repeat = timing === 'repeat' || timing === 'repeat kept'
            const kept = timing === 'kept' || timing === 'repeat kept'
            const first = holdAudioSwitch(refuseAudio)
            const { user, overrides } = await startOn(noImage)
            if (timing === 'loading') hls.audioSwitch = 'loading'
            await pickAudio(user, 'Deutsch')
            if (timing !== 'loading') await expectRenditionSwitch(first.switches, german.name)
            const file = holdAudioSwitch(() => (kept ? playingWith(noImage) : refuseAudio()))
            await pickAudio(user, copy.name)
            hls.audioSwitch = 'immediate'
            if (timing === 'loading') act(() => hls.finishAudioSwitch(4))
            first.reply.resolve()
            await waitFor(() => expect(file.switches[0]?.selection.position).toBe(3))
            if (repeat) await pickAudio(user, 'Deutsch')
            await deliverAudioReply(file.reply)
            expect(await screen.findByRole('button', { name: 'Audio: French' })).toBeInTheDocument()
            if (!repeat && !kept) expectCaution(audioChip(), CAPACITY_REFUSAL)
            expect(file.switches).toHaveLength(1)
            expect(hls.audioTrack).toBe(1)
            expect(overrides).toEqual([])
          },
        )
        it.each([
          { row: 'Deutsch', failure: 'refusal', repeat: true },
          { row: 'Deutsch', failure: 'refusal', repeat: 'after a file pick' },
          { row: 'Deutsch', failure: 'recovery', repeat: true },
          { row: 'Deutsch', failure: 'recovery', repeat: false },
          { row: copy.name, failure: 'recovery', repeat: false },
        ])(
          'shouldWarnAndKeepFrenchWhenAnAudioSwitchFails($row $failure repeated $repeat)',
          async ({ row, failure, repeat }) => {
            const recover = () => playingWith({ stream, burnedIn: row === copy.name ? 7 : 8 })
            const answer = failure === 'refusal' ? refuseAudio : recover
            const { reply: first, switches } = holdAudioSwitch(answer)
            const { user, overrides } = await startOn(noImage)
            await pickAudio(user, row)
            await waitFor(() => expect(switches).toHaveLength(1))
            if (repeat === 'after a file pick') await pickAudio(user, copy.name)
            if (repeat) await pickAudio(user, row)
            first.resolve()
            if (failure === 'recovery') {
              await attachedVideo(stream.streamUrl)
              expect(overrides).toEqual([])
              moveToAnotherStream(PLAYBACK_ID, {
                trackSwitchFailure: { track: 'AUDIO', message: CAPACITY_REFUSAL },
              })
              await showingVideo(nextStream.streamUrl)
              offerHlsTracks({ audio: [german, french], audioTrack: 1 })
            }
            await waitFor(() => expectCaution(audioChip(), CAPACITY_REFUSAL))
            expect(audioChip()).toHaveAccessibleName('Audio: French')
            expect(switches).toHaveLength(1)
            expect(overrides).toEqual([])
          },
        )
        it('shouldKeepTheExplicitTextWhenTheViewerPicksAssBeforeTheAudioPlaylistArrives', async () => {
          const url = '/api/stream/sess-1/subtitles/3/original'
          const originalDocument = { format: 'ASS' as const, url }
          const stream = { ...SESSION, subtitleTracks: [{ ...TEXT_TRACKS[1], originalDocument }] }
          serveImageTracks({ firstStream: stream })
          const subtitles = serveSubtitleTrackSwitch([drawing(stream)])
          const switches = playAfterSwitch({ stream, audioSelection: englishChoice })
          const { layer, drawn } = fakeSubtitleLayer()
          server.use(http.get(url, () => HttpResponse.text('French dialogue')))
          const props = { playbackPlatform: withoutDecodingInfo, mediaFileId: 'abcd' }
          const { user } = renderWithProviders(<Player {...props} subtitleLayer={layer} />)
          await playingAt(73.25)
          await pickSubtitles(user, 'Français')
          await waitFor(() => expect(drawn).toHaveLength(1))
          offerHlsTracks({ audio: [french, english], audioTrack: 0, subtitles: RENDITIONS })
          await pickAudio(user, english.name)
          await expectRenditionSwitch(switches, english.name)
          expect(subtitles.map((input) => input.subtitleTrackPosition)).toEqual([3])
          expect(drawn).toHaveLength(1)
          expect(screen.getByRole('button', { name: 'Subtitles: Français' })).toBeInTheDocument()
          expect(hls.loadSource).toHaveBeenCalledTimes(1)
        })
        const germanPicks = ['loading', 'file', 'held', 'delayed', 'retry']
        it.each([
          ...germanPicks.map((intervening) => ({ row: 'Deutsch', intervening })),
          { row: 'French', intervening: 'failed twice' },
          { row: 'French', intervening: 'another load' },
          { row: 'French', intervening: 'file' },
          { row: english.name, intervening: 'none' },
        ])(
          'shouldKeepTheExplicitTextAndFinalAudioWhenASubtitleSwitchWaits($row, $intervening)',
          async ({ row, intervening }) => {
            const reply = deferred()
            const unchanged = playingWith(noImage)
            const text = serveSubtitleTrackSwitch([unchanged], reply.promise)
            const switches = playAfterSwitch({
              ...noImage,
              audioSelection: row === english.name ? englishChoice : germanChoice,
            })
            const { user, video, overrides } = await startOn(noImage)
            await pickSubtitles(user, 'Français')
            const held = ['held', 'delayed', 'retry'].includes(intervening)
            const retry = ['retry', 'failed twice', 'another load'].includes(intervening)
            const hold = deferred()
            if (held) await serveStatus({ ...unchanged, start: true, hold })
            if (intervening === 'delayed') hls.audioSwitch = 'delayed'
            if (retry) hls.audioSwitch = 'loading'
            if (retry || row === 'Deutsch') await pickAudio(user, 'Deutsch')
            if (intervening === 'loading') hls.audioSwitch = 'loading'
            if (intervening !== 'none')
              await pickAudio(user, intervening === 'loading' ? english.name : copy.name)
            if (held) await deliverTrackReply(reply, 'SwitchPlaybackSubtitleTrack')
            if (intervening === 'delayed') act(() => hls.finishAudioSwitch(4))
            if (retry) failAudioPlaylist(4)
            if (intervening === 'another load') await pickAudio(user, english.name)
            await pickAudio(user, retry ? 'Deutsch' : row)
            if (retry) hls.audioSwitch = 'immediate'
            if (retry && !held) failAudioFragment(4)
            expect(text.map((input) => input.subtitleTrackPosition)).toEqual([3])
            expect(switches).toEqual([])
            if (!held) await deliverTrackReply(reply, 'SwitchPlaybackSubtitleTrack')
            if (held) playheadAt(video, 75.5)
            if (intervening === 'retry') {
              await deliverTrackReply(hold, 'PlaybackSession')
              expect(switches).toEqual([])
              act(() => hls.finishAudioSwitch(4))
            } else hold.resolve()
            expect(audioChip()).toHaveAccessibleName(`Audio: ${row}`)
            expect(subtitlesChip()).toHaveAccessibleName('Subtitles: Français')
            expect(hls.loadSource).toHaveBeenCalledTimes(1)
            if (row === 'French') expect(overrides.some((o) => o.audioLanguage)).toBe(false)
            if (row === 'French') return expect(switches).toEqual([])
            const track = row === english.name ? english : german
            await expectRenditionSwitch(switches, track.name, held ? 75.5 : 73.25)
            const language = track.lang.toUpperCase()
            await waitFor(() => expect(overrides.at(-1)?.audioLanguage).toBe(language))
            expect(overrides.filter((input) => input.audioLanguage)).toHaveLength(1)
            expect(switches).toHaveLength(1)
          },
        )
        it.each([
          { track: copy, selector: { selection: { position: copy.position } } },
          { track: english, selector: englishSelector },
          { track: english, selector: englishSelector, fragmentFails: true },
        ])(
          'shouldKeepFrenchWhenARefusalPrecedesAnotherFailure($track.name, fragment $fragmentFails)',
          async ({ track, selector, fragmentFails }) => {
            const { reply, switches } = holdAudioSwitch(() => refuseAudio('No encoder'))
            const { user, overrides } = await startOn(noImage)
            await pickAudio(user, track.name)
            await waitFor(() => expect(switches).toEqual([{ ...atPlayhead, ...selector }]))
            if (fragmentFails) hls.audioSwitch = 'loading'
            await pickAudio(user, 'Deutsch')
            await deliverAudioReply(reply)
            if (fragmentFails) {
              hls.audioSwitch = 'immediate'
              failAudioFragment(4)
            }
            await screen.findByRole('button', { name: 'Audio: French' })
            expect(switches).toHaveLength(fragmentFails ? 1 : 2)
            expect(overrides).toEqual([])
            if (fragmentFails) return
            await waitFor(() => expectCaution(audioChip(), 'No encoder'))
            expect(switches[1]?.selection.renditionName).toBe(german.name)
          },
        )
        function delayedSwitches(answers: ReturnType<Answer>[]) {
          return holdAudioSwitch(() => answers.shift() ?? expect.fail('Unexpected audio switch'))
        }
        it('shouldIgnoreTheOldRefusalWhenTheViewerReturnsToTheSameNameAfterAnotherPick', async () => {
          const answers = [
            refuseAudio('First pick refused'),
            playingWith({ ...noImage, audioSelection: englishChoice }),
          ]
          const { reply: first, switches } = delayedSwitches(answers)
          const { user, overrides } = await startSwitch({ switches, track: english, ...noImage })
          await pickAudio(user, 'Deutsch')
          await pickAudio(user, english.name)
          first.resolve()
          await waitFor(() => expect(switches).toHaveLength(2))
          expect(switches.map((input) => input.selection.renditionName)).toEqual([
            'English',
            'English',
          ])
          await expectAudioLanguages(overrides, ['EN'])
          expect(audioChip()).toHaveAccessibleName('Audio: English')
          expectNoCaution(audioChip())
        })
        it.each(['Off', 'Français'])(
          'shouldSendTheSubtitlePickInOrderWhenCommentaryIsPending($0)',
          async (row) => {
            const off = row === 'Off'
            const answers = [
              playingWith({ audioSelection: commentaryChoice }),
              replacementPlayback({ stream }),
            ]
            const { reply, switches } = delayedSwitches(answers)
            const text = off ? playingWith() : playingWith({ stream: nextStream, burnedIn: null })
            const subtitles = serveSubtitleTrackSwitch([text])
            const { user, video } = await startSwitch({ switches, track: commentary })
            if (off) await pickSubtitles(user, row)
            await pickAudio(user, 'Deutsch')
            if (!off) await pickSubtitles(user, row)
            reply.resolve()
            await attachedVideo(stream.streamUrl)
            loadMetadata(video)
            if (!off) expect(subtitles).toEqual([])
            loadFirstFrame(video)
            if (!off) await showingVideo(nextStream.streamUrl)
            const names = switches.map((request) => request.selection.renditionName)
            expect(names).toEqual([commentary.name, german.name])
            const streamSessionId = off ? SESSION.id : stream.id
            const expected = { streamSessionId, subtitleTrackPosition: off ? null : 3 }
            expect(subtitles).toEqual([expect.objectContaining(expected)])
          },
        )
        const networkError = { type: 'networkError', fatal: false }
        function failAudioFragment(level: number) {
          const frag = { type: 'audio', level }
          act(() => hls.reportError({ ...networkError, details: 'fragLoadError', frag }))
        }
        function failAudioPlaylist(id: number) {
          const context = { type: 'audioTrack', id }
          act(() => hls.reportError({ ...networkError, details: 'audioTrackLoadError', context }))
        }
        it.each([
          { pick: english.name, available: true, reselect: 'loading' },
          { pick: english.name, available: true, reselect: 'delayed' },
          { pick: copy.name, available: true, reselect: 'file' },
          { pick: english.name, available: true, selector: englishSelector },
          { pick: english.name, available: true, timing: 'loading', selector: englishSelector },
          { pick: english.name, available: true, timing: 'failed' },
          { pick: english.name, available: true, timing: 'failed on replacement' },
          { pick: english.name, available: false },
          {
            pick: copy.name,
            available: true,
            selector: { selection: { position: copy.position } },
          },
          { pick: copy.name, available: false },
        ])(
          'shouldRevalidateTheLatestAudioPickWhenARenditionReplacesTheStream($pick available $available $timing reselect after $reselect)',
          async ({ pick, available, selector, timing, reselect }) => {
            const answers = [
              playingWith({
                stream,
                burnedIn: 8,
                replacements: available ? [copy] : [],
                audioSelection: germanChoice,
              }),
              playingWith({
                stream: nextStream,
                from: stream.id,
                audioSelection: pick === copy.name ? chosenAudio({ position: 3 }) : englishChoice,
              }),
            ]
            const { reply: first, switches } = delayedSwitches(answers)
            const burnedIn = reselect ? null : 7
            const { user, overrides } = await startSwitch({ switches, burnedIn })
            if (timing || reselect === 'loading') hls.audioSwitch = 'loading'
            if (reselect === 'delayed') hls.audioSwitch = 'delayed'
            await pickAudio(user, pick)
            if (reselect) {
              await pickAudio(user, 'Deutsch')
              hls.audioSwitch = 'immediate'
            }
            if (timing === 'failed') failAudioPlaylist(0)
            first.resolve()
            const audio = reselect ? [german] : [german, encoded, commentary]
            if (available) audio.push(english)
            const video = await attachAudio({ streamUrl: stream.streamUrl, audio })
            if (!reselect) playheadAt(video, 84.5)
            expect(switches).toHaveLength(1)
            loadFirstFrame(video)
            await waitFor(() => expect(overrides[0]?.audioLanguage).toBe('DE'))
            if (timing === 'failed on replacement') {
              await waitFor(() => expect(hls.audioTrack).toBe(3))
              hls.audioSwitch = 'immediate'
              failAudioPlaylist(3)
              await waitFor(() => expect(hls.audioTrack).toBe(0))
              expect(overrides.map((input) => input.audioLanguage)).toEqual(['DE'])
            }
            if (reselect) {
              await expectAudioLanguages(overrides, ['DE'])
              expectNoCaution(audioChip())
            }
            if (!selector) {
              expect(switches).toHaveLength(1)
              expect(hls.loadSource).toHaveBeenCalledTimes(2)
              expect(audioChip()).toHaveAccessibleName('Audio: Deutsch')
              return
            }
            if (timing === 'loading') {
              await waitFor(() => expect(hls.audioTrack).toBe(3))
              expect(switches).toHaveLength(1)
              playheadAt(video, 87.5)
              act(() => hls.finishAudioSwitch(3))
            }
            const positionSeconds = timing ? 87.5 : 84.5
            const next = { ...atPlayhead, streamSessionId: stream.id, ...selector, positionSeconds }
            await waitFor(() => expect(switches[1]).toEqual(next))
            const tracks = { audio: [german, english], audioTrack: 1 }
            loadFirstFrame(await attachAudio({ streamUrl: nextStream.streamUrl, ...tracks }))
            expect(audioChip()).toHaveAccessibleName('Audio: English')
            await expectAudioLanguages(overrides, ['DE', 'EN'])
          },
        )
        it('shouldWaitForTheFirstFrameWhenTheViewerPicksARenditionOnTheNewStream', async () => {
          const switches = playAfterSwitch({ stream, burnedIn: 8, audioSelection: germanChoice })
          const { user } = await startOn()
          await pickAudio(user, 'Deutsch')
          const video = await attachAudio({
            streamUrl: stream.streamUrl,
            audio: [german, commentary],
          })
          await pickAudio(user, commentary.name)
          expect(switches).toHaveLength(1)
          loadFirstFrame(video)
          await waitFor(() => expect(switches).toHaveLength(2))
          const next = { streamSessionId: stream.id, selection: { renditionName: commentary.name } }
          expect(switches[1]).toMatchObject(next)
        })
        it.each(['reply', 'status', 'recovered'])(
          'shouldFollowTheReplacementWhenGermanIsRequested($0)',
          async (source) => {
            const { user, overrides } = await startOn()
            const failed = source !== 'recovered'
            const recovery = failed
              ? playingWith({ stream, failure: 'Still playing English' })
              : replacementPlayback({ stream })
            const answer = source === 'reply' ? () => recovery : networkFailure
            serveAudioTrackSwitch({ answer })
            void serveStatus(recovery)
            await pickAudio(user, 'Deutsch')
            const video = await showingVideo(stream.streamUrl)
            expect(video.currentTime).toBe(73.25)
            expect(hls.loadSource).toHaveBeenCalledTimes(2)
            if (!failed) return expectNoCaution(audioChip())
            await waitFor(() => expectCaution(audioChip(), 'Still playing English'))
            expect(overrides).toEqual([])
          },
        )
      })

      it('shouldSwitchAwayFromTheForcedImageTrackThatThePlaybackSessionBurnsInWhenTheViewerPicksARendition', async () => {
        serveImageTracks({ preferredImageTrack: 7 })
        const switches = serveSubtitleTrackSwitch([drawing(replacementStream(1))])
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        await playingAt(42)
        offerHlsTracks({ subtitles: RENDITIONS })
        expect(await screen.findByRole('button', { name: 'Subtitles: Off' })).toBeInTheDocument()

        await drawnFrom(user, 'Français', replacementStream(1))

        expect(switches.map(({ subtitleTrackPosition }) => subtitleTrackPosition)).toEqual([3])
        await waitFor(() => expect(hls.subtitleTrack).toBe(1))
        expect(screen.getByRole('button', { name: 'Subtitles: Français' })).toBeInTheDocument()
      })

      it('shouldKeepOffMarkedWhenTheViewerPicksOffAndTheServerKeepsBurningInTheForcedImageTrack', async () => {
        serveImageTracks({ preferredImageTrack: 7 })
        const switches = serveSubtitleTrackSwitch([drawing(burningIn(7, SESSION))])
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        await playingAt(42)
        expect(await screen.findByRole('button', { name: 'Subtitles: Off' })).toBeInTheDocument()

        await pickSubtitles(user, 'Off')

        await waitFor(() => expect(switches).toHaveLength(1))
        // A bounded settle before asserting that the kept stream session leaves Off marked.
        await new Promise((resolve) => setTimeout(resolve, 50))
        expect(switches[0]?.subtitleTrackPosition).toBeNull()
        expect(screen.getByRole('button', { name: 'Subtitles: Off' })).toBeInTheDocument()
        expect(hls.loadSource).toHaveBeenCalledTimes(1)
      })

      it('shouldKeepOffMarkedWhenThePlaybackSessionAfterAQualityChangeBurnsInTheForcedImageTrack', async () => {
        const creations = serveImageTracks({ preferredImageTrack: 7 })
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        await playingAt(42)

        await pickQuality(user, '720p')

        await attachedVideo(choiceStreamUrl(2))
        expect(creations.map(({ subtitleTrackPosition }) => subtitleTrackPosition)).toEqual([
          undefined,
          undefined,
        ])
        expect(await screen.findByRole('button', { name: 'Subtitles: Off' })).toBeInTheDocument()
      })

      // The server starts a stream session on the earlier choice when the one it started for an
      // image track fails before its first media segment.
      it('shouldMarkWhatTheRestoredStreamSessionPlaysWhenTheImageTracksStreamSessionFailsBeforeItsFirstSegment', async () => {
        serveImageTracks()
        serveSubtitleTrackSwitch([drawing(burningIn(4, replacementStream(1)))])
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        await playingAt(42)
        await pickSubtitles(user, 'English · PGS')
        loadMetadata(await attachedVideo(replacementStream(1).streamUrl))
        const restored = {
          ...replacementStream(2),
          startingSubtitleRendition: { name: 'Français', language: 'fr' },
        }
        server.use(
          graphql.query('PlaybackSession', () =>
            HttpResponse.json({ data: { playbackSession: drawing(restored).playbackSession } }),
          ),
        )

        answerTheNextSegmentWith503({ fatal: true })

        loadMetadata(await attachedVideo(restored.streamUrl))
        offerHlsTracks({ subtitles: RENDITIONS })
        expect(
          await screen.findByRole('button', { name: 'Subtitles: Français' }),
        ).toBeInTheDocument()
        expect(hls.subtitleTrack).toBe(1)
      })

      it('shouldNameThePickedRenditionsTrackWhenTheViewerLeavesAnImageTrackThatTheServerBurnsIn', async () => {
        server.use(
          graphql.mutation('CreatePlaybackSession', () =>
            HttpResponse.json({ data: { createPlaybackSession: drawing(burningIn(4, SESSION)) } }),
          ),
        )
        recordTimelineReports()
        const switches = serveSubtitleTrackSwitch([
          drawing({
            ...replacementStream(1),
            startingSubtitleRendition: { name: 'Français', language: 'fr' },
          }),
        ])
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        await playingAt(42)
        offerHlsTracks({ subtitles: RENDITIONS })

        await drawnFrom(user, 'Français', replacementStream(1))

        expect(switches).toEqual([
          {
            playbackSessionId: PLAYBACK_ID,
            streamSessionId: SESSION.id,
            subtitleTrackPosition: 3,
            positionSeconds: 42,
          },
        ])
        await waitFor(() => expect(hls.subtitleTrack).toBe(1))
        expect(screen.getByRole('button', { name: 'Subtitles: Français' })).toBeInTheDocument()
      })

      it('shouldReplaceTheStreamSessionWhereTheViewerWatchesWhenTheViewerPicksAnImageTrack', async () => {
        serveImageTracks()
        const switches = serveSubtitleTrackSwitch([drawing(burningIn(5, replacementStream(1)))])
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        await playingAt(42)
        offerHlsTracks({ subtitles: RENDITIONS, subtitleTrack: 0 })

        const video = await drawnFrom(user, 'English · PGS 2', replacementStream(1))

        expect(switches).toEqual([
          {
            playbackSessionId: PLAYBACK_ID,
            streamSessionId: SESSION.id,
            subtitleTrackPosition: 5,
            positionSeconds: 42,
          },
        ])
        expect(video.currentTime).toBe(42)
        expect(video.paused).toBe(false)
        expect(hls.subtitleTrack).toBe(-1)
        expect(await subtitleRows(user)).toEqual([
          ['Off', 'false'],
          ['English', 'false'],
          ['Français', 'false'],
          ['English · PGS', 'false'],
          ['English · PGS 2', 'true'],
          ['Français · VobSub', 'false'],
          ['English Forced · PGS', 'false'],
        ])
      })

      it('shouldStoreTheImageTracksLanguageWhenTheViewerPicksIt', async () => {
        serveImageTracks()
        serveSubtitleTrackSwitch([drawing(burningIn(6, replacementStream(1)))])
        const overrides = serveOverrideStores()
        const { user } = renderEpisode()
        await playingAt(42)

        await drawnFrom(user, 'Français · VobSub', replacementStream(1))

        await waitFor(() => expect(overrides).toEqual([FRENCH_OVERRIDE]))
      })

      it('shouldReplaceTheStreamSessionWithOneThatDrawsNoTrackWhenTheViewerPicksOffAfterAnImageTrack', async () => {
        serveImageTracks()
        const switches = serveSubtitleTrackSwitch([
          drawing(burningIn(4, replacementStream(1))),
          drawing(replacementStream(2)),
        ])
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        await playingAt(42)
        const video = await drawnFrom(user, 'English · PGS', replacementStream(1))
        playheadAt(video, 50)

        await pickSubtitles(user, 'Off')

        await attachedVideo(replacementStream(2).streamUrl)
        expect(switches.slice(1)).toEqual([
          {
            playbackSessionId: PLAYBACK_ID,
            streamSessionId: replacementStream(1).id,
            subtitleTrackPosition: null,
            positionSeconds: 50,
          },
        ])
        expect(screen.getByRole('button', { name: 'Subtitles: Off' })).toBeInTheDocument()
      })

      it('shouldShowThePickedRenditionOfAStreamSessionThatDrawsNoTrackWhenTheViewerLeavesAnImageTrack', async () => {
        serveImageTracks()
        const switches = serveSubtitleTrackSwitch([
          drawing(burningIn(4, replacementStream(1))),
          drawing(replacementStream(2)),
        ])
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        await playingAt(42)
        await drawnFrom(user, 'English · PGS', replacementStream(1))

        await drawnFrom(user, 'Français', replacementStream(2))

        expect(switches.map(({ subtitleTrackPosition }) => subtitleTrackPosition)).toEqual([4, 3])
        await waitFor(() => expect(hls.subtitleTrack).toBe(1))
        expect(screen.getByRole('button', { name: 'Subtitles: Français' })).toBeInTheDocument()
      })

      it('shouldTurnTheImageTrackOffInItsStreamSessionWhenTheViewerPicksOffWhileTheSwitchToItIsPending', async () => {
        serveImageTracks()
        const answered = deferred()
        const switches = serveSubtitleTrackSwitch(
          [drawing(burningIn(4, replacementStream(1))), drawing(replacementStream(2))],
          answered.promise,
        )
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        await playingAt(42)
        await pickSubtitles(user, 'English · PGS')
        await waitFor(() => expect(switches).toHaveLength(1))

        await pickSubtitles(user, 'Off')
        answered.resolve()

        loadFirstFrame(await attachedVideo(replacementStream(1).streamUrl))
        await attachedVideo(replacementStream(2).streamUrl)
        expect(
          switches.map(({ streamSessionId, subtitleTrackPosition }) => [
            streamSessionId,
            subtitleTrackPosition,
          ]),
        ).toEqual([
          [SESSION.id, 4],
          [replacementStream(1).id, null],
        ])
        expect(screen.getByRole('button', { name: 'Subtitles: Off' })).toBeInTheDocument()
      })

      it('shouldTurnTheImageTrackOffWhenTheViewerPicksARenditionAfterOffWhileTheSwitchToItIsPending', async () => {
        serveImageTracks()
        const answered = deferred()
        const switches = serveSubtitleTrackSwitch(
          [drawing(burningIn(4, replacementStream(1))), drawing(replacementStream(2))],
          answered.promise,
        )
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        await playingAt(42)
        offerHlsTracks({ subtitles: RENDITIONS })
        await pickSubtitles(user, 'English · PGS')
        await waitFor(() => expect(switches).toHaveLength(1))

        await pickSubtitles(user, 'Off')
        await pickSubtitles(user, 'Français')
        answered.resolve()

        loadFirstFrame(await attachedVideo(replacementStream(1).streamUrl))
        const video = await attachedVideo(replacementStream(2).streamUrl)
        loadMetadata(video)
        offerHlsTracks({ subtitles: RENDITIONS })
        expect(
          switches.map(({ streamSessionId, subtitleTrackPosition }) => [
            streamSessionId,
            subtitleTrackPosition,
          ]),
        ).toEqual([
          [SESSION.id, 4],
          [replacementStream(1).id, 3],
        ])
        await waitFor(() => expect(hls.subtitleTrack).toBe(1))
        expect(screen.getByRole('button', { name: 'Subtitles: Français' })).toBeInTheDocument()
      })

      // The server keeps a playback session as it is while the stream session of an earlier switch
      // has stored no media segment; the stream session's first frame shows that it has stored one.
      it('shouldTurnTheImageTrackOffOnceItsStreamSessionShowsItsFirstFrameWhenTheViewerPicksOffBefore', async () => {
        serveImageTracks()
        const switches: SwitchPlaybackSubtitleTrackInput[] = []
        server.use(
          graphql.mutation('SwitchPlaybackSubtitleTrack', ({ variables }) => {
            const { input } = variables as { input: SwitchPlaybackSubtitleTrackInput }
            switches.push(input)
            const started = (document.querySelector('video')?.readyState ?? 0) >= 2
            const turnsOff = input.subtitleTrackPosition === null && started
            const answer = turnsOff ? replacementStream(2) : burningIn(4, replacementStream(1))
            return HttpResponse.json({ data: { switchPlaybackSubtitleTrack: drawing(answer) } })
          }),
        )
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        await playingAt(42)
        await pickSubtitles(user, 'English · PGS')
        const video = await attachedVideo(replacementStream(1).streamUrl)
        loadMetadata(video)

        await pickSubtitles(user, 'Off')
        await waitFor(() =>
          expect(screen.getByRole('button', { name: 'Subtitles: Off' })).toBeInTheDocument(),
        )
        loadFirstFrame(video)

        await attachedVideo(replacementStream(2).streamUrl)
        expect(switches.map(({ subtitleTrackPosition }) => subtitleTrackPosition)).toEqual([
          4,
          null,
        ])
      })

      it('shouldTurnTheImageTrackOffInTheStreamSessionThatReplacesARefusedFormatWhenTheViewerPicksOffBeforeTheFirstFrame', async () => {
        serveImageTracks()
        const switches = serveSubtitleTrackSwitch([
          drawing(burningIn(4, replacementStream(1))),
          drawing(replacementStream(3)),
        ])
        replaceTheRefusedStream(
          { imageSubtitleTracks: IMAGE_TRACKS },
          burningIn(4, replacementStream(2)),
        )
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        await playingAt(42)
        await pickSubtitles(user, 'English · PGS')
        loadMetadata(await attachedVideo(replacementStream(1).streamUrl))
        await pickSubtitles(user, 'Off')

        refuseTheStreamsFormat()

        loadFirstFrame(await attachedVideo(replacementStream(2).streamUrl))
        await attachedVideo(replacementStream(3).streamUrl)
        expect(
          switches.map(({ streamSessionId, subtitleTrackPosition }) => [
            streamSessionId,
            subtitleTrackPosition,
          ]),
        ).toEqual([
          [SESSION.id, 4],
          [replacementStream(2).id, null],
        ])
      })

      it.each(['reply first', 'push first', 'new pick'])(
        'shouldKeepTheSubtitlePickerInSyncAfterARefusedImageSwitchReturnsToOff($0)',
        async (order) => {
          serveImageTracks({ firstStream: { ...SESSION, transcodeMode: 'VIDEO_TRANSCODE' } })
          const returned = { ...replacementStream(2), transcodeMode: 'VIDEO_TRANSCODE' as const }
          const next = replacementStream(3)
          const played = drawing(returned).playbackSession
          played.decisions = [SESSION, returned].map(({ id }) =>
            playbackDecision({ streamSessionId: id }),
          )
          const answer = deferred()
          const switches = serveSubtitleTrackSwitch(
            [
              { playbackSession: null, userErrors: [CAPACITY_REFUSAL_ERROR] },
              drawing(burningIn(5, next)),
            ],
            answer.promise,
          )
          const { user } = renderWithProviders(
            <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
          )
          await playingAt(42)
          await pickSubtitles(user, 'English · PGS')
          await waitFor(() => expect(switches).toHaveLength(1))
          const deliver = () => deliverTrackReply(answer, 'SwitchPlaybackSubtitleTrack')
          if (order === 'reply first') await deliver()
          for (const streamSessionId of [replacementStream(1).id, returned.id])
            await publishPlayback({
              ...played,
              decisions: played.decisions.slice(0, 1),
              currentFormatAttempt: { ...pendingSession.currentFormatAttempt, streamSessionId },
            })
          await publishPlayback(played)
          await showingVideo(returned.streamUrl)
          if (order === 'new pick') await pickSubtitles(user, 'English · PGS 2')
          if (order !== 'reply first') await deliver()
          if (order === 'new pick') {
            await showingVideo(next.streamUrl)
            expectNoCaution(subtitlesChip())
            expect(await subtitleRows(user)).toContainEqual(['English · PGS 2', 'true'])
            expect(switches.map(({ subtitleTrackPosition }) => subtitleTrackPosition)).toEqual([
              4, 5,
            ])
            return
          }
          await waitFor(() => expectCaution(subtitlesChip(), CAPACITY_REFUSAL))
          expect(await subtitleRows(user)).toEqual([['Off', 'true'], ...IMAGE_ROWS])
          expect(switches).toHaveLength(1)
          expect(hls.loadSource.mock.calls).toEqual([[STREAM_URL], [returned.streamUrl]])
        },
      )

      it('shouldKeepPlayingAndShowTheServersWordsWhenTheServerRefusesTheImageTrack', async () => {
        serveImageTracks()
        serveSubtitleTrackSwitch([drawing(SESSION, [CAPACITY_REFUSAL_ERROR])])
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        const video = await playingAt(42)

        await pickSubtitles(user, 'English · PGS')

        await waitFor(() => expectCaution(subtitlesChip(), CAPACITY_REFUSAL))
        expect(hls.loadSource).toHaveBeenCalledTimes(1)
        expect(video.currentTime).toBe(42)
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
        expect(await subtitleRows(user)).toEqual([['Off', 'true'], ...IMAGE_ROWS])
      })

      it('shouldSendNoSwitchForARenditionPickedOnceAnExtractedTrackReplacedTheImageTrack', async () => {
        serveImageTracks()
        const switches = serveSubtitleTrackSwitch([
          drawing(burningIn(4, replacementStream(1))),
          drawing(replacementStream(2)),
        ])
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        await playingAt(42)
        await pickSubtitles(user, 'English · PGS')
        loadFirstFrame(await attachedVideo(replacementStream(1).streamUrl))
        await announceTheExtraction(extractionOn(replacementStream(1).id))
        await pickSubtitles(user, 'Français')
        const video = await attachedVideo(replacementStream(2).streamUrl)
        loadMetadata(video)
        loadFirstFrame(video)
        offerHlsTracks({ subtitles: RENDITIONS })

        await pickSubtitles(user, 'English')

        expect(hls.subtitleTrack).toBe(0)
        expect(switches.map(({ subtitleTrackPosition }) => subtitleTrackPosition)).toEqual([4, 3])
      })

      it('shouldRaiseNoSubtitlesCautionWhenTheServerRefusesAnEarlierPick', async () => {
        serveImageTracks()
        const answered = deferred()
        const switches = serveSubtitleTrackSwitch(
          [drawing(SESSION, [CAPACITY_REFUSAL_ERROR]), drawing(SESSION)],
          answered.promise,
        )
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        const announced = watchAnnouncements()
        await playingAt(42)
        await pickSubtitles(user, 'English · PGS')
        await waitFor(() => expect(switches).toHaveLength(1))
        await pickSubtitles(user, 'Off')

        answered.resolve()

        await waitFor(() => expect(switches).toHaveLength(2))
        expectNoCaution(subtitlesChip())
        expect(await settledAnnouncements(announced)).toEqual([])
      })

      it('shouldSendTheImageTrackAgainOnceTheStreamDeliversAfterTheServerFoundNoPlaybackSession', async () => {
        serveImageTracks()
        const switches = serveSubtitleTrackSwitch([
          { playbackSession: null, userErrors: [PLAYBACK_SESSION_CLOSED] },
          drawing(burningIn(4, replacementStream(1))),
        ])
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        await playingAt(42)

        await pickSubtitles(user, 'English · PGS')
        await waitFor(() => expect(switches).toHaveLength(1))

        await waitFor(() => {
          hls.emit('hlsFragLoaded', { frag: { type: 'main' } })
          expect(switches).toHaveLength(2)
        })
        await attachedVideo(replacementStream(1).streamUrl)
        expectNoCaution(subtitlesChip())
      })

      it('shouldTakeDownTheSubtitlesCautionWhenAStreamPlaysTheChosenImageTrackAfterAll', async () => {
        serveImageTracks()
        let statusReads = 0
        server.use(
          graphql.mutation('SwitchPlaybackSubtitleTrack', () => HttpResponse.error()),
          graphql.query('PlaybackSession', () => {
            statusReads += 1
            if (statusReads === 1) return HttpResponse.error()
            return HttpResponse.json({
              data: {
                playbackSession: drawing(burningIn(4, replacementStream(1))).playbackSession,
              },
            })
          }),
        )
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        await playingAt(42)
        await pickSubtitles(user, 'English · PGS')
        await waitFor(() => expectCaution(subtitlesChip(), SUBTITLE_SWITCH_LOST))

        answerTheNextSegmentWith503({ fatal: true })
        const video = await attachedVideo(replacementStream(1).streamUrl)
        loadMetadata(video)
        loadFirstFrame(video)

        await waitFor(() => expectNoCaution(subtitlesChip()))
        expect(screen.getByRole('button', { name: 'Subtitles: English · PGS' })).toBeInTheDocument()
      })

      it.each([
        { shows: 'the image track that played', burnedIn: 4, shown: SUBTITLE_SWITCH_LOST },
        { shows: 'no image track', burnedIn: null, shown: '' },
        { shows: 'the forced image track', burnedIn: 7, shown: '' },
      ])(
        'shouldCautionOnSubtitlesOnlyWhenALostSwitchToOffLeavesAStreamThatDrawsTheImageTrack(status shows: $shows)',
        async ({ burnedIn, shown }) => {
          serveImageTracks()
          serveSubtitleTrackSwitch([drawing(burningIn(4, replacementStream(1)))])
          const { user } = renderWithProviders(
            <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
          )
          await playingAt(42)
          await drawnFrom(user, 'English · PGS', replacementStream(1))
          server.use(
            graphql.mutation('SwitchPlaybackSubtitleTrack', () => HttpResponse.error()),
            graphql.query('PlaybackSession', () =>
              HttpResponse.json({
                data: {
                  playbackSession: drawing(burningIn(burnedIn, replacementStream(2)))
                    .playbackSession,
                },
              }),
            ),
          )
          vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout'] })

          await pickSubtitles(user, 'Off')

          const video = await attachedVideo(replacementStream(2).streamUrl)
          loadMetadata(video)
          loadFirstFrame(video)
          await act(async () => vi.advanceTimersByTimeAsync(1_000))
          vi.useRealTimers()
          expect(subtitlesChip()).toHaveAccessibleDescription(shown)
        },
      )

      describe('when the stream that the switch started fails before its first segment', () => {
        const PGS_FAILED = "English · PGS couldn't start. Choose the subtitle track again."
        const failedSwitch = {
          imageSubtitleTracks: IMAGE_TRACKS,
          trackSwitchFailure: { track: 'SUBTITLE' as const, message: PGS_FAILED },
        }

        it.each(['reply first', 'push first', 'pending return', 'after return', 'new choice'])(
          'shouldFollowTheReturnedSubtitlesWhenAnAcceptedImageSwitchFailsBeforeFirstMedia($0)',
          async (order) => {
            serveImageTracks()
            const switched = burningIn(4, {
              ...replacementStream(1),
              transcodeMode: 'VIDEO_TRANSCODE',
            })
            const returned = replacementStream(2)
            const next = replacementStream(3)
            const accepted = drawing(switched)
            const failed = { ...drawing(returned).playbackSession, ...failedSwitch }
            failed.decisions = [SESSION, switched, returned].map(({ id }) =>
              playbackDecision({ streamSessionId: id }),
            )
            accepted.playbackSession.decisions = failed.decisions.slice(0, 2)
            const reply = deferred()
            const switches = serveSubtitleTrackSwitch(
              [accepted, drawing(burningIn(5, next))],
              reply.promise,
            )
            const deliver = () => deliverTrackReply(reply, 'SwitchPlaybackSubtitleTrack')
            const { user } = renderWithProviders(
              <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
            )
            const video = await playingAt(42)
            const reads = vi.fn(networkFailure)
            server.use(graphql.query('PlaybackSession', reads))
            await pickSubtitles(user, 'English · PGS')
            await waitFor(() => expect(switches).toHaveLength(1))
            if (order === 'reply first') await deliver()
            await publishPlayback(accepted.playbackSession)
            await attachedVideo(switched.streamUrl)
            if (order === 'push first') await deliver()
            await publishPlayback({
              ...failed,
              decisions: accepted.playbackSession.decisions,
              currentFormatAttempt: {
                ...pendingSession.currentFormatAttempt,
                streamSessionId: returned.id,
              },
            })
            if (order === 'pending return') await deliver()
            await publishPlayback(failed)
            await showingVideo(returned.streamUrl)
            await waitFor(() => expectCaution(subtitlesChip(), PGS_FAILED))
            if (order === 'new choice') await pickSubtitles(user, 'English · PGS 2')
            if (order === 'after return' || order === 'new choice') await deliver()
            const loads = [[STREAM_URL], [switched.streamUrl], [returned.streamUrl]]
            if (order === 'new choice') {
              await showingVideo(next.streamUrl)
              loads.push([next.streamUrl])
              expectNoCaution(subtitlesChip())
              expect(await subtitleRows(user)).toContainEqual(['English · PGS 2', 'true'])
            }
            if (order !== 'new choice') {
              expectCaution(subtitlesChip(), PGS_FAILED)
              expect(await subtitleRows(user)).toEqual([['Off', 'true'], ...IMAGE_ROWS])
            }
            expect(switches.map((input) => input.subtitleTrackPosition)).toEqual(
              order === 'new choice' ? [4, 5] : [4],
            )
            expect(video.paused).toBe(false)
            expect(hls.loadSource.mock.calls).toEqual(loads)
            expect(reads).not.toHaveBeenCalled()
          },
        )

        async function failTheSwitchedStream(user: UserEvent) {
          serveSubtitleTrackSwitch([drawing(burningIn(4, replacementStream(1)))])
          await pickSubtitles(user, 'English · PGS')
          await attachedVideo(replacementStream(1).streamUrl)
          moveToAnotherStream(PLAYBACK_ID, failedSwitch)
          const video = await attachedVideo(replacementStream(2).streamUrl)
          loadMetadata(video)
          return video
        }

        it('shouldShowACautionOnSubtitlesWithTheServersWordsAtTheFirstFrameOfTheEarlierChoice', async () => {
          serveImageTracks()
          const { user } = renderWithProviders(
            <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
          )
          const announced = watchAnnouncements()
          await playingAt(42)
          const video = await failTheSwitchedStream(user)
          expectNoCaution(subtitlesChip())

          loadFirstFrame(video)

          await waitFor(() => expectCaution(subtitlesChip(), PGS_FAILED))
          expect(await settledAnnouncements(announced)).toEqual([PGS_FAILED])
        })

        it('shouldKeepTheServersWordsWhenTheSwitchsAnswerIsLostAfterTheEarlierChoicesFirstFrame', async () => {
          serveImageTracks()
          const answered = deferred()
          let switches = 0
          server.use(
            graphql.mutation('SwitchPlaybackSubtitleTrack', async () => {
              switches += 1
              await answered.promise
              return HttpResponse.error()
            }),
          )
          const { user } = renderWithProviders(
            <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
          )
          await playingAt(42)
          await pickSubtitles(user, 'English · PGS')
          await waitFor(() => expect(switches).toBe(1))
          moveToAnotherStream(PLAYBACK_ID, failedSwitch)
          const video = await attachedVideo(replacementStream(2).streamUrl)
          loadMetadata(video)
          loadFirstFrame(video)
          await waitFor(() => expectCaution(subtitlesChip(), PGS_FAILED))
          vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout'] })

          answered.resolve()

          await act(async () => vi.advanceTimersByTimeAsync(1_000))
          vi.useRealTimers()
          expectCaution(subtitlesChip(), PGS_FAILED)
        })

        it('shouldShowNoSubtitlesCautionWhenTheViewerPicksTheImageTrackThatPlaysAgainBeforeTheFirstFrame', async () => {
          serveImageTracks()
          serveSubtitleTrackSwitch([
            drawing(burningIn(4, replacementStream(1))),
            drawing(burningIn(5, replacementStream(2))),
          ])
          const { user } = renderWithProviders(
            <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
          )
          await playingAt(42)
          await drawnFrom(user, 'English · PGS', replacementStream(1))
          await pickSubtitles(user, 'English · PGS 2')
          await attachedVideo(replacementStream(2).streamUrl)
          moveToAnotherStream(PLAYBACK_ID, failedSwitch, burningIn(4, replacementStream(3)))
          const video = await attachedVideo(replacementStream(3).streamUrl)
          loadMetadata(video)
          await screen.findByRole('button', { name: 'Subtitles: English · PGS' })
          await pickSubtitles(user, 'English · PGS')
          const announced = watchAnnouncements()

          loadFirstFrame(video)

          expect(await settledAnnouncements(announced)).toEqual([])
          expectNoCaution(subtitlesChip())
        })

        it('shouldShowTheServersWordsWhenTheViewerPicksTheSwitchedImageTrackAgainBeforeItsStreamShowsAFrame', async () => {
          serveImageTracks()
          serveSubtitleTrackSwitch([drawing(burningIn(4, replacementStream(1)))])
          const { user } = renderWithProviders(
            <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
          )
          await playingAt(42)
          await pickSubtitles(user, 'English · PGS')
          loadMetadata(await attachedVideo(replacementStream(1).streamUrl))
          await pickSubtitles(user, 'English · PGS')
          moveToAnotherStream(PLAYBACK_ID, failedSwitch)
          const video = await attachedVideo(replacementStream(2).streamUrl)
          loadMetadata(video)

          loadFirstFrame(video)

          await waitFor(() => expectCaution(subtitlesChip(), PGS_FAILED))
        })

        it('shouldShowNoSubtitlesCautionWhenTheViewerPicksAgainBeforeTheFirstFrame', async () => {
          serveImageTracks()
          const { user } = renderWithProviders(
            <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
          )
          await playingAt(42)
          const video = await failTheSwitchedStream(user)
          offerHlsTracks({ subtitles: RENDITIONS })
          await pickSubtitles(user, 'English')

          loadFirstFrame(video)

          await waitFor(() => expect(hls.subtitleTrack).toBe(0))
          expectNoCaution(subtitlesChip())
        })
      })

      it('shouldShowTheRefusalOfAnImageTrackTheViewerPicksAgainWhileItsSwitchIsOnItsWay', async () => {
        serveImageTracks()
        const answered = deferred()
        const switches = serveSubtitleTrackSwitch(
          [drawing(SESSION, [CAPACITY_REFUSAL_ERROR])],
          answered.promise,
        )
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        await playingAt(42)
        await pickSubtitles(user, 'English · PGS')
        await waitFor(() => expect(switches).toHaveLength(1))

        await pickSubtitles(user, 'English · PGS')
        answered.resolve()

        await waitFor(() => expectCaution(subtitlesChip(), CAPACITY_REFUSAL))
        expect(switches).toHaveLength(1)
      })

      it('shouldTakeDownTheSubtitlesCautionWhenTheViewerPicksTheImageTrackThatPlays', async () => {
        serveImageTracks()
        const switches = serveSubtitleTrackSwitch([
          drawing(burningIn(4, replacementStream(1))),
          drawing(burningIn(4, replacementStream(1)), [CAPACITY_REFUSAL_ERROR]),
        ])
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        await playingAt(42)
        await drawnFrom(user, 'English · PGS', replacementStream(1))
        await pickSubtitles(user, 'Off')
        await waitFor(() => expectCaution(subtitlesChip(), CAPACITY_REFUSAL))
        await screen.findByRole('button', { name: 'Subtitles: English · PGS' })

        await pickSubtitles(user, 'English · PGS')

        expectNoCaution(subtitlesChip())
        expect(switches).toHaveLength(2)
      })

      it('shouldMarkTheImageTrackTheStreamSessionStillDrawsWhenTheServerRefusesAnExtractedTrack', async () => {
        serveImageTracks()
        serveSubtitleTrackSwitch([
          drawing(burningIn(4, replacementStream(1))),
          drawing(burningIn(4, replacementStream(1)), [CAPACITY_REFUSAL_ERROR]),
        ])
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        await playingAt(42)
        await pickSubtitles(user, 'English · PGS')
        loadFirstFrame(await attachedVideo(replacementStream(1).streamUrl))
        await announceTheExtraction(extractionOn(replacementStream(1).id))

        await pickSubtitles(user, 'Français')

        await waitFor(() => expectCaution(subtitlesChip(), CAPACITY_REFUSAL))
        expect(hls.loadSource).toHaveBeenCalledTimes(2)
        expect(
          await screen.findByRole('button', { name: 'Subtitles: English · PGS' }),
        ).toBeInTheDocument()
      })

      it('shouldMarkWhatTheStreamSessionPlaysWhenTheServerRefusesTwoImageTracksPickedInTurn', async () => {
        serveImageTracks()
        const answered = deferred()
        const switches = serveSubtitleTrackSwitch(
          [drawing(SESSION, [CAPACITY_REFUSAL_ERROR]), drawing(SESSION, [CAPACITY_REFUSAL_ERROR])],
          answered.promise,
        )
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        await playingAt(42)
        await pickSubtitles(user, 'English · PGS')
        await waitFor(() => expect(switches).toHaveLength(1))

        await pickSubtitles(user, 'English · PGS 2')
        answered.resolve()

        await waitFor(() => expect(switches).toHaveLength(2))
        expect(await screen.findByRole('button', { name: 'Subtitles: Off' })).toBeInTheDocument()
        expect(switches.map(({ subtitleTrackPosition }) => subtitleTrackPosition)).toEqual([4, 5])
        expect(hls.loadSource).toHaveBeenCalledTimes(1)
      })

      it('shouldKeepTheImageTrackAndShowTheServersWordsWhenTheServerRefusesToTurnItOff', async () => {
        serveImageTracks()
        serveSubtitleTrackSwitch([
          drawing(burningIn(4, replacementStream(1))),
          drawing(burningIn(4, replacementStream(1)), [CAPACITY_REFUSAL_ERROR]),
        ])
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        await playingAt(42)
        await drawnFrom(user, 'English · PGS', replacementStream(1))

        await pickSubtitles(user, 'Off')

        await waitFor(() => expectCaution(subtitlesChip(), CAPACITY_REFUSAL))
        expect(hls.loadSource).toHaveBeenCalledTimes(2)
        expect(
          await screen.findByRole('button', { name: 'Subtitles: English · PGS' }),
        ).toBeInTheDocument()
      })

      it('shouldStartTheNextPlaybackSessionOnThePickedImageTrackWhenTheViewerChangesQuality', async () => {
        const creations = serveImageTracks()
        serveSubtitleTrackSwitch([drawing(burningIn(6, replacementStream(1)))])
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        await playingAt(42)
        await drawnFrom(user, 'Français · VobSub', replacementStream(1))

        await pickQuality(user, '720p')

        await attachedVideo(choiceStreamUrl(2))
        expect(creations.map(({ subtitleTrackPosition }) => subtitleTrackPosition)).toEqual([
          undefined,
          6,
        ])
        expect(
          screen.getByRole('button', { name: 'Subtitles: Français · VobSub' }),
        ).toBeInTheDocument()
      })

      it('shouldStartTheNextPlaybackSessionOnThePickedRenditionsTrackWhenTheViewerChangesQuality', async () => {
        const creations = serveImageTracks({ preferredImageTrack: 4 })
        serveSubtitleTrackSwitch([drawing(replacementStream(1))])
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        await playingAt(42)
        offerHlsTracks({ subtitles: RENDITIONS })
        await drawnFrom(user, 'Français', replacementStream(1))
        await waitFor(() => expect(hls.subtitleTrack).toBe(1))

        await pickQuality(user, '720p')

        const video = await attachedVideo(choiceStreamUrl(2))
        loadMetadata(video)
        loadFirstFrame(video)
        offerHlsTracks({ subtitles: RENDITIONS })
        expect(creations.map(({ subtitleTrackPosition }) => subtitleTrackPosition)).toEqual([
          undefined,
          3,
        ])
        await waitFor(() => expect(hls.subtitleTrack).toBe(1))
        expect(screen.getByRole('button', { name: 'Subtitles: Français' })).toBeInTheDocument()
      })

      it('shouldStartTheNextPlaybackSessionOnAPickedExtractedTrackWhenTheViewerChangesQualityBeforeItsSwitchSettles', async () => {
        const creations = serveImageTracks({
          firstStream: { ...SESSION, subtitleTracks: [] },
          preferredImageTrack: 4,
        })
        const answered = deferred()
        const switches = serveSubtitleTrackSwitch([drawing(replacementStream(1))], answered.promise)
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        await playingAt(42)
        await announceTheExtraction()
        await pickSubtitles(user, 'Français')
        await waitFor(() => expect(switches).toHaveLength(1))

        await pickQuality(user, '720p')

        const video = await attachedVideo(choiceStreamUrl(2))
        answered.resolve()
        loadMetadata(video)
        loadFirstFrame(video)
        offerHlsTracks({ subtitles: RENDITIONS })
        expect(creations.map(({ subtitleTrackPosition }) => subtitleTrackPosition)).toEqual([
          undefined,
          3,
        ])
        await waitFor(() => expect(hls.subtitleTrack).toBe(1))
        expect(screen.getByRole('button', { name: 'Subtitles: Français' })).toBeInTheDocument()
      })

      it('shouldMarkTheImageTrackThatTheNextPlaybackSessionDrawsWhenTheServerRefusesTheViewersNextPick', async () => {
        const creations = serveImageTracks()
        const answered = deferred()
        const switches = serveSubtitleTrackSwitch(
          [
            drawing(burningIn(4, replacementStream(1))),
            drawing(burningIn(4, choiceStream(2)), [CAPACITY_REFUSAL_ERROR]),
          ],
          answered.promise,
        )
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        await playingAt(42)
        await pickSubtitles(user, 'English · PGS')
        await waitFor(() => expect(switches).toHaveLength(1))
        await pickQuality(user, '720p')
        const video = await attachedVideo(choiceStreamUrl(2))
        answered.resolve()
        loadMetadata(video)
        loadFirstFrame(video)

        await pickSubtitles(user, 'English · PGS 2')

        await waitFor(() => expectCaution(subtitlesChip(), CAPACITY_REFUSAL))
        expect(creations.map(({ subtitleTrackPosition }) => subtitleTrackPosition)).toEqual([
          undefined,
          4,
        ])
        expect(
          await screen.findByRole('button', { name: 'Subtitles: English · PGS' }),
        ).toBeInTheDocument()
      })

      it('shouldSwitchToNoExtractedTrackByItselfWhenTheViewerPickedAnImageTrack', async () => {
        serveImageTracks()
        const switches = serveSubtitleTrackSwitch([
          drawing(burningIn(4, replacementStream(1))),
          drawing(replacementStream(2)),
        ])
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        await playingAt(42)
        await drawnFrom(user, 'English · PGS', replacementStream(1))
        await announceTheExtraction(
          extractionOn(replacementStream(1).id, { tracks: preferring('English') }),
        )
        await waitFor(() =>
          expect(screen.getByRole('button', { name: /^Subtitles/ })).toBeEnabled(),
        )

        await pickSubtitles(user, 'Off')

        await attachedVideo(replacementStream(2).streamUrl)
        expect(switches.map(({ subtitleTrackPosition }) => subtitleTrackPosition)).toEqual([
          4,
          null,
        ])
      })
    })
  })

  describe('playback data', () => {
    const HEVC_UHD_DOLBY_VISION = {
      codec: 'hevc',
      width: 3840,
      height: 2160,
      frameRate: 23.976,
      bitrate: 45_000_000,
      videoRange: 'PQ',
      dolbyVision: true,
      details: null,
    } as const
    const EAC3_SURROUND = { codec: 'eac3', channels: 6, bitrate: 640_000 } as const
    const H264_HD = { ...H264_FULL_HD, width: 1280, height: 720, bitrate: 3_000_000 }
    const DIRECT_PLAY_URL = '/api/stream/abcd/source.mp4'

    // Answers each read of a playback session's decisions with what `decisionsOf` holds for it then.
    function serveDecisions(
      decisionsOf: (playbackSessionId: string) => PlaybackDecisionFieldsFragment[] | null,
    ): string[] {
      const reads: string[] = []
      server.use(
        graphql.query('PlaybackDecisions', ({ variables }) => {
          const id = String(variables.id)
          reads.push(id)
          const decisions = decisionsOf(id)
          return HttpResponse.json({
            data: {
              playbackSession: decisions && {
                __typename: 'PlaybackSession',
                id,
                decisions: decisions.map(servedDecision),
              },
            },
          })
        }),
      )
      return reads
    }

    // The server plays the file itself, by direct play of an MP4 file.
    function serveDirectPlay() {
      server.use(
        http.get(DIRECT_PLAY_URL, () => new HttpResponse(new Uint8Array([0]), { status: 206 })),
        graphql.mutation('CreatePlaybackSession', () =>
          HttpResponse.json({
            data: {
              createPlaybackSession: {
                playbackSession: readyDirectPlaySession({
                  streamSession: { id: 'sess-1', streamUrl: DIRECT_PLAY_URL },
                }),
                userErrors: [],
              },
            },
          }),
        ),
      )
      recordTimelineReports()
    }

    async function openPlaybackData(user: UserEvent): Promise<HTMLElement> {
      const menu = await openPicker(user, screen.getByRole('button', { name: 'Settings' }))
      await user.click(within(menu).getByRole('menuitemradio', { name: 'Playback data' }))
      return screen.getByRole('region', { name: 'Playback data' })
    }

    // Each fact a group of the panel shows, by its name.
    function factsIn(container: HTMLElement): Record<string, string> {
      return Object.fromEntries(
        within(container)
          .getAllByRole('term')
          .map((term) => [term.textContent, term.nextElementSibling?.textContent ?? '']),
      )
    }

    function groupIn(panel: HTMLElement, group: string): HTMLElement {
      return within(panel).getByRole('region', { name: group })
    }

    // A track of the Server group: its heading, each table row as its cells read, and its reasons.
    function trackIn(panel: HTMLElement, name: string) {
      const track = within(groupIn(panel, 'Server')).getByRole('region', { name })
      const table = within(track).queryByRole('table')
      const reasons = within(track).queryByRole('list', { name: `${name} reasons` })
      return {
        heading: within(track).getByRole('heading').textContent,
        rows: table
          ? within(table)
              .getAllByRole('row')
              .map((row) => Array.from(row.children, (cell) => cell.textContent))
          : [],
        reasons: reasons
          ? within(reasons)
              .getAllByRole('listitem')
              .map((reason) => reason.textContent)
          : [],
        text: track.textContent,
      }
    }

    // The reasons about the whole format attempt, one per line under the head row.
    function streamReasonsIn(panel: HTMLElement): string[] {
      const reasons = within(panel).queryByRole('list', { name: 'Stream reasons' })
      return reasons
        ? within(reasons)
            .getAllByRole('listitem')
            .map((reason) => reason.textContent)
        : []
    }

    async function shownTrack(panel: HTMLElement, name: string) {
      await within(groupIn(panel, 'Server')).findByRole('region', { name })
      return trackIn(panel, name)
    }

    // What the browser reports of the element's picture, its buffer and its decoded frames.
    function reportPlayback(
      video: HTMLVideoElement,
      {
        width,
        height,
        bufferedTo,
        frames,
      }: {
        width: number
        height: number
        bufferedTo: number
        frames: { dropped: number; total: number }
      },
    ) {
      Object.defineProperty(video, 'videoWidth', { value: width, configurable: true })
      Object.defineProperty(video, 'videoHeight', { value: height, configurable: true })
      Object.defineProperty(video, 'buffered', {
        configurable: true,
        value: { length: 1, start: () => 0, end: () => bufferedTo },
      })
      Object.defineProperty(video, 'getVideoPlaybackQuality', {
        configurable: true,
        value: () => ({ droppedVideoFrames: frames.dropped, totalVideoFrames: frames.total }),
      })
    }

    it('shouldShowHowTheServerDeliversEachTrackAndWhyWhenTheViewerOpensPlaybackData', async () => {
      serveSession()
      serveDecisions(() => [
        playbackDecision({
          streamSessionId: SESSION.id,
          video: { delivery: 'ENCODE', source: HEVC_UHD_DOLBY_VISION, output: H264_FULL_HD },
          audio: { delivery: 'COPY', source: EAC3_SURROUND, output: EAC3_SURROUND },
          reasons: ['COPY_FAILED', 'VIDEO_CODEC_NOT_DECLARED', 'DOLBY_VISION_NOT_DECLARED'],
        }),
      ])
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      await showingVideo(STREAM_URL)

      const panel = await openPlaybackData(user)

      expect(await shownTrack(panel, 'Video')).toMatchObject({
        heading: 'Video Encode',
        rows: [
          ['Property', 'Original', 'Playing'],
          ['Codec (changed)', 'HEVC', 'H.264'],
          ['HDR (changed)', 'Dolby Vision', 'SDR'],
          ['Resolution (changed)', '3840×2160', '1920×1080'],
          ['Frame rate', '23.976', '23.976'],
          ['Bitrate (changed)', '45 Mb/s', '8 Mb/s'],
        ],
        reasons: [
          "This device can't play the video's codec (HEVC).",
          "This device can't play this video's Dolby Vision profile or level, so the server sends SDR.",
        ],
      })
      expect(trackIn(panel, 'Audio')).toMatchObject({
        heading: 'Audio Copy',
        rows: [
          ['Property', 'Original', 'Playing'],
          ['Codec', 'E-AC-3', 'E-AC-3'],
          ['Channels', '6', '6'],
          ['Bitrate', '640 kb/s', '640 kb/s'],
        ],
        reasons: [],
      })
      expect(streamReasonsIn(panel)).toEqual([
        'The copy failed, so the server encodes the video instead.',
      ])
      expect(factsIn(within(panel).getByRole('region', { name: 'Summary' }))).toEqual({
        Quality: 'Auto',
        Delivery: 'HLS',
      })
    })

    it('shouldShowTheFileAndItsMissingFiguresWhenTheServerPlaysItDirectly', async () => {
      serveDirectPlay()
      serveDecisions(() => [
        playbackDecision({
          streamSessionId: 'sess-1',
          video: {
            delivery: 'DIRECT_PLAY',
            source: { ...H264_FULL_HD, frameRate: null, bitrate: null },
            output: { ...H264_FULL_HD, frameRate: null, bitrate: null },
          },
          audio: null,
        }),
      ])
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      await nativeVideo(DIRECT_PLAY_URL)

      const panel = await openPlaybackData(user)

      expect(await shownTrack(panel, 'Video')).toMatchObject({
        heading: 'Video Direct play',
        rows: [
          ['Property', 'Original', 'Playing'],
          ['Codec', 'H.264', 'H.264'],
          ['HDR', 'SDR', 'SDR'],
          ['Resolution', '1920×1080', '1920×1080'],
          ['Frame rate', 'Unknown', 'Unknown'],
          ['Bitrate', 'Unknown', 'Unknown'],
        ],
        reasons: [],
      })
      expect(
        within(groupIn(panel, 'Server')).queryByRole('region', { name: 'Audio' }),
      ).not.toBeInTheDocument()
      expect(factsIn(within(panel).getByRole('region', { name: 'Summary' }))).toEqual({
        Quality: 'Original',
        Delivery: 'MP4 → direct play',
      })
    })

    it('shouldExplainTheVideosEncodeWhenTheVideoHasNoAudio', async () => {
      serveSession()
      serveDecisions(() => [
        playbackDecision({
          streamSessionId: SESSION.id,
          video: { delivery: 'ENCODE', source: HEVC_UHD_DOLBY_VISION, output: H264_FULL_HD },
          audio: null,
          reasons: ['VIDEO_CODEC_NOT_DECLARED'],
        }),
      ])
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      await showingVideo(STREAM_URL)

      const panel = await openPlaybackData(user)

      expect((await shownTrack(panel, 'Video')).reasons).toEqual([
        "This device can't play the video's codec (HEVC).",
      ])
    })

    it('shouldNameAReasonThisAppDoesNotKnowUnderTheTitleWhenTheServerAddsOne', async () => {
      serveSession()
      serveDecisions(() => [
        playbackDecision({
          streamSessionId: SESSION.id,
          reasons: ['AUDIO_CODEC_NOT_DECLARED', 'A_REASON_ADDED_LATER' as DecisionReason],
        }),
      ])
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      await showingVideo(STREAM_URL)

      const panel = await openPlaybackData(user)

      expect(
        await within(panel).findByText("The server gave a reason that's new to this app."),
      ).toBeInTheDocument()
      expect(trackIn(panel, 'Audio').reasons).toEqual(["This device can't play AAC audio."])
    })

    it('shouldPutEachReasonAboutTheWholeFileOnItsOwnLineUnderTheHeadRowWhenTheFileDoesNotPlayDirectly', async () => {
      serveSession()
      serveDecisions(() => [
        playbackDecision({
          streamSessionId: SESSION.id,
          audio: {
            delivery: 'COPY',
            source: { codec: 'eac3', channels: null, bitrate: null },
            output: { codec: 'eac3', channels: null, bitrate: null },
          },
          reasons: ['DIRECT_PLAY_CONTAINER_NOT_DECLARED', 'DIRECT_PLAY_AUDIO_NOT_DECLARED'],
        }),
      ])
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      await showingVideo(STREAM_URL)

      const panel = await openPlaybackData(user)

      expect((await shownTrack(panel, 'Audio')).rows).toContainEqual([
        'Channels',
        'Unknown',
        'Unknown',
      ])
      expect(streamReasonsIn(panel)).toEqual([
        "This device can't play this file directly in its container, so the server streams the video.",
        "The server couldn't confirm that this device can play every audio track in this file directly.",
      ])
    })

    it('shouldShowTheReplacingStreamsDecisionWhenAFallbackReplacesTheStreamWhileItShows', async () => {
      serveSession()
      const replacement = replacementStream(1)
      replaceTheRefusedStream({ formatChange: 'COPY_FAILED' }, replacement)
      const copy = playbackDecision({ streamSessionId: SESSION.id })
      const encode = playbackDecision({
        formatAttempt: 2,
        streamSessionId: replacement.id,
        video: { delivery: 'ENCODE', source: H264_FULL_HD, output: H264_FULL_HD },
        reasons: ['COPY_FAILED'],
      })
      let decisions = [copy]
      const reads = serveDecisions(() => decisions)
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      await showingVideo(STREAM_URL)
      const panel = await openPlaybackData(user)
      await waitFor(() => expect(trackIn(panel, 'Video').heading).toBe('Video Copy'))

      decisions = [copy, encode]
      refuseTheStreamsFormat()
      await showingVideo(replacement.streamUrl)

      await waitFor(() => expect(trackIn(panel, 'Video').heading).toBe('Video Encode'))
      expect(
        within(panel).getByText('The copy failed, so the server encodes the video instead.'),
      ).toBeInTheDocument()
      expect(reads).toEqual([`playback-${SESSION.id}`, `playback-${SESSION.id}`])
    })

    it('shouldShowTheReplacingStreamsDecisionWhenAStatusReadFindsTheReplacementAlreadyReady', async () => {
      serveSession()
      const replacement = replacementStream(1)
      server.use(
        graphql.query('PlaybackSession', () =>
          HttpResponse.json({
            data: {
              playbackSession: readyPlaybackSession({
                id: `playback-${SESSION.id}`,
                streamSession: replacement,
                formatChange: 'COPY_FAILED',
              }),
            },
          }),
        ),
      )
      const copy = playbackDecision({ streamSessionId: SESSION.id })
      const encode = playbackDecision({
        formatAttempt: 2,
        streamSessionId: replacement.id,
        video: { delivery: 'ENCODE', source: H264_FULL_HD, output: H264_FULL_HD },
        reasons: ['COPY_FAILED'],
      })
      let decisions = [copy]
      serveDecisions(() => decisions)
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      await showingVideo(STREAM_URL)
      const panel = await openPlaybackData(user)
      await waitFor(() => expect(trackIn(panel, 'Video').heading).toBe('Video Copy'))

      decisions = [copy, encode]
      answerTheNextSegmentWith503({ fatal: true })
      await showingVideo(replacement.streamUrl)

      await waitFor(() => expect(trackIn(panel, 'Video').heading).toBe('Video Encode'))
    })

    it('shouldReadTheDecisionAgainWhenAReplacementAttachesWhileTheFirstReadIsStillOut', async () => {
      serveSession()
      const replacement = replacementStream(1)
      server.use(
        graphql.query('PlaybackSession', () =>
          HttpResponse.json({
            data: {
              playbackSession: readyPlaybackSession({
                id: `playback-${SESSION.id}`,
                streamSession: replacement,
              }),
            },
          }),
        ),
      )
      const firstRead = deferred()
      const answers = [
        { held: firstRead.promise, decisions: [playbackDecision({ streamSessionId: SESSION.id })] },
        {
          held: Promise.resolve(),
          decisions: [
            playbackDecision({ streamSessionId: SESSION.id }),
            playbackDecision({
              formatAttempt: 2,
              streamSessionId: replacement.id,
              video: { delivery: 'ENCODE', source: H264_FULL_HD, output: H264_FULL_HD },
            }),
          ],
        },
      ]
      server.use(
        graphql.query('PlaybackDecisions', async ({ variables }) => {
          const answer = answers.shift()
          assert(answer, 'a third read of the decisions')
          await answer.held
          return HttpResponse.json({
            data: {
              playbackSession: {
                __typename: 'PlaybackSession',
                id: String(variables.id),
                decisions: answer.decisions.map(servedDecision),
              },
            },
          })
        }),
      )
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      await showingVideo(STREAM_URL)
      const panel = await openPlaybackData(user)
      expect(
        within(groupIn(panel, 'Server')).getByText('Asking the server how it delivers this video…'),
      ).toBeInTheDocument()

      answerTheNextSegmentWith503({ fatal: true })
      await showingVideo(replacement.streamUrl)
      firstRead.resolve()

      await waitFor(() => expect(trackIn(panel, 'Video').heading).toBe('Video Encode'))
      expect(answers).toEqual([])
    })

    it('shouldShowTheNewPlaybackSessionsDecisionWhenTheViewerPicksAnotherQualityWhileItShows', async () => {
      servePlaybackChoices()
      const reads = serveDecisions((id) => [
        id === 'playback-1'
          ? playbackDecision({ streamSessionId: 'sess-1' })
          : playbackDecision({
              streamSessionId: 'sess-2',
              video: { delivery: 'ENCODE', source: H264_FULL_HD, output: H264_HD },
              reasons: ['PICTURE_ABOVE_VIEWER_LIMIT'],
            }),
      ])
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      await showingVideo(choiceStreamUrl(1))
      const panel = await openPlaybackData(user)
      await waitFor(() => expect(trackIn(panel, 'Video').heading).toBe('Video Copy'))

      await pickQuality(user, '720p')
      await showingVideo(choiceStreamUrl(2))

      await waitFor(() =>
        expect(trackIn(panel, 'Video')).toMatchObject({
          heading: 'Video Encode',
          reasons: ['You chose 720p, so the server scales this 1920×1080 video down to 720p.'],
        }),
      )
      expect(factsIn(within(panel).getByRole('region', { name: 'Summary' }))).toMatchObject({
        Quality: '720p',
      })
      expect(reads).toEqual(['playback-1', 'playback-2'])
    })

    it.each([
      {
        answer: 'no playback session',
        serve: () => serveDecisions(() => null),
      },
      {
        answer: 'no decision yet',
        serve: () => serveDecisions(() => []),
      },
      {
        answer: 'an error',
        serve: () =>
          server.use(
            graphql.query('PlaybackDecisions', () =>
              HttpResponse.json({ errors: [{ message: 'Internal failure' }] }),
            ),
          ),
      },
    ])(
      'shouldSayTheServerCouldNotSayHowItDeliversTheVideoWhenTheServerAnswersWith(answer: $answer)',
      async ({ serve }) => {
        serveSession()
        serve()
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        await showingVideo(STREAM_URL)

        const panel = await openPlaybackData(user)

        expect(
          await within(groupIn(panel, 'Server')).findByText(
            "The server couldn't say how it delivers this video.",
          ),
        ).toBeInTheDocument()
      },
    )

    it('shouldReadTheDecisionAgainWhenTheViewerPressesRetryAfterTheServerCouldNotSay', async () => {
      serveSession()
      let answers = 0
      server.use(
        graphql.query('PlaybackDecisions', ({ variables }) => {
          answers += 1
          if (answers === 1) {
            return HttpResponse.json({ errors: [{ message: 'Internal failure' }] })
          }
          return HttpResponse.json({
            data: {
              playbackSession: {
                __typename: 'PlaybackSession',
                id: String(variables.id),
                decisions: [servedDecision(playbackDecision({ streamSessionId: SESSION.id }))],
              },
            },
          })
        }),
      )
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      await showingVideo(STREAM_URL)
      const panel = await openPlaybackData(user)
      const failure = await within(groupIn(panel, 'Server')).findByText(
        "The server couldn't say how it delivers this video.",
      )
      const retry = within(groupIn(panel, 'Server')).getByRole('button', { name: 'Retry' })
      expect(failure.compareDocumentPosition(retry)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)

      await user.click(retry)

      expect((await shownTrack(panel, 'Video')).heading).toBe('Video Copy')
      expect(answers).toBe(2)
    })

    it('shouldShowWhatThePlayerReportsWhenTheStreamPlays', async () => {
      server.use(
        graphql.mutation('CreatePlaybackSession', () =>
          HttpResponse.json({
            data: {
              createPlaybackSession: {
                playbackSession: readyPlaybackSession({
                  streamSession: { ...SESSION, videoRange: 'PQ' },
                }),
                userErrors: [],
              },
            },
          }),
        ),
      )
      recordTimelineReports()
      serveDecisions(() => [playbackDecision({ streamSessionId: SESSION.id })])
      hls.levels = [
        { height: 720, bitrate: 2_000_000, videoCodec: 'avc1.64001f', audioCodec: 'mp4a.40.2' },
        { height: 1080, bitrate: 4_500_000, videoCodec: 'avc1.640028', audioCodec: 'mp4a.40.2' },
        {
          height: 2160,
          bitrate: 8_200_000,
          videoCodec: 'hvc1.2.4.L150.B0',
          audioCodec: 'mp4a.40.2',
        },
      ]
      hls.currentLevel = 1
      hls.bandwidthEstimate = 24_500_000
      hls.audioTracks = [{ name: 'English', audioCodec: 'ec-3', channels: '6' }]
      hls.audioTrack = 0
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      const video = await showingVideo(STREAM_URL)
      video.currentTime = 30
      reportPlayback(video, {
        width: 1920,
        height: 1080,
        bufferedTo: 42.5,
        frames: { dropped: 3, total: 1_200 },
      })

      const panel = await openPlaybackData(user)

      expect(factsIn(groupIn(panel, 'Player'))).toEqual({
        'Quality step': '1080p · 4.5 Mb/s (2 of 3)',
        'Observed bitrate': '24.5 Mb/s',
        Buffer: '12.5 s',
        'Dropped frames': '3',
        Stalls: '0',
        Resolution: '1920×1080',
        'Video codec': 'avc1.640028',
        'HDR mode': 'HDR10',
        Audio: 'ec-3 5.1',
      })
    })

    it.each([
      {
        variant: 'a Dolby Vision copy on an HDR10 base',
        levels: [
          {
            height: 2160,
            bitrate: 20_000_000,
            videoCodec: 'hvc1.2.4.L153.B0',
            supplemental: { videoCodec: 'dvh1.08.06' },
          },
        ],
        currentLevel: 0,
        shown: 'Dolby Vision',
      },
      {
        variant: 'a profile 5 Dolby Vision copy',
        levels: [{ height: 2160, bitrate: 20_000_000, videoCodec: 'dvh1.05.06' }],
        currentLevel: 0,
        shown: 'Dolby Vision',
      },
      {
        variant: 'no variant playing yet',
        levels: [],
        currentLevel: -1,
        shown: 'Unknown',
      },
      {
        variant: 'no variant playing yet of an HLG stream',
        videoRange: 'HLG' as const,
        levels: [],
        currentLevel: -1,
        shown: 'Unknown',
      },
      {
        variant: 'an HLG variant without Dolby Vision',
        videoRange: 'HLG' as const,
        levels: [{ height: 2160, bitrate: 20_000_000, videoCodec: 'hvc1.2.4.L153.B0' }],
        currentLevel: 0,
        shown: 'HLG',
      },
      {
        variant: 'no variant playing yet of an SDR stream',
        videoRange: 'SDR' as const,
        levels: [],
        currentLevel: -1,
        shown: 'SDR',
      },
    ])(
      'shouldNameTheHdrModeThePlayerDecodesWhenAnHlsStreamPlays(variant: $variant)',
      async ({ videoRange = 'PQ' as const, levels, currentLevel, shown }) => {
        server.use(
          graphql.mutation('CreatePlaybackSession', () =>
            HttpResponse.json({
              data: {
                createPlaybackSession: {
                  playbackSession: readyPlaybackSession({
                    streamSession: { ...SESSION, videoRange },
                  }),
                  userErrors: [],
                },
              },
            }),
          ),
        )
        recordTimelineReports()
        serveDecisions(() => [playbackDecision({ streamSessionId: SESSION.id })])
        hls.levels = levels
        hls.currentLevel = currentLevel
        const { user } = renderWithProviders(
          <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
        )
        await showingVideo(STREAM_URL)

        const panel = await openPlaybackData(user)

        expect(factsIn(groupIn(panel, 'Player'))['HDR mode']).toBe(shown)
      },
    )

    it('shouldNameHdr10ForTheHdrModeWhenTheBrowserPlaysAPqFileDirectly', async () => {
      server.use(
        http.get(DIRECT_PLAY_URL, () => new HttpResponse(new Uint8Array([0]), { status: 206 })),
        graphql.mutation('CreatePlaybackSession', () =>
          HttpResponse.json({
            data: {
              createPlaybackSession: {
                playbackSession: readyDirectPlaySession({
                  streamSession: { id: 'sess-1', streamUrl: DIRECT_PLAY_URL, videoRange: 'PQ' },
                }),
                userErrors: [],
              },
            },
          }),
        ),
      )
      recordTimelineReports()
      serveDecisions(() => [playbackDecision({ streamSessionId: 'sess-1' })])
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      await nativeVideo(DIRECT_PLAY_URL)

      const panel = await openPlaybackData(user)

      expect(factsIn(groupIn(panel, 'Player'))['HDR mode']).toBe('HDR10')
    })

    it('shouldUpdateWhatThePlayerReportsWhenTheVideoAdvances', async () => {
      serveSession()
      serveDecisions(() => [playbackDecision({ streamSessionId: SESSION.id })])
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      const video = await showingVideo(STREAM_URL)
      const playback = { width: 1280, height: 720, bufferedTo: 10 }
      reportPlayback(video, { ...playback, frames: { dropped: 0, total: 100 } })
      const panel = await openPlaybackData(user)
      expect(factsIn(groupIn(panel, 'Player'))['Dropped frames']).toBe('0')

      reportPlayback(video, { ...playback, frames: { dropped: 5, total: 1_300 } })
      fireEvent(video, new Event('timeupdate'))

      expect(factsIn(groupIn(panel, 'Player'))['Dropped frames']).toBe('5')
    })

    it('shouldCountEachStallButNotTheFirstFramesOrASeeksWaitWhenPlaybackWaitsForMedia', async () => {
      serveSession()
      serveAStatusWithoutARealEnd()
      serveDecisions(() => [playbackDecision({ streamSessionId: SESSION.id })])
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      const video = await attachedVideo(STREAM_URL)
      loadMetadata(video)
      fireEvent(video, new Event('waiting'))
      loadFirstFrame(video)
      resumeAfterTheStall(video)
      const panel = await openPlaybackData(user)

      stallAt(video, 100)
      fireEvent(video, new Event('waiting'))
      resumeAfterTheStall(video)
      fireEvent(video, new Event('seeking'))
      stallAt(video, 600)
      resumeAfterTheStall(video)
      fireEvent(video, new Event('seeked'))
      stallAt(video, 700)

      expect(factsIn(groupIn(panel, 'Player')).Stalls).toBe('2')
    })

    it('shouldNotCountAStallWhenTheViewerPlaysOnFromASeekMadeWhilePaused', async () => {
      serveSession()
      serveAStatusWithoutARealEnd()
      serveDecisions(() => [playbackDecision({ streamSessionId: SESSION.id })])
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      const video = await showingVideo(STREAM_URL)
      const panel = await openPlaybackData(user)

      pressPause(video)
      playheadAt(video, 600)
      fireEvent(video, new Event('seeking'))
      fireEvent(video, new Event('seeked'))
      pressPlay(video)
      stallAt(video, 600)

      expect(factsIn(groupIn(panel, 'Player')).Stalls).toBe('0')
    })

    it('shouldSayWhatThePlayerDoesNotReportWhenTheBrowserGivesNoFigure', async () => {
      serveDirectPlay()
      serveDecisions(() => [playbackDecision({ streamSessionId: 'sess-1' })])
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      await nativeVideo(DIRECT_PLAY_URL)

      const panel = await openPlaybackData(user)

      expect(factsIn(groupIn(panel, 'Player'))).toEqual({
        'Quality step': 'Unknown',
        'Observed bitrate': 'Unknown',
        Buffer: '0 s',
        'Dropped frames': 'Unknown',
        Stalls: '0',
        Resolution: 'Unknown',
        'Video codec': 'Unknown',
        'HDR mode': 'SDR',
        Audio: 'Unknown',
      })
    })

    it.each([
      {
        browser: 'desktop Chrome on an SDR display',
        platform: {},
        shown: { Screen: '2560×1440 at 2×', 'HDR display': 'No', Browser: 'Chrome 141' },
      },
      {
        browser: 'iPhone Safari on an HDR display',
        platform: {
          userAgent: IPHONE_SAFARI_USER_AGENT,
          displaysHighDynamicRange: true,
          screen: { width: 402, height: 874, pixelRatio: 3 },
        },
        shown: { Screen: '402×874 at 3×', 'HDR display': 'Yes', Browser: 'Safari 27.2' },
      },
    ])(
      'shouldDescribeTheScreenWhenTheViewerOpensPlaybackDataIn(browser: $browser)',
      async ({ platform, shown }) => {
        serveSession()
        serveDecisions(() => [playbackDecision({ streamSessionId: SESSION.id })])
        const { user } = renderWithProviders(
          <Player playbackPlatform={() => playbackPlatformFixture(platform)} mediaFileId="abcd" />,
        )
        await showingVideo(STREAM_URL)

        const panel = await openPlaybackData(user)

        expect(factsIn(groupIn(panel, 'This screen'))).toEqual(shown)
      },
    )

    it('shouldKeepPlayingWhenTheViewerClosesPlaybackData', async () => {
      serveSession()
      serveDecisions(() => [playbackDecision({ streamSessionId: SESSION.id })])
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      const video = await showingVideo(STREAM_URL)
      pressPlay(video)
      const panel = await openPlaybackData(user)

      await user.click(within(panel).getByRole('button', { name: 'Close playback data' }))

      expect(screen.queryByRole('region', { name: 'Playback data' })).not.toBeInTheDocument()
      expect(video.paused).toBe(false)
    })

    it('shouldMoveFocusToCloseAndBackToSettingsWhenTheViewerOpensPlaybackDataAndPressesEscape', async () => {
      serveSession()
      serveDecisions(() => [playbackDecision({ streamSessionId: SESSION.id })])
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      const video = await showingVideo(STREAM_URL)
      pressPlay(video)
      const panel = await openPlaybackData(user)
      expect(within(panel).getByRole('button', { name: 'Close playback data' })).toHaveFocus()

      await user.keyboard('{Escape}')

      expect(screen.queryByRole('region', { name: 'Playback data' })).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Settings' })).toHaveFocus()
      expect(video.paused).toBe(false)
    })

    it.each(['Close', 'Escape'])(
      'shouldHandFocusBackToSettingsUnderStrictModeWhenTheViewerClosesPlaybackDataWith(%s)',
      async (closing) => {
        serveSession()
        serveDecisions(() => [playbackDecision({ streamSessionId: SESSION.id })])
        const { user } = renderWithProviders(
          <StrictMode>
            <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />
          </StrictMode>,
        )
        await showingVideo(STREAM_URL)
        const panel = await openPlaybackData(user)
        const close = within(panel).getByRole('button', { name: 'Close playback data' })
        expect(close).toHaveFocus()

        await (closing === 'Close' ? user.click(close) : user.keyboard('{Escape}'))

        expect(screen.queryByRole('region', { name: 'Playback data' })).not.toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'Settings' })).toHaveFocus()
      },
    )

    it('shouldCloseOnEscapeAndHandFocusToSettingsWhenFocusHasMovedToAnotherPlayerControl', async () => {
      serveSession()
      serveDecisions(() => [playbackDecision({ streamSessionId: SESSION.id })])
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      await showingVideo(STREAM_URL)
      await openPlaybackData(user)
      act(() => screen.getByRole('slider', { name: 'Seek' }).focus())
      await user.keyboard('{Shift}')
      expect(screen.getByRole('region', { name: 'Playback data' })).toBeInTheDocument()

      await user.keyboard('{Escape}')

      expect(screen.queryByRole('region', { name: 'Playback data' })).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Settings' })).toHaveFocus()
    })

    it('shouldCloseOnlyTheOpenMenuWhenTheViewerPressesEscapeWhilePlaybackDataShows', async () => {
      serveSession()
      serveDecisions(() => [playbackDecision({ streamSessionId: SESSION.id })])
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      await showingVideo(STREAM_URL)
      await openPlaybackData(user)
      const menu = await openPicker(user, screen.getByRole('button', { name: 'Settings' }))

      await user.keyboard('{Escape}')

      expect(menu).not.toBeInTheDocument()
      expect(screen.getByRole('region', { name: 'Playback data' })).toBeInTheDocument()
    })

    it('shouldShowThePlaybackChoiceThatPlaysWhenOriginalHasChangedToAuto', async () => {
      server.use(
        graphql.mutation('CreatePlaybackSession', () =>
          HttpResponse.json({
            data: {
              createPlaybackSession: {
                playbackSession: readyPlaybackSession({
                  streamSession: SESSION,
                  ...ORIGINAL_CHANGED_TO_AUTO,
                }),
                userErrors: [],
              },
            },
          }),
        ),
      )
      recordTimelineReports()
      serveDecisions(() => [playbackDecision({ streamSessionId: SESSION.id })])
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      await showingVideo(STREAM_URL)

      const panel = await openPlaybackData(user)

      expect(factsIn(within(panel).getByRole('region', { name: 'Summary' }))).toEqual({
        Quality: 'Auto',
        Delivery: 'HLS',
      })
    })

    it('shouldKeepTheControlsWhilePlaybackDataShows', async () => {
      serveSession()
      serveDecisions(() => [playbackDecision({ streamSessionId: SESSION.id })])
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      const video = await showingVideo(STREAM_URL)
      const player = screen.getByRole('region', { name: 'Player' })
      const panel = await openPlaybackData(user)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      moveMouse(video, panel)
      await act(() => video.play())

      await act(async () => vi.advanceTimersByTimeAsync(10_000))
      expect(player).not.toHaveAttribute('data-idle')

      fireEvent.click(within(panel).getByRole('button', { name: 'Close playback data' }))
      await act(async () => vi.advanceTimersByTimeAsync(3_000))
      expect(player).toHaveAttribute('data-idle')
    })

    it('shouldShowPlaybackDataAsChosenInThePlayerMenuWhileItShows', async () => {
      serveSession()
      serveDecisions(() => [playbackDecision({ streamSessionId: SESSION.id })])
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )
      await showingVideo(STREAM_URL)
      await openPlaybackData(user)

      const menu = await openPicker(user, screen.getByRole('button', { name: 'Settings' }))
      const row = within(menu).getByRole('menuitemradio', { name: 'Playback data' })
      expect(row).toHaveAttribute('aria-checked', 'true')
      await user.click(row)

      expect(screen.queryByRole('region', { name: 'Playback data' })).not.toBeInTheDocument()
    })

    it('shouldWaitForTheStreamWhenTheViewerOpensPlaybackDataBeforeOneAttaches', async () => {
      server.use(graphql.mutation('CreatePlaybackSession', () => new Promise(() => undefined)))
      const { user } = renderWithProviders(
        <Player playbackPlatform={withoutDecodingInfo} mediaFileId="abcd" />,
      )

      const panel = await openPlaybackData(user)

      expect(within(panel).getByText('Waiting for the stream to start.')).toBeInTheDocument()
    })
  })
})
