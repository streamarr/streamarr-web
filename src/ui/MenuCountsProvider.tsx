import { createContext, useContext, useMemo, type ReactNode } from 'react'
import type { MeQuery } from '../graphql/generated/graphql'
import { canManageHousehold } from '../identity/householdAccess'
import { usePendingShareRequestCount } from '../identity/usePendingShareRequestCount'
import { canReadNotifications } from '../notifications/notificationAccess'
import { useUnreadNotificationCount } from '../notifications/useUnreadNotificationCount'

type Me = MeQuery['me']

/** The counts after the Profile menu's entries. */
export interface MenuCounts {
  unreadNotifications: number
  /** The share requests that wait for the answer of the Account's Household. */
  pendingShareRequests: number
  /**
   * Called as a Notification's mark goes out: the function it returns takes the unread count that
   * the mark answers, unless a change, or a mark that went out later, has brought one since
   * (`useUnreadNotificationCount`).
   */
  markSent: () => (count: number) => void
}

const MenuCountsContext = createContext<MenuCounts>({
  unreadNotifications: 0,
  pendingShareRequests: 0,
  markSent: () => () => undefined,
})

/**
 * Reads the Profile menu's counts for `me` and keeps them current. It sits above all that a page
 * change or a switch mounts again, because each mount would follow the changes anew and forget which
 * count is the newest. `me` is absent where there is no Profile menu.
 */
export function MenuCountsProvider({
  me,
  children,
}: Readonly<{ me: Me | undefined; children: ReactNode }>) {
  const unread = useUnreadNotificationCount({ skip: !canReadNotifications(me) })
  const pendingShareRequests = usePendingShareRequestCount({
    householdId: me?.household.id ?? '',
    skip: !canManageHousehold(me),
  })
  const counts = useMemo(
    () => ({
      unreadNotifications: unread.count,
      pendingShareRequests,
      markSent: unread.markSent,
    }),
    [unread.count, unread.markSent, pendingShareRequests],
  )
  return <MenuCountsContext value={counts}>{children}</MenuCountsContext>
}

export function useMenuCounts(): MenuCounts {
  return useContext(MenuCountsContext)
}
