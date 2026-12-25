import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'

type Place = 'profile-menu' | 'household-settings'

function createSwitchFocus() {
  let due: Place | null = null
  return {
    /** Called as a switch starts: focus is due at `place` once the page is mounted anew. */
    expect: (place: Place) => {
      due = place
    },
    /** Called when the switch is refused, which leaves the page and its focus as they were. */
    cancel: () => {
      due = null
    },
    /** Called with the new element of `place` once it is in the page. */
    take: (place: Place, element: HTMLElement | null) => {
      if (due !== place) return
      due = null
      element?.focus()
    },
  }
}

const SwitchFocusContext = createContext<ReturnType<typeof createSwitchFocus> | null>(null)

/**
 * Remembers where focus is due while a Household or Profile switch mounts the page anew, which
 * takes away the element that had it. It sits above the pages, and going to another page ends it.
 */
export function SwitchFocusProvider({
  pathname,
  children,
}: Readonly<{ pathname: string; children: ReactNode }>) {
  const [switchFocus] = useState(createSwitchFocus)
  useEffect(() => switchFocus.cancel(), [switchFocus, pathname])
  return <SwitchFocusContext value={switchFocus}>{children}</SwitchFocusContext>
}

export function useSwitchFocus() {
  return useContext(SwitchFocusContext)
}
