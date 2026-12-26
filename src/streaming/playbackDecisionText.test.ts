import { describe, expect, it } from 'vitest'
import type {
  DecisionReason,
  PlaybackDecisionFieldsFragment,
  PlaybackDelivery,
  VideoQuality,
  VideoRange,
} from '../graphql/generated/graphql'
import { H264_FULL_HD, playbackDecision } from '../test/playbackSession'
import { videoFormatDetails } from '../test/videoFormatDetails'
import { audioRows, deliveryText, placedReasons, videoRows } from './playbackDecisionText'

type AudioDelivery = NonNullable<PlaybackDecisionFieldsFragment['audio']>

const TRUEHD_AS_EAC3: AudioDelivery = {
  delivery: 'ENCODE',
  source: { codec: 'truehd', channels: 8, bitrate: 4_600_000 },
  output: { codec: 'eac3', channels: 6, bitrate: 640_000 },
}

// A Dolby Vision 2160p HEVC source sent as a 1080p HDR10 encode, its 7.1 TrueHD audio as 5.1 E-AC-3.
const ENCODED_FOR_1080P = playbackDecision({
  streamSessionId: 'sess-1',
  video: {
    delivery: 'ENCODE',
    source: {
      codec: 'hevc',
      width: 3840,
      height: 2160,
      frameRate: 23.976,
      bitrate: 61_200_000,
      videoRange: 'PQ',
      dolbyVision: true,
      details: null,
    },
    output: {
      codec: 'hevc',
      width: 1920,
      height: 1080,
      frameRate: 23.976,
      bitrate: 38_400_000,
      videoRange: 'PQ',
      dolbyVision: false,
      details: null,
    },
  },
  audio: TRUEHD_AS_EAC3,
})

function reasonsOf(
  reasons: DecisionReason[],
  {
    decision = ENCODED_FOR_1080P,
    requestedChoice = 'FULL_HD_1080P',
  }: { decision?: PlaybackDecisionFieldsFragment; requestedChoice?: VideoQuality | null } = {},
) {
  return placedReasons({ decision: { ...decision, reasons }, requestedChoice })
}

type VideoDetails = ReturnType<typeof videoFormatDetails>

const withSourceDetails = (details: Partial<VideoDetails>): PlaybackDecisionFieldsFragment => {
  const { video } = ENCODED_FOR_1080P
  return {
    ...ENCODED_FOR_1080P,
    video: { ...video, source: { ...video.source, details: videoFormatDetails(details) } },
  }
}

// An H.264 source with `details`, which the server encodes to 8-bit 4:2:0.
function h264Encode(details: Partial<VideoDetails>): PlaybackDecisionFieldsFragment {
  return playbackDecision({
    streamSessionId: 'sess-1',
    video: {
      delivery: 'ENCODE',
      source: { ...H264_FULL_HD, details: videoFormatDetails(details) },
      output: H264_FULL_HD,
    },
  })
}

// A copy that keeps Dolby Vision, as `output` describes it. No encode writes Dolby Vision.
function dolbyVisionCopy({
  source,
  output,
}: Record<'source' | 'output', VideoDetails | null>): PlaybackDecisionFieldsFragment {
  const format = ENCODED_FOR_1080P.video.source
  return playbackDecision({
    streamSessionId: 'sess-1',
    video: {
      delivery: 'COPY',
      source: { ...format, details: source },
      output: { ...format, details: output },
    },
  })
}

function dolbyVision(overrides: Partial<VideoDetails['dolbyVision']>): VideoDetails['dolbyVision'] {
  return { ...videoFormatDetails().dolbyVision, presence: 'PRESENT', ...overrides }
}

