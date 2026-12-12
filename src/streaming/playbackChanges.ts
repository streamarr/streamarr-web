import type { ApolloClient } from '@apollo/client'
import {
  PlaybackSessionChangedDocument,
  type PlaybackSessionFieldsFragment,
} from '../graphql/generated/graphql'
import { decideAuthRoute, extractAuthContext, isForbidden } from '../graphql/errorRouting'
import { installRevalidation } from '../graphql/revalidation'
import type { SubscriptionTransport } from '../graphql/subscriptionTransport'

export interface PlaybackListener {
  playbackSessionId: string
  onChange: (session: PlaybackSessionFieldsFragment) => void
  onClosed: (error?: unknown) => void
  read: () => Promise<void>
}

type PageEvents = Pick<Parameters<typeof installRevalidation>[0], 'window' | 'document'>

export function followPlaybackChanges({
  client,
  subscriptions,
  playbackSessionId,
  onChange,
  onClosed,
  read,
  followSubtitleExtraction,
  window,
  document,
}: PlaybackListener &
  PageEvents & {
    client: ApolloClient
    subscriptions: SubscriptionTransport
    followSubtitleExtraction: (id: string) => () => void
  }): () => void {
  const stopOnReset = client.onResetStore(async () => onClosed())
  const stopOnClear = client.onClearStore(async () => onClosed())
  const stopExtraction = followSubtitleExtraction(playbackSessionId)
  const subscription = client
    .subscribe({
      query: PlaybackSessionChangedDocument,
      variables: { playbackSessionId },
      fetchPolicy: 'no-cache',
      errorPolicy: 'all',
    })
    .subscribe({
      next: ({ data, error }) => {
        // The transport already reports missed changes for field errors with data.
        if (error && data) return
        if (error && (isForbidden(error) || decideAuthRoute(extractAuthContext(error)))) {
          onClosed(error)
          return
        }
        const session = data?.playbackSessionChanged
        if (session?.id === playbackSessionId) return onChange(session)
        subscriptions.reportMissedChangesOnceSubscribed()
      },
      error: onClosed,
      complete: () => onClosed(),
    })
  const stopReading = installRevalidation({
    refetchActive: read,
    isReading: () => false,
    onMissedChanges: (listener) => subscriptions.onMissedChanges(listener),
    window,
    document,
  })
  subscriptions.reportMissedChangesOnceSubscribed()
  return () => {
    stopOnReset()
    stopOnClear()
    stopReading()
    subscription.unsubscribe()
    stopExtraction()
  }
}
