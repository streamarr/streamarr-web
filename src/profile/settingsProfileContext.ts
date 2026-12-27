import { createContext, useContext } from 'react'
import type { SettingsProfile } from './settingsProfile'

export const SettingsProfileContext = createContext<SettingsProfile | null>(null)

/** The Profile that the open page of Profile settings is about. */
export function useSettingsProfile(): SettingsProfile {
  const profile = useContext(SettingsProfileContext)
  if (!profile) {
    throw new Error('useSettingsProfile must be used within ProfileSettings')
  }
  return profile
}
