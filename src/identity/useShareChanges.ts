import { useApolloClient } from '@apollo/client/react'
import { ProfileShareChangedDocument } from '../graphql/generated/graphql'
import { responsePathHasError } from '../graphql/responseErrors'
import { useLiveChanges } from '../graphql/useLiveChanges'
import type { ShareChange } from './shareLists'
import { readMeAgain } from './useMe'

/**
 * Hands `onChange` each committed change to a share that the session may read, while the calling
 * component is mounted. Call it before the query of the page's shares, as `useLiveChanges` asks.
 * A share that starts or ends also changes which Profiles there are to choose from.
 */
export function useShareChanges(
  onChange: (change: ShareChange) => void,
  options?: { skip?: boolean },
) {
  const client = useApolloClient()
  useLiveChanges(
    ProfileShareChangedDocument,
    ({ data, error }) => {
      const change = data?.profileShareChanged
      if (!change) return
      // A share with a failed field counts as unread, so no list takes it; what left a list still
      // leaves. The transport reports the change missed, and the queries read again.
      const unread = responsePathHasError(error, ['profileShareChanged', 'share'])
      onChange(unread ? { ...change, share: null } : change)
      if (mayStartOrEnd(change)) readMeAgain(client)
    },
    options,
  )
}

/** A share that the server no longer shows, or couldn't read, may have been one that is over now. */
function mayStartOrEnd({ share }: ShareChange): boolean {
  if (share?.__typename !== 'ProfileShare') return true
  return share.status === 'ACTIVE' || share.status === 'ENDED'
}
