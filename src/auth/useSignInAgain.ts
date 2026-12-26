import { useNavigate, useRouteContext } from '@tanstack/react-router'
import { AFTER_SESSION_CHANGE } from './sessionChange'

/** Sends a person whose session has ended to sign in, and from there back to `returnTo`. */
export function useSignInAgain(): (returnTo?: string) => void {
  const { session } = useRouteContext({ from: '__root__' })
  const navigate = useNavigate()
  return (returnTo) => {
    // Record the eviction first, or /login's cached-session gate would bounce straight back.
    session.markAnonymous()
    void navigate({ to: '/login', search: { redirect: returnTo }, ...AFTER_SESSION_CHANGE })
  }
}
