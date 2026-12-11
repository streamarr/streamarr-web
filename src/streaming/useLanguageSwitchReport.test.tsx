import { ApolloProvider } from '@apollo/client/react'
import { renderHook, waitFor } from '@testing-library/react'
import { HttpResponse, graphql } from 'msw'
import type { ReactNode } from 'react'
import { describe, expect, it } from 'vitest'
import { createApolloClient } from '../graphql/client'
import type {
  SetLanguageOverrideInput,
  SetLanguageOverrideMutation,
  SetLanguageOverrideMutationVariables,
} from '../graphql/generated/graphql'
import { deferred } from '../test/deferred'
import { server } from '../test/server'
import { useLanguageSwitchReport } from './useLanguageSwitchReport'

function serveOverrides(): SetLanguageOverrideInput[] {
  const inputs: SetLanguageOverrideInput[] = []
  server.use(
    graphql.mutation<SetLanguageOverrideMutation, SetLanguageOverrideMutationVariables>(
      'SetLanguageOverride',
      ({ variables: { input } }) => {
        inputs.push(input)
        return HttpResponse.json({ data: { setLanguageOverride: { item: null, userErrors: [] } } })
      },
    ),
  )
  return inputs
}

function reportForEpisode() {
  const client = createApolloClient(() => {})
  const { result } = renderHook(() => useLanguageSwitchReport({ kind: 'episode', id: 'e1' }), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <ApolloProvider client={client}>{children}</ApolloProvider>
    ),
  })
  return result.current
}

describe('useLanguageSwitchReport', () => {
  it('shouldStoreAnAudioSwitchLastWhenPlaybackMovesToItAfterALaterPick', async () => {
    const inputs = serveOverrides()
    const report = reportForEpisode()
    const replacement = deferred()

    report({ kind: 'audio', language: 'ja', moved: replacement.promise.then(() => true) })
    report({ kind: 'audio', language: 'fr', moved: Promise.resolve(true) })
    await waitFor(() => expect(inputs).toEqual([{ itemId: 'e1', audioLanguage: 'FR' }]))
    replacement.resolve()

    await waitFor(() =>
      expect(inputs).toEqual([
        { itemId: 'e1', audioLanguage: 'FR' },
        { itemId: 'e1', audioLanguage: 'JA' },
      ]),
    )
  })

  it('shouldStoreASubtitlePickWhileAnAudioSwitchIsStillOnItsWay', async () => {
    const inputs = serveOverrides()
    const report = reportForEpisode()
    const unanswered = deferred()

    report({ kind: 'audio', language: 'ja', moved: unanswered.promise.then(() => true) })
    report({ kind: 'subtitles', language: 'en', forced: false })

    await waitFor(() =>
      expect(inputs).toEqual([{ itemId: 'e1', subtitleLanguage: 'EN', subtitleMode: 'ALWAYS' }]),
    )
  })
})
