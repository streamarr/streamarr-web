import type { ApolloClient } from '@apollo/client'
import { useApolloClient } from '@apollo/client/react'
import {
  PlayerSubtitleModesDocument,
  SetLanguageOverrideDocument,
  type SetLanguageOverrideInput,
  type SubtitleMode,
} from '../graphql/generated/graphql'
import { languageOfTrack } from '../languages/languages'
import type { ChosenTrack } from './PlayerControls'
import type { PlayableMediaTitle } from './usePlayerTitle'

type OverrideChange = Omit<SetLanguageOverrideInput, 'itemId'>

interface StoreRequest {
  client: ApolloClient
  mediaTitle: PlayableMediaTitle
  chosen: ChosenTrack
  /** False once the store was reset or cleared for another Profile or account. */
  isCurrent: () => boolean
}

/**
 * Stores each switch, in the order playback moves to it, as the Profile's override for the playing
 * title (ADR 0096). Skips a forced rendition outside the audio's language, a track with no language
 * in the server's table, an audio switch playback never moved to, and one pending at a store reset.
 */
export function useLanguageSwitchReport(
  mediaTitle: PlayableMediaTitle | undefined,
): (chosen: ChosenTrack) => void {
  const client = useApolloClient()

  return (chosen) => {
    if (!mediaTitle) {
      return
    }
    // Fenced from the pick until its store settles, even after the player closes.
    const fence = resetFence(client)
    void playbackMoved(chosen)
      .then((moved) =>
        moved ? queueStore({ client, mediaTitle, chosen, isCurrent: fence.isCurrent }) : undefined,
      )
      .catch(() => undefined)
      .finally(fence.stop)
  }
}

// An audio switch queues once playback moved to its track: a replacement track's stream session
// plays it, so it stores after a rendition picked while its switch was on its way.
function playbackMoved(chosen: ChosenTrack): Promise<boolean> {
  return chosen.kind === 'audio' ? chosen.moved : Promise.resolve(true)
}

// The switch already plays; a failure to store it only means a resume starts from the wider
// levels, which is what playback did before the switch.
function queueStore(request: StoreRequest): Promise<void> {
  const queue = queueOf(request.client)
  queue.last = queue.last.then(() => storeSwitch(request)).catch(() => undefined)
  return queue.last
}

// One queue per client rather than per player, so a player opened again stores after the switches
// that the one before it still had waiting. A reset or clear starts a new queue for the next
// identity, so a store of the earlier one that never answers holds back none of its switches.
const queuesByClient = new WeakMap<ApolloClient, { last: Promise<void> }>()

function queueOf(client: ApolloClient): { last: Promise<void> } {
  const existing = queuesByClient.get(client)
  if (existing) {
    return existing
  }
  const queue = { last: Promise.resolve() }
  const restart = () => {
    queue.last = Promise.resolve()
    return Promise.resolve()
  }
  client.onResetStore(restart)
  client.onClearStore(restart)
  queuesByClient.set(client, queue)
  return queue
}

// Whether the store has been reset or cleared, as a Profile or account switch does, since now.
function resetFence(client: ApolloClient): { isCurrent: () => boolean; stop: () => void } {
  let current = true
  const outdate = () => {
    current = false
    return Promise.resolve()
  }
  const stopOnReset = client.onResetStore(outdate)
  const stopOnClear = client.onClearStore(outdate)
  return {
    isCurrent: () => current,
    stop: () => {
      stopOnReset()
      stopOnClear()
    },
  }
}

async function storeSwitch(request: StoreRequest) {
  const { client, mediaTitle, isCurrent } = request
  const change = await overrideChange(request)
  if (!change || !isCurrent()) {
    return
  }
  await client.mutate({
    mutation: SetLanguageOverrideDocument,
    variables: { input: { itemId: mediaTitle.id, ...change } },
  })
}

async function overrideChange({
  client,
  mediaTitle,
  chosen,
}: StoreRequest): Promise<OverrideChange | undefined> {
  switch (chosen.kind) {
    case 'audio': {
      const language = languageOfTrack(chosen.language)
      return language && { audioLanguage: language }
    }
    case 'subtitles':
      return subtitlesOnChange(chosen)
    case 'subtitles-off':
      return subtitlesOffChange(await subtitleModes(client, mediaTitle))
  }
}

// A forced rendition stores FORCED only when FORCED brings it back: in the playing audio's language.
function subtitlesOnChange({
  language,
  forced,
  audioLanguage,
}: Extract<ChosenTrack, { kind: 'subtitles' }>): OverrideChange | undefined {
  const subtitleLanguage = languageOfTrack(language)
  if (!subtitleLanguage) {
    return undefined
  }
  if (!forced) {
    return { subtitleLanguage, subtitleMode: 'ALWAYS' }
  }
  return subtitleLanguage === languageOfTrack(audioLanguage)
    ? { subtitleMode: 'FORCED' }
    : undefined
}

interface SubtitleModes {
  /** The mode the episode or movie gets now, its own override included. */
  title?: SubtitleMode
  /** The mode it gets without its own override: its season's, else the Profile's. */
  wider?: SubtitleMode
}

// Off stores Forced only, or Off when the wider levels give Off. A title whose mode is Off while
// the wider levels give another mode stores Off itself, and keeps it.
function subtitlesOffChange({ title, wider }: SubtitleModes): OverrideChange | undefined {
  if (wider === 'OFF') {
    return { subtitleMode: 'OFF' }
  }
  if (title === 'OFF') {
    return undefined
  }
  return { subtitleMode: 'FORCED' }
}

// A read that fails rejects, so the switch stores nothing rather than guess.
async function subtitleModes(
  client: ApolloClient,
  { kind, id }: PlayableMediaTitle,
): Promise<SubtitleModes> {
  const { data } = await client.query({
    query: PlayerSubtitleModesDocument,
    variables: { id, movie: kind === 'movie' },
    fetchPolicy: 'network-only',
  })
  if (kind === 'movie') {
    return {
      title: data?.movie?.selectedProfileState?.languagePreference.subtitleMode,
      wider: data?.me.languagePreferences?.subtitleMode,
    }
  }
  return {
    title: data?.episode?.selectedProfileState?.languagePreference.subtitleMode,
    wider: data?.episode?.season.selectedProfileState?.languagePreference.subtitleMode,
  }
}
