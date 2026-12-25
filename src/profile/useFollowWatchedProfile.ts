import { useNavigate, useRouter } from '@tanstack/react-router'
import { useEffect, useRef } from 'react'

/**
 * Has Profile settings that show the Profile being watched as go on with the next one after a
 * switch. It sits above the pages: a switch mounts them anew, and they forget whom they showed.
 */
export function useFollowWatchedProfile(watchedId: string | undefined, signedIn: boolean) {
  const router = useRouter()
  const navigate = useNavigate()
  const last = useRef(watchedId)
  useEffect(() => {
    // Whoever signs in next follows nobody that the person before them watched as.
    if (!signedIn) last.current = undefined
    if (!signedIn || !watchedId) return
    const left = last.current
    last.current = watchedId
    if (left === watchedId || !left) return
    const { href } = router.state.location
    const followed = followedTo(href, left, watchedId)
    if (followed === href) return
    void navigate({ href: followed, replace: true })
  }, [watchedId, signedIn, router, navigate])
}

/**
 * Where the page at `href` goes on after a switch from one watched Profile to `next`: settings
 * that show the one that the person leaves are then about the next one, and other pages stay.
 */
export function followedTo(href: string, left: string | undefined, next: string): string {
  const { pathname, searchParams } = new URL(href, window.location.origin)
  if (!pathname.startsWith('/settings/profile/') || searchParams.get('profile') !== left)
    return href
  searchParams.set('profile', next)
  return `${pathname}?${searchParams.toString()}`
}
