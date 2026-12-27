import { useRouteContext } from '@tanstack/react-router'

/** Sends a person whose session has ended to sign in, and from there back to `returnTo`. */
export function useSignInAgain(): (returnTo?: string) => void {
  return useRouteContext({ from: '__root__' }).signInAgain
}
