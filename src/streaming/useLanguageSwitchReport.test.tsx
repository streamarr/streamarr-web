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
    let moveToTheReplacement: (moved: boolean) => void = () => undefined
    const replacementMoved = new Promise<boolean>((resolve) => {
      moveToTheReplacement = resolve
    })

    report({ kind: 'audio', language: 'ja', moved: replacementMoved })
    report({ kind: 'audio', language: 'fr', moved: Promise.resolve(true) })
    await waitFor(() => expect(inputs).toEqual([{ itemId: 'e1', audioLanguage: 'FR' }]))
    moveToTheReplacement(true)

    await waitFor(() =>
      expect(inputs).toEqual([
        { itemId: 'e1', audioLanguage: 'FR' },
        { itemId: 'e1', audioLanguage: 'JA' },
      ]),
    )
  })
})
