import type { ApolloCache, InMemoryCache, TypedDocumentNode } from '@apollo/client'

/**
 * Normalizes one entity. Apollo retains every entity written explicitly, against gc; this one is
 * released at once, so it stays only while a list or query still reaches it.
 */
export function writeEntity<TData>(
  cache: ApolloCache,
  entity: {
    fragment: TypedDocumentNode<TData, unknown>
    fragmentName: string
    data: TData
  },
) {
  const reference = cache.writeFragment<unknown>(entity)
  if (reference) (cache as InMemoryCache).release(reference.__ref)
  return reference
}
