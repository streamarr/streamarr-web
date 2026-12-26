import type { ApolloClient } from '@apollo/client'
import { useApolloClient } from '@apollo/client/react'
import { useEffect, useEffectEvent } from 'react'
import { ProfileSharesDocument } from '../graphql/generated/graphql'
import { statusAt, type ShareChange } from './shareLists'
import { useNow } from './useNow'
import { nodesOf, type ProfileShareRow, type useShareList } from './useShareList'

/**
 * Keeps the notice that a share request was sent true: once the request no longer waits, `onSettled`
 * takes the words that follow it, which say who declined the request, or are empty.
 */
export function useSentRequest({
  shareId,
  profileId,
  query,
  onSettled,
}: {
  /** The share request that the notice is about, or undefined without such a notice. */
  shareId: string | undefined
  profileId: string
  /** The read of the Profile's live shares, which hold the request while it waits. */
  query: ReturnType<typeof useShareList>['query']
  onSettled: (shareId: string, words: string) => void
}) {
  const client = useApolloClient()
  const request = nodesOf(query.data ?? query.previousData).find(({ id }) => id === shareId)
  // A share request whose time runs out is over, as the query would count it.
  const now = useNow([request?.expiresAt ?? null])
  const words = request ? wordsAfter({ ...request, status: statusAt(request, now) }) : null
  const hasLeft = shareId !== undefined && !request && query.data !== undefined
  const settle = useEffectEvent(onSettled)

  useEffect(() => {
    if (shareId !== undefined && words !== null) settle(shareId, words)
  }, [shareId, words])

  // Neither the list of live shares nor a missed change says what became of a request that has left.
  useEffect(() => {
    if (shareId === undefined || !hasLeft) return undefined
    let current = true
    void readShare(client, profileId, shareId).then((share) => {
      const said = share ? wordsAfter(share) : ''
      if (current && said !== null) settle(shareId, said)
    })
    return () => {
      current = false
    }
  }, [client, profileId, shareId, hasLeft])

  /** Takes a change to a share as the page hears of it, which says what became of the request. */
  function receive({ share }: ShareChange) {
    if (share?.__typename !== 'ProfileShare' || share.id !== shareId) return
    const said = wordsAfter(share)
    if (said !== null) onSettled(share.id, said)
  }

  return { receive }
}

/** The words that take the place of the notice about `request`, or null while the request waits. */
function wordsAfter({ status, household }: ProfileShareRow): string | null {
  if (status === 'PENDING') return null
  return status === 'DECLINED'
    ? `${household?.name ?? 'Another Household'} declined your request.`
    : ''
}

/** Reads what became of a share just requested, or undefined when the server doesn't say. */
async function readShare(
  client: ApolloClient,
  profileId: string,
  shareId: string,
): Promise<ProfileShareRow | undefined> {
  try {
    const { data } = await client.query({
      query: ProfileSharesDocument,
      // In every status, newest first.
      variables: { profileId, statuses: [] },
      fetchPolicy: 'no-cache',
    })
    return nodesOf(data).find(({ id }) => id === shareId)
  } catch {
    return undefined
  }
}
