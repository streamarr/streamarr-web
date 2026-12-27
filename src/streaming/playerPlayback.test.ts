import { HttpResponse, graphql } from 'msw'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  ClientCapabilityDeclarationInput,
  CreatePlaybackSessionMutation,
  PlaybackSessionFieldsFragment,
  ReportStreamSessionTimelineMutation,
  ReportStreamSessionTimelineMutationVariables,
} from '../graphql/generated/graphql'
import { createApolloClient } from '../graphql/client'
import { hls, resetFakeHls } from '../test/fakeHls'
import { type FakeTextTrack, giveElementTracks, listTracks } from '../test/mediaTracks'
import { MINIMAL_DECLARATION } from '../test/playbackCapabilities'
import {
  destroyedPlaybackSession,
  readyDirectPlaySession,
  readyPlaybackSession,
} from '../test/playbackSession'
import { server } from '../test/server'
import type { DynamicRangeChoice } from './hlsVideoPreference'
import type { PlaybackListener } from './playbackChanges'
import { type PlayerPlayback, type SourcePhase, startPlayerPlayback } from './playerPlayback'
import type { TrackSource } from './trackSources'

vi.mock('hls.js', async () => (await import('../test/fakeHls')).hlsModule)

const STREAM_URL = '/api/stream/pq/multivariant.m3u8?t=playback-token'
const PQ_SESSION = {
  id: 'sess-pq',
  streamUrl: STREAM_URL,
  transcodeMode: 'REMUX',
  videoRange: 'PQ',
} as const

const [SDR_ENTRY] = MINIMAL_DECLARATION.video

// A browser on an HDR display: H.264 in SDR, and HEVC Main 10 on a PQ base.
const PQ_DECLARATION: ClientCapabilityDeclarationInput = {
  ...MINIMAL_DECLARATION,
  video: [
    SDR_ENTRY,
    {
      ...SDR_ENTRY,
      codecFamily: 'HEVC',
      codecProfiles: [{ profile: 'HEVC_MAIN_10', maxLevel: 51 }],
      maxBitDepth: 10,
      compatibleBases: ['PQ'],
    },
  ],
}

const PREFERRING_PQ = { preferHDR: true, allowedVideoRanges: ['SDR', 'PQ'] }
const SDR_ONLY = { preferHDR: false, allowedVideoRanges: ['SDR'] }

function created(playbackSession: PlaybackSessionFieldsFragment): {
  data: CreatePlaybackSessionMutation
} {
  return { data: { createPlaybackSession: { playbackSession, userErrors: [] } } }
}

// jsdom's media element has no timeline and cannot load or play. Own currentTime, readyState and
// paused let a test move the playhead, load the stream and press play; load() rewinds the element
// as a browser does when hls.js releases it.
function fakeMedia(): HTMLVideoElement {
  const video = document.createElement('video')
  Object.defineProperty(video, 'currentTime', { writable: true, value: 0 })
  Object.defineProperty(video, 'paused', { writable: true, value: true })
  Object.defineProperty(video, 'readyState', { writable: true, value: 0 })
  Object.defineProperty(video, 'play', {
    value: () => {
      setPaused(video, false)
      return Promise.resolve()
    },
  })
  Object.defineProperty(video, 'pause', { value: () => setPaused(video, true) })
  Object.defineProperty(video, 'load', {
    value: () => {
      Object.assign(video, { currentTime: 0, readyState: HTMLMediaElement.HAVE_NOTHING })
      setPaused(video, true)
    },
  })
  return video
}

function setPaused(video: HTMLVideoElement, paused: boolean) {
  if (video.paused === paused) return
  Object.assign(video, { paused })
  video.dispatchEvent(new Event(paused ? 'pause' : 'play'))
}

function loadMetadata(video: HTMLVideoElement) {
  Object.assign(video, { readyState: HTMLMediaElement.HAVE_METADATA })
  video.dispatchEvent(new Event('loadedmetadata'))
}

function playheadAt(video: HTMLVideoElement, seconds: number) {
  Object.assign(video, { currentTime: seconds })
  video.dispatchEvent(new Event('timeupdate'))
}

const REPLACEMENT = {
  id: 'sess-replacement',
  streamUrl: '/api/stream/replacement/multivariant.m3u8?t=playback-token',
  transcodeMode: 'REMUX',
} as const

