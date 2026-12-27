import { createContext, useContext } from 'react'

/** The share code that the Sharing page's link carried, until the person has used it or left it. */
export interface ArrivingShareCode {
  code: string | null
  /** The person has used the code or left it, so no later form opens with it. */
  take: () => void
}

export const ArrivingShareCodeContext = createContext<ArrivingShareCode>({
  code: null,
  take: () => {},
})

export function useArrivingShareCode(): ArrivingShareCode {
  return useContext(ArrivingShareCodeContext)
}
