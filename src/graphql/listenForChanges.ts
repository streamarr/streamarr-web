import type { ApolloClient, OperationVariables, TypedDocumentNode } from '@apollo/client'
import { CombinedGraphQLErrors } from '@apollo/client/errors'
import { responsePathHasError } from './responseErrors'

interface ChangeListener<TData extends { change: unknown }, TVariables extends OperationVariables> {
  query: TypedDocumentNode<TData, TVariables>
  variables: TVariables
  apply: (data: TData) => void
  /** The server refused the operation, or the operation failed for good. */
  onRefused: (error: unknown) => void
  /** The server completed the operation, as it does once the library is gone. */
  onCompleted: () => void
}

/**
 * Hands over each change of one subscription, whose document aliases its root field `change`,
 * until the returned function runs. The caller writes the changes to the cache.
 */
export function listenForChanges<
  TData extends { change: unknown },
  TVariables extends OperationVariables,
>(
  client: ApolloClient,
  { query, variables, apply, onRefused, onCompleted }: ChangeListener<TData, TVariables>,
): () => void {
  let stopped = false
  let refusal: unknown
  const subscription = client
    .subscribe({ query, variables, fetchPolicy: 'no-cache', errorPolicy: 'all' })
    .subscribe({
      next: ({ data, error }) => {
        if (error && (data == null || isTerminalRefusal(error))) refusal = error
        // A failed edge or item is not a removal. Shared recovery reads incomplete changes again.
        if (!stopped && data && !responsePathHasError(error, ['change'])) apply(data)
      },
      error: (error: unknown) => {
        if (!stopped) onRefused(error)
      },
      complete: () => {
        if (stopped) return
        if (refusal !== undefined) {
          onRefused(refusal)
          return
        }
        onCompleted()
      },
    })
  return () => {
    stopped = true
    subscription.unsubscribe()
  }
}

function isTerminalRefusal(error: unknown) {
  return (
    CombinedGraphQLErrors.is(error) &&
    error.errors.some(
      (entry) =>
        (entry.extensions?.code === 'FORBIDDEN' || entry.extensions?.code === 'PROFILE_REQUIRED') &&
        (entry.path?.length ?? 0) <= 1,
    )
  )
}