// A failure hls.js gives up on, such as a network error with no response.
function raiseHlsFatalError() {
  const onError = hls.on.mock.calls.findLast(([event]) => event === 'hlsError')?.[1]
  expect(onError).toBeTypeOf('function')
  onError?.('hlsError', { fatal: true, type: 'networkError' })
}

describe('startPlayerPlayback', () => {
  let playback: PlayerPlayback | undefined
  // Each playback session the player created and each one it destroyed, so a test ends only once
  // the player has released every session.
  let sessions = { created: 0, destroyed: 0 }

  // Starts the playback of `session`, created for the declaration `declaration` the browser makes.
  function startPlaying({
    video,
    declaration = PQ_DECLARATION,
    session = Promise.resolve(created(readyPlaybackSession({ streamSession: PQ_SESSION }))),
    startPositionSeconds,
    onSourcePhase = vi.fn(),
    dynamicRange = 'HDR',
    followChanges = () => () => undefined,
  }: {
    video: HTMLVideoElement
    declaration?: ClientCapabilityDeclarationInput
    session?: Promise<{ data: CreatePlaybackSessionMutation }>
    startPositionSeconds?: number
    onSourcePhase?: (phase: SourcePhase) => void
    dynamicRange?: DynamicRangeChoice
    followChanges?: (listener: PlaybackListener) => () => void
  }): PlayerPlayback {
    playback = startPlayerPlayback({
      video,
      startPositionSeconds,
      client: createApolloClient(vi.fn()),
      declareCapabilities: () => Promise.resolve(declaration),
      createPlaybackSession: () => {
        sessions.created += 1
        return session
      },
      dynamicRange,
      onSourcePhase,
      onOutputShown: vi.fn(),
      onAudioSwitchFailed: vi.fn(),
      onFailedAudioSwitchPlays: vi.fn(),
      onSubtitleSwitchFailed: vi.fn(),
      onFailedSubtitleSwitchPlays: vi.fn(),
      failedSubtitleSwitch: () => null,
      onSubtitleRenditionFailed: vi.fn(),
      onSubtitleRenditionLoaded: vi.fn(),
      followChanges,
    })
    return playback
  }

  // Starts the playback of `session` and resolves the tracks of the stream it attaches.
  function attachedTracks(
    video: HTMLVideoElement,
    session: PlaybackSessionFieldsFragment,
  ): Promise<TrackSource> {
    return new Promise((resolve) => {
      startPlaying({
        video,
        session: Promise.resolve(created(session)),
        onSourcePhase: (phase) => {
          if (phase.at === 'attached') resolve(phase.tracks)
        },
      })
    })
  }

  // Plays the stream from `seconds`, as hls.js does once it has loaded the stream's metadata.
  async function playingFrom(video: HTMLVideoElement, seconds: number) {
    await vi.waitFor(() => expect(hls.loadSource).toHaveBeenCalledOnce())
    loadMetadata(video)
    playheadAt(video, seconds)
    await vi.waitFor(() => expect(video.paused).toBe(false))
  }

  beforeEach(() => {
    vi.clearAllMocks()
    resetFakeHls()
    server.use(
      graphql.mutation('ReportStreamSessionTimeline', () =>
        HttpResponse.json({ data: { reportStreamSessionTimeline: true } }),
      ),
      graphql.mutation('DestroyPlaybackSession', ({ variables }) => {
        sessions.destroyed += 1
        return HttpResponse.json({
          data: { destroyPlaybackSession: destroyedPlaybackSession(variables) },
        })
      }),
    )
    sessions = { created: 0, destroyed: 0 }
  })

  afterEach(async () => {
    playback?.stop()
    playback = undefined
    await vi.waitFor(() => expect(sessions.destroyed).toBe(sessions.created))
  })

  it.each([13, 20])(
    'shouldFinishWithoutLoadingMediaWhenStartingAtOrPastTheKnownEnd (%s)',
    async (startPositionSeconds) => {
      const reports: { state: string; positionSeconds: number }[] = []
      server.use(
        graphql.mutation<
          ReportStreamSessionTimelineMutation,
          ReportStreamSessionTimelineMutationVariables
        >('ReportStreamSessionTimeline', ({ variables }) => {
          reports.push({ state: variables.state, positionSeconds: variables.positionSeconds })
          return HttpResponse.json({ data: { reportStreamSessionTimeline: true } })
        }),
      )
      const video = fakeMedia()
      startPlaying({
        video,
        startPositionSeconds,
        session: Promise.resolve(
          created(
            readyPlaybackSession({
              streamSession: { ...PQ_SESSION, mediaEndSeconds: 13 },
            }),
          ),
        ),
      })

      await vi.waitFor(() =>
        expect(reports).toContainEqual({ state: 'STOPPED', positionSeconds: 13 }),
      )
      expect(video.paused).toBe(true)
      expect(hls.loadSource).not.toHaveBeenCalled()
    },
  )

  it('shouldCreatePlaybackFromTheBeginningWhenPlayingAfterACompletedResume', async () => {
    const video = fakeMedia()
    const starts: (number | undefined)[] = []
    const onSourcePhase = vi.fn()
    playback = startPlayerPlayback({
      video,
      client: createApolloClient(vi.fn()),
      declareCapabilities: () => Promise.resolve(PQ_DECLARATION),
      startPositionSeconds: 20,
      createPlaybackSession: ({ startPositionSeconds }) => {
        sessions.created += 1
        starts.push(startPositionSeconds)
        return Promise.resolve(
          created(
            readyPlaybackSession({
              streamSession: {
                ...PQ_SESSION,
                mediaEndSeconds: 13,
              },
            }),
          ),
        )
      },
      dynamicRange: 'HDR',
      onSourcePhase,
      onOutputShown: vi.fn(),
      onAudioSwitchFailed: vi.fn(),
      onFailedAudioSwitchPlays: vi.fn(),
      onSubtitleSwitchFailed: vi.fn(),
      onFailedSubtitleSwitchPlays: vi.fn(),
      failedSubtitleSwitch: () => null,
      onSubtitleRenditionFailed: vi.fn(),
      onSubtitleRenditionLoaded: vi.fn(),
      followChanges: () => () => undefined,
    })
    await vi.waitFor(() => expect(onSourcePhase).toHaveBeenCalledWith({ at: 'ended' }))

    await video.play()

    await vi.waitFor(() => expect(starts).toEqual([20, undefined]))
    await playingFrom(video, 0)
    expect(sessions.destroyed).toBe(1)
  })

  it.each([
    { path: 'Hls', session: readyPlaybackSession({ streamSession: PQ_SESSION }) },
    {
      path: 'File',
      session: readyDirectPlaySession({
        streamSession: {
          id: 'sess-file',
          streamUrl: '/api/stream/file/source.mp4?t=playback-token',
        },
      }),
    },
  ])('shouldLeaveTheTracksTheElementListsAloneOnceThePlaybackStops$path', async ({ session }) => {
    hls.supported = false
    const video = fakeMedia()
    const { textTracks } = giveElementTracks(video, {})
    const tracks = await attachedTracks(video, session)
    tracks.selectSubtitles(null)
    playback?.stop()
    const forced: FakeTextTrack = {
      kind: 'forced',
      label: 'English Forced',
      language: 'en',
      mode: 'showing',
    }

    listTracks(textTracks, [forced])

    expect(forced.mode).toBe('showing')
  })

  describe('videoPreference', () => {
    it('shouldStartHlsJsPreferringTheDeclaredHdrRangesWhenTheViewerHasNotChosen', async () => {
      startPlaying({ video: fakeMedia() })

      await vi.waitFor(() => expect(hls.loadSource).toHaveBeenCalledWith(STREAM_URL))
      expect(hls.config?.videoPreference).toEqual(PREFERRING_PQ)
    })

    it('shouldStartHlsJsOnSdrOnlyWhenTheDeclarationListsNoHdrRange', async () => {
      startPlaying({ video: fakeMedia(), declaration: MINIMAL_DECLARATION })

      await vi.waitFor(() => expect(hls.loadSource).toHaveBeenCalledWith(STREAM_URL))
      expect(hls.config?.videoPreference).toEqual(SDR_ONLY)
    })
  })

  describe('declaresHdr', () => {
    // A browser that plays no HLS: each entry plays only from the file, HEVC Main 10 on a PQ base
    // included.
    const DIRECT_PLAY_ONLY: ClientCapabilityDeclarationInput = {
      ...PQ_DECLARATION,
      video: PQ_DECLARATION.video.map((entry) => ({
        ...entry,
        hls: false,
        directPlayContainers: ['MP4'],
      })),
    }

    it('shouldDeclareHdrWhenOnlyTheFilePlaysTheHdrRange', async () => {
      const attached = new Promise<SourcePhase>((resolve) => {
        startPlaying({
          video: fakeMedia(),
          declaration: DIRECT_PLAY_ONLY,
          session: Promise.resolve(
            created(
              readyDirectPlaySession({
                streamSession: {
                  id: 'sess-file',
                  streamUrl: '/api/stream/file/source.mp4?t=playback-token',
                  videoRange: 'PQ',
                },
              }),
            ),
          ),
          onSourcePhase: (phase) => {
            if (phase.at === 'attached') resolve(phase)
          },
        })
      })

      expect(await attached).toMatchObject({ declaresHdr: true })
    })
  })

  describe('startPosition', () => {
    it('shouldLoadFromTheStartPositionWhenANewPlaybackIsGivenOne', async () => {
      startPlaying({ video: fakeMedia(), startPositionSeconds: 603 })

      await vi.waitFor(() => expect(hls.loadSource).toHaveBeenCalledWith(STREAM_URL))
      expect(hls.config?.startPosition).toBe(603)
    })

    it('shouldLoadFromWhereThePlaylistStartsWhenANewPlaybackIsGivenNoStartPosition', async () => {
      startPlaying({ video: fakeMedia() })

      await vi.waitFor(() => expect(hls.loadSource).toHaveBeenCalledWith(STREAM_URL))
      expect(hls.config?.startPosition).toBe(-1)
    })

    it('shouldLoadFromThePlayheadWhenAStreamSessionReplacesOneThatStartedElsewhere', async () => {
      const video = fakeMedia()
      let publish: PlaybackListener['onChange'] = () => undefined
      startPlaying({
        video,
        startPositionSeconds: 603,
        followChanges: ({ onChange }) => {
          publish = onChange
          return () => undefined
        },
      })
      await playingFrom(video, 120)

      publish(readyPlaybackSession({ id: `playback-${PQ_SESSION.id}`, streamSession: REPLACEMENT }))

      expect(hls.loadSource).toHaveBeenLastCalledWith(REPLACEMENT.streamUrl)
      expect(hls.config?.startPosition).toBe(120)
    })
  })

  describe('switchSubtitleTrack', () => {
    it('shouldLeaveTheStreamPlayingWithoutAskingTheServerWhenAnotherStreamSessionPlaysNow', async () => {
      const switches: unknown[] = []
      server.use(
        graphql.mutation('SwitchPlaybackSubtitleTrack', ({ variables }) => {
          switches.push(variables)
          return HttpResponse.json({
            data: { switchPlaybackSubtitleTrack: { playbackSession: null, userErrors: [] } },
          })
        }),
      )
      const video = fakeMedia()
      const playing = startPlaying({ video })
      await playingFrom(video, 120)

      await playing.switchSubtitleTrack({
        streamSessionId: 'an-earlier-stream-session',
        subtitleTrackPosition: 3,
      })

      expect(switches).toEqual([])
      expect(hls.loadSource).toHaveBeenCalledOnce()
    })
  })

  describe('dynamicRange', () => {
    it('shouldStartHlsJsOnSdrOnlyWhenTheViewerChoseSdr', async () => {
      startPlaying({ video: fakeMedia(), dynamicRange: 'SDR' })

      await vi.waitFor(() => expect(hls.loadSource).toHaveBeenCalledWith(STREAM_URL))
      expect(hls.config?.videoPreference).toEqual(SDR_ONLY)
    })

    it('shouldKeepTheChoiceWhenThePageReturnsFromTheBackForwardCache', async () => {
      const video = fakeMedia()
      startPlaying({ video, dynamicRange: 'SDR' })
      await playingFrom(video, 120)

      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }))
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))

      await vi.waitFor(() => expect(hls.loadSource).toHaveBeenCalledTimes(2))
      expect(hls.config?.videoPreference).toEqual(SDR_ONLY)
    })
  })

  describe('resumePoint', () => {
    it('shouldStayWhereTheViewerWasPlayingWhenTheFailedStreamIsReleased', async () => {
      const video = fakeMedia()
      // Releasing the stream rewinds and pauses the element, as a browser does.
      hls.destroy.mockImplementationOnce(() => video.load())
      const playback = startPlaying({ video })
      await playingFrom(video, 120)

      raiseHlsFatalError()

      expect(video).toMatchObject({ currentTime: 0, paused: true })
      expect(playback.resumePoint()).toEqual({ position: 120, playing: true })
    })
  })
})
