import { act, renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { usePlaybackFallbacks } from './usePlaybackFallbacks'

describe('usePlaybackFallbacks', () => {
  it('shouldRaiseNoAudioCautionWhenTheRefusalArrivesAfterThePickOfThePlayingTrack', () => {
    const viewing = {}
    const { result } = renderHook(() => usePlaybackFallbacks(viewing))
    act(() => result.current.pickAudio({ playing: false }))
    act(() => result.current.pickAudio({ playing: true }))

    act(() => result.current.failAudioSwitch('Commentary ends before this point.'))

    expect(result.current.cautions.audio).toBeUndefined()
    expect(result.current.announcement).toBeNull()
  })

  it('shouldCautionOnAudioWithTheWordsOfTheSwitchThatFailedWhenThePickedTrackDoesNotPlay', () => {
    const viewing = {}
    const { result } = renderHook(() => usePlaybackFallbacks(viewing))
    act(() => result.current.pickAudio({ playing: false }))

    act(() => result.current.failAudioSwitch('Commentary ends before this point.'))

    expect(result.current.cautions.audio).toBe('Commentary ends before this point.')
    expect(result.current.announcement?.text).toBe('Commentary ends before this point.')
  })

  it('shouldTakeDownTheSubtitlesCautionWhenTheViewerPicksSubtitles', () => {
    const viewing = {}
    const { result } = renderHook(() => usePlaybackFallbacks(viewing))
    act(() => result.current.failSubtitleSwitch("This subtitle track isn't available."))
    expect(result.current.cautions.subtitles).toBe("This subtitle track isn't available.")
    expect(result.current.announcement?.text).toBe("This subtitle track isn't available.")

    act(() => result.current.pickSubtitles())

    expect(result.current.cautions.subtitles).toBeUndefined()
    expect(result.current.announcement).toBeNull()
  })

  it('shouldShowTheSubtitlesFailureThatStillStandsWhenTheLaterFailureIsOver', () => {
    const viewing = {}
    const { result } = renderHook(() => usePlaybackFallbacks(viewing))
    act(() => result.current.failSubtitleSwitch("This subtitle track isn't available."))
    act(() =>
      result.current.failSubtitleAnnouncement('The list of subtitle tracks did not update.'),
    )
    expect(result.current.cautions.subtitles).toBe('The list of subtitle tracks did not update.')

    act(() => result.current.takeDownSubtitleAnnouncementCaution())

    expect(result.current.cautions.subtitles).toBe("This subtitle track isn't available.")
    expect(result.current.announcement?.text).toBe("This subtitle track isn't available.")
    act(() => result.current.takeDownSubtitleSwitchCaution())
    expect(result.current.cautions.subtitles).toBeUndefined()
  })

  it('shouldKeepTheCautionsAsTheyAreWhenNoSubtitleSwitchCautionStands', () => {
    const viewing = {}
    const { result } = renderHook(() => usePlaybackFallbacks(viewing))
    act(() => result.current.failAudioSwitch('Commentary ends before this point.'))
    const cautions = result.current.cautions

    act(() => result.current.takeDownSubtitleSwitchCaution())
    act(() => result.current.pickSubtitles())

    expect(result.current.cautions).toBe(cautions)
  })
})
