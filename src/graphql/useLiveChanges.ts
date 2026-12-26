import type { ErrorLike, OperationVariables, TypedDocumentNode } from '@apollo/client'
import { useApolloClient } from '@apollo/client/react'
import { useRouter } from '@tanstack/react-router'
import { useEffect, useEffectEvent } from 'react'

interface LiveOptions {
  skip?: boolean
  /** Whether the session follows the operation already, so that this follower can't miss a change. */
  followed?: boolean
}

/** One delivery of a subscription: its data, and the errors that came with it. */
export interface LiveResult<TData> {
  data: TData | undefined
  error?: ErrorLike
}

/**
 * Hands `onResult` each delivery of the subscription `document` while the calling component is
 * mounted. Call it before the query that the changes apply to: the active queries read again once
 * the socket has subscribed, so no change falls between that read and the subscription.
 */
export function useLiveChanges<TData, TVariables extends OperationVariables>(
  document: TypedDocumentNode<TData, TVariables>,
  onResult: (result: LiveResult<TData>) => void,
  options: LiveOptions & { variables: TVariables },
): void
export function useLiveChanges<TData>(
  document: TypedDocumentNode<TData, Record<string, never>>,
  onResult: (result: LiveResult<TData>) => void,
  options?: LiveOptions,
): void
export function useLiveChanges<
  TData,
  TVariables extends OperationVariables = Record<string, never>,
>(
  document: TypedDocumentNode<TData, TVariables>,
  onResult: (result: LiveResult<TData>) => void,
  { skip = false, followed = false, variables }: LiveOptions & { variables?: TVariables } = {},
) {
  const client = useApolloClient()
  // The router's own context, which a page reaches before its route has matched.
  const { subscriptions } = useRouter().options.context
  const deliver = useEffectEvent(onResult)

  useEffect(() => {
    if (skip) return undefined
    let stopped = false
    // Each page applies the change to its own list, so no cache write of Apollo's comes first.
    const subscription = client
      .subscribe<TData, OperationVariables>({
        query: document,
        variables,
        fetchPolicy: 'no-cache',
        errorPolicy: 'all',
      })
      .subscribe(({ data, error }) => {
        if (stopped) return
        deliver({ data, error })
      })
    // An open socket reports nothing for a new operation on its own.
    if (!followed) void subscriptions.reportMissedChangesOnceSubscribed()
    return () => {
      stopped = true
      // A remount that subscribes before this task runs joins the same operation.
      setTimeout(() => subscription.unsubscribe())
    }
  }, [client, subscriptions, document, skip, followed, variables])
}
