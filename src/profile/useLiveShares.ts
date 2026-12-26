import { useNow } from '../identity/useNow'
import { useShareChanges } from '../identity/useShareChanges'
import {
  isLive,
  listedShares,
  nodesOf,
  useShareList,
  type ProfileShareRow,
} from '../identity/useShareList'
import { refetchAfterReadsInFlight } from '../graphql/readAgain'
import type { SettingsProfile } from './settingsProfile'

export interface LiveShares {
  /** The active shares and the requests that wait, or null while the client doesn't know them. */
  shares: readonly ProfileShareRow[] | null
  /** Whether the server has more of them than it sent. */
  hasMore: boolean
  error: unknown
  readAgain: () => Promise<unknown>
}

/** Where a Profile is shared now, and with which Households it waits to be. */
export function useLiveShares(profile: SettingsProfile): LiveShares {
  const { query, receive } = useShareList(profile.id, 'live', false)
  useShareChanges(receive)
  const now = useNow(nodesOf(query.data).map(({ expiresAt }) => expiresAt))
  return {
    shares: query.data ? listedShares(query.data, profile, now).filter(isLive) : null,
    hasMore: query.data?.profileShares.pageInfo.hasNextPage ?? false,
    error: query.error,
    readAgain: () => refetchAfterReadsInFlight(query.observable),
  }
}
