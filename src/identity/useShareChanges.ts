import { ProfileShareChangedDocument } from '../graphql/generated/graphql'
import { responsePathHasError } from '../graphql/responseErrors'
import { useLiveChanges } from '../graphql/useLiveChanges'
import type { ShareChange } from './shareLists'

/**
 * Hands `onChange` each committed change to a share that the session may read, while the calling
 * component is mounted. Call it before the query of the page's shares, as `useLiveChanges` asks.
 */
export function useShareChanges(
  onChange: (change: ShareChange) => void,
  options?: { skip?: boolean },
) {
  useLiveChanges(
    ProfileShareChangedDocument,
    ({ data, error }) => {
      const change = data?.profileShareChanged
      if (!change) return
      // A share with a failed field counts as unread, so no list takes it; what left a list still
      // leaves. The transport reports the change missed, and the queries read again.
      const unread = responsePathHasError(error, ['profileShareChanged', 'share'])
      onChange(unread ? { ...change, share: null } : change)
    },
    options,
  )
}
