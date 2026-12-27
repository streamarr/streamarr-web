import { createContext, useContext } from 'react'
import type { MeQuery } from '../graphql/generated/graphql'
import type { SettingsProfile } from './settingsProfile'

interface OpenProfile {
  profile: SettingsProfile
  /** The Household that the Account is a member of. */
  ownHousehold: MeQuery['me']['household']
  /** Asks the server again whom the Account manages, as when it refuses a change. */
  readManagedAgain: () => Promise<void>
  /**
   * Asks the same for a page that has an answer of its own to go by, so the page says nothing when
   * the list can't be read.
   */
  checkManaged: () => Promise<void>
  /** Has the page that opens once this Profile is gone say `text`, not that management ended. */
  sayOnLeaving: (text: string) => void
}

export const OpenProfileContext = createContext<OpenProfile | null>(null)

/** The Profile that the open page of Profile settings is about. */
export function useOpenProfile(): OpenProfile {
  const open = useContext(OpenProfileContext)
  if (!open) {
    throw new Error('useOpenProfile must be used within ProfileSettings')
  }
  return open
}
