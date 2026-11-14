import { createContext, useContext, useMemo, type ReactNode } from 'react'
import type { MeQuery } from '../graphql/generated/graphql'
import { canManageHousehold } from '../identity/householdAccess'
import { usePendingOfferCount } from '../identity/usePendingOfferCount'
import { canReadNotifications } from '../notifications/notificationAccess'
import { useUnreadNotificationCount } from '../notifications/useUnreadNotificationCount'

type Me = MeQuery['me']

/** The counts after the Profile menu's entries. */
export interface MenuCounts {
  unreadNotifications: number
  /** The offers of Profiles to the Account's Household that wait for its admins' decision. */
  waitingOffers: number
  /** Takes the unread count that the server answered outside a change, such as a mark's. */
  receiveUnreadCount: (count: number) => void
}

const MenuCountsContext = createContext<MenuCounts>({
  unreadNotifications: 0,
  waitingOffers: 0,
  receiveUnreadCount: () => undefined,
})

/**
 * Reads the Profile menu's counts for `me` and keeps them current. It sits above the pages because
 * the top bar mounts again whenever a page changes ground, and each mount would follow the changes
 * anew. `me` is absent where there is no Profile menu.
 */
export function MenuCountsProvider({
  me,
  children,
}: Readonly<{ me: Me | undefined; children: ReactNode }>) {
  const unread = useUnreadNotificationCount({ skip: !canReadNotifications(me) })
  const waitingOffers = usePendingOfferCount({
    householdId: me?.household.id ?? '',
    skip: !canManageHousehold(me),
  })
  const counts = useMemo(
    () => ({
      unreadNotifications: unread.count,
      waitingOffers,
      receiveUnreadCount: unread.receive,
    }),
    [unread.count, unread.receive, waitingOffers],
  )
  return <MenuCountsContext value={counts}>{children}</MenuCountsContext>
}

export function useMenuCounts(): MenuCounts {
  return useContext(MenuCountsContext)
}
