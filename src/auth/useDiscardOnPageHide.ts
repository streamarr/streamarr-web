import { useEffect } from 'react'
import { flushSync } from 'react-dom'

// A page frozen in the back/forward cache remains mounted. Commit the removal before it freezes.
export function useDiscardOnPageHide(discard: () => void) {
  useEffect(() => {
    function hide(event: PageTransitionEvent) {
      if (event.persisted) flushSync(discard)
    }
    window.addEventListener('pagehide', hide)
    return () => window.removeEventListener('pagehide', hide)
  }, [discard])
}
