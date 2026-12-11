import type { PlaybackSessionFieldsFragment, SwitchedTrack } from '../graphql/generated/graphql'

/** A switch that a pick sent: the track it asks for, and whether no later pick has replaced it. */
export interface TrackSwitch<Track> {
  track: Track
  isLatest: () => boolean
}

/** A switch that failed, or may have failed, and its caution's words. */
export interface FailedTrackSwitch<Track> extends TrackSwitch<Track> {
  words: string
}

/** The caution on one track's control about the switches of that track. */
export interface TrackSwitchCaution<Track> {
  /** Hears a pick that needs a switch: an earlier switch's caution then answers no pick. */
  pick: () => void
  /** Hears the switch sent last, which a stream that names a failed switch of the track names. */
  send: (sent: TrackSwitch<Track>) => void
  /** Cautions in the switch's words while the switch is still the latest pick's. */
  fail: (failed: FailedTrackSwitch<Track>) => void
  /** Waits until a stream that plays shows whether the server made a switch whose answer was lost. */
  lose: (lost: FailedTrackSwitch<Track>) => void
  /** The switch sent last, when the playback session names a failed switch of the track (ADR 0106). */
  failureNamedIn: (playback: PlaybackSessionFieldsFragment) => FailedTrackSwitch<Track> | null
  /** Settles the caution on a stream's first frame, with the failed switch the stream names. */
  settleAtFirstFrame: (named: FailedTrackSwitch<Track> | null) => void
}

/**
 * Follows the switches of one track. A caution goes once a stream plays its switch's track. A stream
 * that names a failed switch, or that plays after a lost answer, shows whether the switch was made.
 */
export function createTrackSwitchCaution<Track>({
  switched,
  streamPlays,
  delivers,
  cautionedEarlier = null,
  onFailed,
  onFailedPlays,
}: {
  /** The track that the playback session names for a failed switch of this track. */
  switched: SwitchedTrack
  /** Whether the attached stream showed its first frame and goes on, so it tells what plays. */
  streamPlays: () => boolean
  /** Whether the attached stream plays the track. */
  delivers: (track: Track) => boolean
  /** A failed switch whose caution an earlier playback session raised and that still stands. */
  cautionedEarlier?: { track: Track } | null
  /** Cautions in the failed switch's words, about the track it asked for. */
  onFailed: (failed: { track: Track; words: string }) => void
  onFailedPlays: () => void
}): TrackSwitchCaution<Track> {
  let sent: TrackSwitch<Track> | null = null
  let cautioned: { track: Track } | null = cautionedEarlier
  let lost: FailedTrackSwitch<Track> | null = null
  // The switch whose failure a playing stream named. One switch at most is the latest, so a lost
  // answer while this one is still the latest is its own, which the stream has answered already.
  let answered: TrackSwitch<Track> | null = null

  function fail(failed: FailedTrackSwitch<Track>) {
    if (!failed.isLatest()) return
    cautioned = failed
    onFailed({ track: failed.track, words: failed.words })
  }

  function settleLost() {
    const pending = lost
    lost = null
    if (pending && !delivers(pending.track)) fail(pending)
  }

  return {
    pick: () => {
      cautioned = null
    },
    send: (trackSwitch) => {
      sent = trackSwitch
    },
    fail,
    // A lost answer of a switch that a later pick replaced must not take the later loss's place.
    lose: (failed) => {
      if (!failed.isLatest() || answered?.isLatest()) return
      lost = failed
      if (streamPlays()) settleLost()
    },
    failureNamedIn: (playback) => {
      const failure = playback.trackSwitchFailure
      if (failure?.track !== switched || !sent) return null
      return { ...sent, words: failure.message }
    },
    settleAtFirstFrame: (named) => {
      if (cautioned && delivers(cautioned.track)) {
        cautioned = null
        onFailedPlays()
      }
      if (!named) {
        settleLost()
        return
      }
      // A later switch's lost answer still stands when the stream names an earlier switch.
      if (named.isLatest()) lost = null
      else settleLost()
      answered = named
      fail(named)
    },
  }
}
