import { describe, expect, it } from 'vitest'
import { readyPlaybackSession } from '../test/playbackSession'
import { createTrackSwitchCaution } from './trackSwitchCaution'

const NAMED = "English · PGS couldn't start. Choose the subtitle track again."
const LOST = "The server didn't answer, so the subtitles didn't change."
const EARLIER_LOST = 'An earlier switch went unanswered.'

const NAMING_THE_FAILED_SWITCH = readyPlaybackSession({
  streamSession: { id: 'sess-2', streamUrl: '/stream/sess-2/master.m3u8', transcodeMode: 'REMUX' },
  trackSwitchFailure: { track: 'SUBTITLE', message: NAMED },
})

// A caution on a stream that plays and delivers none of the switched tracks.
function cautionShowing(shown: string[], streamPlays = () => true) {
  return createTrackSwitchCaution<number>({
    switched: 'SUBTITLE',
    streamPlays,
    delivers: () => false,
    onFailed: ({ words }) => shown.push(words),
    onFailedPlays: () => undefined,
  })
}

describe('createTrackSwitchCaution', () => {
  it('shouldKeepTheNamedFailuresWordsWhenTheSameSwitchsAnswerIsLostAfterwards', () => {
    const shown: string[] = []
    const caution = cautionShowing(shown)
    const trackSwitch = { track: 4, isLatest: () => true }
    caution.send(trackSwitch)
    caution.settleAtFirstFrame(caution.failureNamedIn(NAMING_THE_FAILED_SWITCH))

    caution.lose({ ...trackSwitch, words: LOST })

    expect(shown).toEqual([NAMED])
  })

  it('shouldShowTheLostWordsWhenALaterSwitchsAnswerIsLostAfterANamedFailure', () => {
    const shown: string[] = []
    const caution = cautionShowing(shown)
    let latest = 1
    caution.send({ track: 4, isLatest: () => latest === 1 })
    caution.settleAtFirstFrame(caution.failureNamedIn(NAMING_THE_FAILED_SWITCH))
    latest = 2
    caution.pick()

    caution.lose({ track: 5, isLatest: () => latest === 2, words: LOST })

    expect(shown).toEqual([NAMED, LOST])
  })

  it('shouldShowTheLatestSwitchsLostWordsWhenAnEarlierSwitchsAnswerIsLostAfterItBeforeTheFirstFrame', () => {
    const shown: string[] = []
    let plays = false
    const caution = cautionShowing(shown, () => plays)
    caution.lose({ track: 5, isLatest: () => true, words: LOST })
    caution.lose({ track: 4, isLatest: () => false, words: EARLIER_LOST })
    plays = true

    caution.settleAtFirstFrame(null)

    expect(shown).toEqual([LOST])
  })

  it('shouldShowTheLostWordsWhenALaterSwitchsAnswerIsLostBeforeTheFirstFrameOfAStreamNamingAnEarlierFailure', () => {
    const shown: string[] = []
    let plays = false
    const caution = cautionShowing(shown, () => plays)
    let latest = 1
    caution.send({ track: 4, isLatest: () => latest === 1 })
    const named = caution.failureNamedIn(NAMING_THE_FAILED_SWITCH)
    latest = 2
    caution.pick()
    caution.lose({ track: 5, isLatest: () => latest === 2, words: LOST })
    plays = true

    caution.settleAtFirstFrame(named)

    expect(shown).toEqual([LOST])
  })
})