describe('playbackDecisionText', () => {
  it.each<[DecisionReason, 'video' | 'audio', string]>([
    [
      'START_TIME_CORRECTION_UNKNOWN',
      'video',
      "The server couldn't read the start time needed to copy this video, so it encodes it.",
    ],
    [
      'VIDEO_ENDS_EARLY',
      'video',
      'The video ends early, so the server holds its last frame to the end.',
    ],
    ['AUDIO_ENDS_EARLY', 'audio', 'The audio ends early, so the server adds silence to the end.'],
  ])('should explain the current server reason %s', (reason, track, text) => {
    expect(reasonsOf([reason])[track]).toEqual([text])
  })

  // Every DecisionReason in the schema's order, each with its sentence from streamarr-ux's PlaybackData.md.
  it.each<[DecisionReason, 'video' | 'audio' | 'stream', string]>([
    ['VIDEO_CODEC_NOT_DECLARED', 'video', "This device can't play the video's codec (HEVC)."],
    [
      'VIDEO_CODEC_PROFILE_NOT_DECLARED',
      'video',
      "This device plays HEVC, but not this video's profile.",
    ],
    [
      'VIDEO_CODEC_LEVEL_NOT_DECLARED',
      'video',
      "This device plays HEVC, but not this video's level.",
    ],
    ['VIDEO_BIT_DEPTH_NOT_DECLARED', 'video', "This device can't play this video's bit depth."],
    [
      'VIDEO_BIT_DEPTH_UNKNOWN',
      'video',
      "The server couldn't read this video's bit depth, so it encodes it.",
    ],
    [
      'VIDEO_PICTURE_SIZE_NOT_DECLARED',
      'video',
      "This device can't play this video's picture size.",
    ],
    ['VIDEO_FRAME_RATE_NOT_DECLARED', 'video', "This device can't play 23.976 fps video."],
    [
      'DYNAMIC_RANGE_NOT_DECLARED',
      'video',
      "This device can't show HDR10, so the server converts it.",
    ],
    ['VIEWER_CHOSE_SDR', 'video', 'You chose SDR, so the server converts this HDR10 video to SDR.'],
    [
      'DOLBY_VISION_NOT_DECLARED',
      'video',
      "This device can't play this video's Dolby Vision profile or level, so the server sends HDR10.",
    ],
    [
      'DOLBY_VISION_PROFILE_OR_LEVEL_UNKNOWN',
      'video',
      "The server couldn't read this video's Dolby Vision profile or level, so it sends HDR10.",
    ],
    ['HDR10_PLUS_NOT_DECLARED', 'video', "This device can't play HDR10+."],
    [
      'HDR10_PLUS_STRIPPED_BESIDE_DOLBY_VISION',
      'video',
      'The server keeps Dolby Vision in the stream, so it leaves out HDR10+.',
    ],
    [
      'PICTURE_ABOVE_VIEWER_LIMIT',
      'video',
      'You chose 1080p, so the server scales this 3840×2160 video down to 1080p.',
    ],
    [
      'BITRATE_ABOVE_VIEWER_LIMIT',
      'video',
      'You chose 1080p, so the server re-encodes this 61.2 Mb/s video to fit your choice.',
    ],
    [
      'BITRATE_ABOVE_UPLOAD_BUDGET',
      'video',
      "This 61.2 Mb/s video doesn't fit within the server's configured upload limit, so the server encodes it.",
    ],
    [
      'SOURCE_INTERLACED',
      'video',
      'The video is interlaced, and streaming needs progressive video.',
    ],
    [
      'VIDEO_PROPERTIES_NOT_PROBED',
      'video',
      'An older server version read this video, so the server encodes it until it reads it again.',
    ],
    [
      'DOLBY_VISION_COMPATIBILITY_DISAGREES_WITH_TRANSFER',
      'video',
      "The video's Dolby Vision data disagrees with its HDR format.",
    ],
    [
      'DOLBY_VISION_RPU_STARTS_SAMPLE',
      'video',
      "The video stores its Dolby Vision data in a way that can't be copied into the stream.",
    ],
    [
      'H264_NOT_8_BIT_4_2_0',
      'video',
      "The server can't copy H.264 in this video's bit depth or color format into the stream, so it encodes the video.",
    ],
    [
      'VIDEO_CHROMA_SUBSAMPLING_UNKNOWN',
      'video',
      "The server couldn't read this video's color format, so it encodes it.",
    ],
    [
      'SAMPLE_ENTRY_NOT_COPYABLE',
      'video',
      "The file packages its HEVC video in a sample entry that can't be copied into the stream, so the server re-encodes it.",
    ],
    [
      'VIDEO_CODEC_STRING_UNKNOWN',
      'video',
      "The server couldn't read the codec details it needs to copy this video, so it encodes it.",
    ],
    ['VIDEO_CODEC_PROFILE_UNKNOWN', 'video', "The server couldn't name the video's codec profile."],
    [
      'VIDEO_CODEC_UNKNOWN',
      'video',
      "The server couldn't name this video's codec, so it encodes it.",
    ],
    [
      'VIDEO_SOURCE_NOT_COPYABLE',
      'video',
      "The server couldn't read this video's picture details, so it encodes it.",
    ],
    [
      'KEYFRAMES_UNKNOWN',
      'video',
      "The server doesn't know where this video's keyframes are, so it encodes it.",
    ],
    [
      'KEYFRAMES_TOO_SPARSE',
      'video',
      'The keyframes are too far apart to copy this video into the stream.',
    ],
    [
      'KEYFRAME_TIMESTAMPS_INVALID',
      'video',
      "The video's keyframe times are out of order or out of range.",
    ],
    [
      'SEGMENT_EXCEEDS_CAP',
      'video',
      'Parts of this video hold too much data to copy into the stream, so the server encodes it.',
    ],
    [
      'NO_WORKER_DELIVERS_COPY',
      'video',
      'No connected transcoder can rewrite this video for copying, so the server encodes it.',
    ],
    ['AUDIO_CODEC_NOT_DECLARED', 'audio', "This device can't play TrueHD audio."],
    ['AUDIO_CHANNELS_NOT_DECLARED', 'audio', "This device can't play this audio's channel layout."],
    [
      'AUDIO_CHANNELS_UNKNOWN',
      'audio',
      "The server couldn't read this audio's channel count, and this device plays TrueHD only in mono.",
    ],
    ['AUDIO_SOURCE_NOT_COPYABLE', 'audio', "This audio's format can't be copied into the stream."],
    [
      'AUDIO_CODEC_STRING_UNKNOWN',
      'audio',
      "The server couldn't read the codec details it needs to copy this audio, so it encodes it.",
    ],
    [
      'AUDIO_BLOCK_SIZE_NOT_DECLARED',
      'audio',
      "This device can't play this FLAC audio's block size, so the server encodes the audio.",
    ],
    [
      'AUDIO_BLOCK_SIZE_UNKNOWN',
      'audio',
      "The server couldn't read this FLAC audio's block size to confirm this device can play it, so it encodes the audio.",
    ],
    [
      'AUDIO_LOWERED_FOR_BITRATE_LIMIT',
      'audio',
      'You chose 1080p, so the server lowers the audio to 640 kb/s to fit your choice.',
    ],
    [
      'SOURCE_CONTAINER_UNKNOWN',
      'stream',
      "The server couldn't name this file's container, so it streams the video.",
    ],
    [
      'DIRECT_PLAY_CONTAINER_NOT_DECLARED',
      'stream',
      "This device can't play this file directly in its container, so the server streams the video.",
    ],
    [
      'DIRECT_PLAY_SAMPLE_ENTRY_NOT_DECLARED',
      'video',
      "The server couldn't confirm that this device can play this video's sample entry directly.",
    ],
    [
      'DIRECT_PLAY_VIDEO_NOT_DECLARED',
      'video',
      "The server couldn't confirm that this device can play this file's video directly.",
    ],
    [
      'DIRECT_PLAY_AUDIO_NOT_DECLARED',
      'stream',
      "The server couldn't confirm that this device can play every audio track in this file directly.",
    ],
    [
      'DIRECT_PLAY_AUDIO_TRACK_NOT_SELECTABLE',
      'stream',
      "This device can't switch audio tracks inside a file it plays directly, so the server streams the video with the chosen audio track.",
    ],
    [
      'FORCED_IMAGE_SUBTITLE_IN_AUDIO_LANGUAGE',
      'stream',
      "This file has forced image subtitles in an audio track's language, so the server streams the video.",
    ],
    [
      'DIRECT_PLAY_SUBTITLE_TRACK_NOT_DRAWN',
      'stream',
      'This device shows these subtitles only in a stream, so the server streams the video.',
    ],
    [
      'IMAGE_SUBTITLE_BURNED_IN',
      'stream',
      'These subtitles are images, so the server draws them into the video.',
    ],
    [
      'DIRECT_PLAY_FAILED',
      'stream',
      'Direct play failed, so the server streams the video instead.',
    ],
    ['COPY_FAILED', 'stream', 'The copy failed, so the server encodes the video instead.'],
    [
      'ENCODE_FAILED',
      'stream',
      'The encode failed, so the server encodes the video in another format.',
    ],
    [
      'DOLBY_VISION_COPY_FAILED',
      'stream',
      'The Dolby Vision copy failed, so the server sends the video without Dolby Vision.',
    ],
    [
      'HARDWARE_ENCODER_FAILED',
      'stream',
      'The hardware encoder failed, so the server encodes the video in software.',
    ],
    [
      'COPIED_AUDIO_WITHOUT_SAMPLES',
      'stream',
      'The copied audio had no sound, so the server restarted the stream without copying it.',
    ],
    [
      'LOWER_VARIANT_FAILED',
      'stream',
      'A lower quality of this video failed, so the server restarted the stream without it.',
    ],
  ])('shouldPlaceAndNameTheReasonWhenTheServerNames(%s)', (reason, track, sentence) => {
    expect(reasonsOf([reason])).toEqual({ stream: [], video: [], audio: [], [track]: [sentence] })
  })

  it.each<[string, DecisionReason, Partial<VideoDetails>, string]>([
    [
      'Main 10',
      'VIDEO_CODEC_PROFILE_NOT_DECLARED',
      { codecProfile: 'HEVC_MAIN_10' },
      'This device plays HEVC, but not the Main 10 profile.',
    ],
    [
      'level 6.1',
      'VIDEO_CODEC_LEVEL_NOT_DECLARED',
      { codecLevel: 61 },
      'This device plays HEVC, but not level 6.1.',
    ],
    [
      'level 4',
      'VIDEO_CODEC_LEVEL_NOT_DECLARED',
      { codecLevel: 40 },
      'This device plays HEVC, but not level 4.',
    ],
    [
      '10-bit',
      'VIDEO_BIT_DEPTH_NOT_DECLARED',
      { bitDepth: 10 },
      "This device can't play 10-bit video.",
    ],
    [
      'Dolby Vision 7',
      'DOLBY_VISION_NOT_DECLARED',
      { dolbyVision: dolbyVision({ profile: 7, level: 6, baseLayerCompatibilityId: 6 }) },
      "This device can't play Dolby Vision profile 7 at level 6, so the server sends HDR10.",
    ],
    [
      'the lowest Dolby Vision level',
      'DOLBY_VISION_NOT_DECLARED',
      { dolbyVision: dolbyVision({ profile: 8, level: 1, baseLayerCompatibilityId: 1 }) },
      "This device can't play Dolby Vision profile 8.1 at level 1, so the server sends HDR10.",
    ],
    [
      'the highest Dolby Vision level',
      'DOLBY_VISION_NOT_DECLARED',
      { dolbyVision: dolbyVision({ profile: 8, level: 13, baseLayerCompatibilityId: 1 }) },
      "This device can't play Dolby Vision profile 8.1 at level 13, so the server sends HDR10.",
    ],
  ])('shouldNameTheRefusedValueWhenTheServerSends(%s)', (_sent, reason, details, sentence) => {
    expect(reasonsOf([reason], { decision: withSourceDetails(details) }).video).toEqual([sentence])
  })

  it.each<[string, DecisionReason, Partial<VideoDetails>, string]>([
    [
      'a profile this app does not know',
      'VIDEO_CODEC_PROFILE_NOT_DECLARED',
      { codecProfile: '%future added value' },
      "This device plays HEVC, but not this video's profile.",
    ],
    [
      'no codec level',
      'VIDEO_CODEC_LEVEL_NOT_DECLARED',
      { codecProfile: 'HEVC_MAIN_10' },
      "This device plays HEVC, but not this video's level.",
    ],
    [
      'no bit depth',
      'VIDEO_BIT_DEPTH_NOT_DECLARED',
      { codecProfile: 'HEVC_MAIN_10' },
      "This device can't play this video's bit depth.",
    ],
    [
      'a Dolby Vision profile without a level',
      'DOLBY_VISION_NOT_DECLARED',
      { dolbyVision: dolbyVision({ profile: 7 }) },
      "This device can't play this video's Dolby Vision profile or level, so the server sends HDR10.",
    ],
    [
      'a Dolby Vision level without a profile',
      'DOLBY_VISION_NOT_DECLARED',
      { dolbyVision: dolbyVision({ level: 6 }) },
      "This device can't play this video's Dolby Vision profile or level, so the server sends HDR10.",
    ],
    [
      'a Dolby Vision level below the lowest',
      'DOLBY_VISION_NOT_DECLARED',
      { dolbyVision: dolbyVision({ profile: 8, level: 0, baseLayerCompatibilityId: 1 }) },
      "This device can't play this video's Dolby Vision profile or level, so the server sends HDR10.",
    ],
    [
      'a Dolby Vision level above the highest',
      'DOLBY_VISION_NOT_DECLARED',
      { dolbyVision: dolbyVision({ profile: 8, level: 14, baseLayerCompatibilityId: 1 }) },
      "This device can't play this video's Dolby Vision profile or level, so the server sends HDR10.",
    ],
  ])('shouldNameThePropertyAloneWhenTheServerSends(%s)', (_sent, reason, details, sentence) => {
    expect(reasonsOf([reason], { decision: withSourceDetails(details) }).video).toEqual([sentence])
  })

  it.each<[string, Partial<VideoDetails>, string]>([
    ['10-bit 4:2:0', { bitDepth: 10, chromaSubsampling: 'CHROMA_420' }, '10-bit H.264'],
    ['8-bit 4:2:2', { bitDepth: 8, chromaSubsampling: 'CHROMA_422' }, '4:2:2 H.264'],
    ['10-bit 4:2:2', { bitDepth: 10, chromaSubsampling: 'CHROMA_422' }, '10-bit 4:2:2 H.264'],
    ['8-bit monochrome', { bitDepth: 8, chromaSubsampling: 'MONOCHROME' }, 'monochrome H.264'],
    [
      '10-bit monochrome',
      { bitDepth: 10, chromaSubsampling: 'MONOCHROME' },
      '10-bit monochrome H.264',
    ],
    [
      '8-bit 4:2:0',
      { bitDepth: 8, chromaSubsampling: 'CHROMA_420' },
      "H.264 in this video's bit depth or color format",
    ],
    [
      'a bit depth without a color format',
      { bitDepth: 10 },
      "H.264 in this video's bit depth or color format",
    ],
    [
      'a color format without a bit depth',
      { chromaSubsampling: 'CHROMA_422' },
      "H.264 in this video's bit depth or color format",
    ],
  ])('shouldNameOnlyWhatKeepsH264FromACopyWhenTheServerSends(%s)', (_sent, details, refused) => {
    expect(reasonsOf(['H264_NOT_8_BIT_4_2_0'], { decision: h264Encode(details) }).video).toEqual([
      `The server can't copy ${refused} into the stream, so it encodes the video.`,
    ])
  })

  it('shouldNameTheChosenSizeFromTheOutputWhenTheChoiceNamesNoSize', () => {
    expect(reasonsOf(['PICTURE_ABOVE_VIEWER_LIMIT'], { requestedChoice: 'AUTO' }).video).toEqual([
      'You chose Auto, so the server scales this 3840×2160 video down to 1080p.',
    ])
  })

  it('shouldNameTheViewerInPlaceOfTheChoiceWhenTheReaderDoesNotKnowTheChoice', () => {
    expect(
      reasonsOf(
        [
          'PICTURE_ABOVE_VIEWER_LIMIT',
          'BITRATE_ABOVE_VIEWER_LIMIT',
          'AUDIO_LOWERED_FOR_BITRATE_LIMIT',
        ],
        { requestedChoice: null },
      ),
    ).toEqual({
      stream: [],
      video: [
        'The viewer chose a lower quality, so the server scales this 3840×2160 video down to 1080p.',
        'The viewer chose a lower quality, so the server re-encodes this 61.2 Mb/s video to fit their choice.',
      ],
      audio: [
        'The viewer chose a lower quality, so the server lowers the audio to 640 kb/s to fit their choice.',
      ],
    })
  })

  it('shouldNameTheChoiceAsSentWhenTheAppHasNoLabelForIt', () => {
    expect(
      reasonsOf(['PICTURE_ABOVE_VIEWER_LIMIT'], { requestedChoice: 'EIGHT_K' as VideoQuality })
        .video,
    ).toEqual(['You chose EIGHT_K, so the server scales this 3840×2160 video down to 1080p.'])
  })

  it('shouldLeaveOutAFigureTheProbeDidNotFindWhenAReasonNamesIt', () => {
    const { video } = ENCODED_FOR_1080P
    const decision = {
      ...ENCODED_FOR_1080P,
      video: { ...video, source: { ...video.source, frameRate: null, bitrate: null } },
      audio: { ...TRUEHD_AS_EAC3, output: { ...TRUEHD_AS_EAC3.output, bitrate: null } },
    }

    expect(
      reasonsOf(
        [
          'VIDEO_FRAME_RATE_NOT_DECLARED',
          'BITRATE_ABOVE_VIEWER_LIMIT',
          'BITRATE_ABOVE_UPLOAD_BUDGET',
          'AUDIO_LOWERED_FOR_BITRATE_LIMIT',
        ],
        { decision },
      ),
    ).toEqual({
      stream: [],
      video: [
        "This device can't play this video's frame rate.",
        'You chose 1080p, so the server re-encodes this video to fit your choice.',
        "This video doesn't fit within the server's configured upload limit, so the server encodes it.",
      ],
      audio: ["You chose 1080p, so the server lowers the audio's bitrate to fit your choice."],
    })
  })

  it('shouldNameTheDolbyVisionConversionWhenTheOutputKeepsDolbyVision', () => {
    const decision = dolbyVisionCopy({ source: null, output: null })

    expect(
      reasonsOf(['DOLBY_VISION_NOT_DECLARED', 'DOLBY_VISION_PROFILE_OR_LEVEL_UNKNOWN'], {
        decision,
      }).video,
    ).toEqual([
      "This device can't play this video's Dolby Vision profile or level, so the server sends another Dolby Vision profile.",
      "The server couldn't read this video's Dolby Vision profile or level, so it sends another Dolby Vision profile.",
    ])
  })

  it.each<[DecisionReason, number | null, string]>([
    [
      'DOLBY_VISION_NOT_DECLARED',
      6,
      "This device can't play Dolby Vision profile 7 at level 6, so the server sends Dolby Vision profile 8.1.",
    ],
    [
      'DOLBY_VISION_PROFILE_OR_LEVEL_UNKNOWN',
      null,
      "The server couldn't read this video's Dolby Vision profile or level, so it sends Dolby Vision profile 8.1.",
    ],
  ])(
    'shouldNameTheDolbyVisionProfileThatTheServerSendsWhenTheOutputNamesIt(%s)',
    (reason, level, sentence) => {
      const decision = dolbyVisionCopy({
        source: videoFormatDetails({
          dolbyVision: dolbyVision({ profile: 7, level, baseLayerCompatibilityId: 6 }),
        }),
        output: videoFormatDetails({
          dolbyVision: dolbyVision({ profile: 8, level: 6, baseLayerCompatibilityId: 1 }),
          bitstreamRewrites: ['CONVERT_DOLBY_VISION_PROFILE_7_TO_8_1'],
        }),
      })

      expect(reasonsOf([reason], { decision }).video).toEqual([sentence])
    },
  )

  it('shouldNameTheSourceBaseAloneWhenTheDeviceCannotShowItsRange', () => {
    const { video } = ENCODED_FOR_1080P
    const decision = {
      ...ENCODED_FOR_1080P,
      video: { ...video, source: { ...video.source, videoRange: 'SDR' as const } },
    }

    expect(reasonsOf(['DYNAMIC_RANGE_NOT_DECLARED'], { decision }).video).toEqual([
      "This device can't show SDR, so the server converts it.",
    ])
  })

  it('shouldPutEachReasonAboutTheWholeFileOnTheStreamLineWhenTheServerNamesSeveral', () => {
    expect(
      reasonsOf([
        'DIRECT_PLAY_CONTAINER_NOT_DECLARED',
        'VIDEO_CODEC_NOT_DECLARED',
        'DIRECT_PLAY_AUDIO_NOT_DECLARED',
      ]).stream,
    ).toEqual([
      "This device can't play this file directly in its container, so the server streams the video.",
      "The server couldn't confirm that this device can play every audio track in this file directly.",
    ])
  })

  it('shouldKeepTheReasonAboutEveryAudioTrackWhenTheDecisionHasNoAudio', () => {
    const decision = { ...ENCODED_FOR_1080P, audio: null }

    expect(reasonsOf(['DIRECT_PLAY_AUDIO_NOT_DECLARED'], { decision }).stream).toEqual([
      "The server couldn't confirm that this device can play every audio track in this file directly.",
    ])
  })

  it('shouldNameOnlyTheProfileWhenTheBitDepthBelongsToIt', () => {
    expect(
      reasonsOf(['VIDEO_CODEC_PROFILE_NOT_DECLARED', 'VIDEO_BIT_DEPTH_NOT_DECLARED']).video,
    ).toEqual(["This device plays HEVC, but not this video's profile."])
  })

  it('shouldSayThatTheServerCopiesTheVideoWhenACopyFollowsAFailedEncode', () => {
    const { video } = ENCODED_FOR_1080P
    const decision = {
      ...ENCODED_FOR_1080P,
      video: { ...video, delivery: 'COPY' as const, output: video.source },
    }

    expect(reasonsOf(['ENCODE_FAILED'], { decision })).toEqual({
      stream: ['The encode failed, so the server copies the video instead.'],
      video: [],
      audio: [],
    })
  })

  it('shouldNameOnlyTheOlderServerVersionWhenItAlsoLeftOutThePictureDetails', () => {
    expect(reasonsOf(['VIDEO_SOURCE_NOT_COPYABLE', 'VIDEO_PROPERTIES_NOT_PROBED']).video).toEqual([
      'An older server version read this video, so the server encodes it until it reads it again.',
    ])
  })

  it('shouldSayOnceThatAReasonIsNewWhenTheServerAddsSeveral', () => {
    expect(
      reasonsOf([
        'A_REASON_ADDED_LATER' as DecisionReason,
        'COPY_FAILED',
        'ANOTHER_REASON_ADDED_LATER' as DecisionReason,
      ]).stream,
    ).toEqual([
      "The server gave a reason that's new to this app.",
      'The copy failed, so the server encodes the video instead.',
    ])
  })

  it('shouldNameAReasonThisAppDoesNotKnowOnTheStreamLineWhenTheServerAddsOne', () => {
    expect(reasonsOf(['A_REASON_ADDED_LATER' as DecisionReason]).stream).toEqual([
      "The server gave a reason that's new to this app.",
    ])
  })

  it('shouldPlaceTheVideoReasonsAndLeaveOutAnAudioReasonWhenTheDecisionHasNoAudio', () => {
    const decision = { ...ENCODED_FOR_1080P, audio: null }

    expect(
      reasonsOf(['VIDEO_CODEC_NOT_DECLARED', 'AUDIO_CODEC_NOT_DECLARED'], { decision }),
    ).toEqual({
      stream: [],
      video: ["This device can't play the video's codec (HEVC)."],
      audio: [],
    })
  })

  it('shouldMarkTheRowsAnEncodeChangesWhenItBuildsTheVideoTable', () => {
    expect(videoRows(ENCODED_FOR_1080P.video)).toEqual([
      { name: 'Codec', original: 'HEVC', playing: 'HEVC', changed: false },
      { name: 'HDR', original: 'Dolby Vision', playing: 'HDR10', changed: true },
      { name: 'Resolution', original: '3840×2160', playing: '1920×1080', changed: true },
      { name: 'Frame rate', original: '23.976', playing: '23.976', changed: false },
      { name: 'Bitrate', original: '61.2 Mb/s', playing: '38.4 Mb/s', changed: true },
    ])
  })

  it('shouldSayUnknownForAFigureTheProbeDidNotFindWhenItBuildsTheVideoTable', () => {
    const format = { ...ENCODED_FOR_1080P.video.output, frameRate: null, bitrate: null }

    expect(videoRows({ delivery: 'COPY', source: format, output: format })).toEqual([
      { name: 'Codec', original: 'HEVC', playing: 'HEVC', changed: false },
      { name: 'HDR', original: 'HDR10', playing: 'HDR10', changed: false },
      { name: 'Resolution', original: '1920×1080', playing: '1920×1080', changed: false },
      { name: 'Frame rate', original: 'Unknown', playing: 'Unknown', changed: false },
      { name: 'Bitrate', original: 'Unknown', playing: 'Unknown', changed: false },
    ])
  })

  it('shouldShowARangeAndACodecThisAppHasNoNameForAsTheServerNamesThem', () => {
    const format = {
      ...ENCODED_FOR_1080P.video.output,
      codec: 'vvc',
      videoRange: 'A_RANGE_ADDED_LATER' as VideoRange,
    }
    const added = 'A_RANGE_ADDED_LATER'

    expect(videoRows({ delivery: 'COPY', source: format, output: format }).slice(0, 2)).toEqual([
      { name: 'Codec', original: 'vvc', playing: 'vvc', changed: false },
      { name: 'HDR', original: added, playing: added, changed: false },
    ])
  })

  it.each<[number | null, string]>([
    [2, '2'],
    [6, '6'],
    [null, 'Unknown'],
  ])('shouldShowTheChannelCountTheServerSendsWhenTheAudioHas(%s)', (channels, shown) => {
    const format = { codec: 'flac', channels, bitrate: null }

    expect(audioRows({ delivery: 'COPY', source: format, output: format })).toEqual([
      { name: 'Codec', original: 'FLAC', playing: 'FLAC', changed: false },
      { name: 'Channels', original: shown, playing: shown, changed: false },
      { name: 'Bitrate', original: 'Unknown', playing: 'Unknown', changed: false },
    ])
  })

  it('shouldSayUnknownForACodecTheProbeDidNotNameWhenItBuildsTheTables', () => {
    const video = { ...ENCODED_FOR_1080P.video.source, codec: 'unknown' }
    const audio = { codec: 'unknown', channels: null, bitrate: null }

    expect(videoRows({ delivery: 'ENCODE', source: video, output: video })[0]).toEqual({
      name: 'Codec',
      original: 'Unknown',
      playing: 'Unknown',
      changed: false,
    })
    expect(audioRows({ delivery: 'ENCODE', source: audio, output: audio })[0]).toEqual({
      name: 'Codec',
      original: 'Unknown',
      playing: 'Unknown',
      changed: false,
    })
  })

  it('shouldMarkTheRowsAnEncodeChangesWhenItBuildsTheAudioTable', () => {
    expect(audioRows(TRUEHD_AS_EAC3)).toEqual([
      { name: 'Codec', original: 'TrueHD', playing: 'E-AC-3', changed: true },
      { name: 'Channels', original: '8', playing: '6', changed: true },
      { name: 'Bitrate', original: '4.6 Mb/s', playing: '640 kb/s', changed: true },
    ])
  })

  it('shouldNameADeliveryThisAppDoesNotKnowWhenTheServerAddsOne', () => {
    expect(deliveryText('A_DELIVERY_ADDED_LATER' as PlaybackDelivery)).toBe('Another delivery')
  })
})
