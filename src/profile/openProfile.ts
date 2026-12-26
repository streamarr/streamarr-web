import { createContext, useContext } from 'react'
import type { SettingsProfile } from './settingsProfile'

interface OpenProfile {
  profile: SettingsProfile
  /** Asks the server again whom the Account manages, as when it refuses a change. */
  readManagedAgain: () => Promise<void>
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
