import { useNavigate, useRouter } from '@tanstack/react-router'
import { useEffect, useRef } from 'react'

/**
 * Has Profile settings that show the Profile being watched as go on with the next one after a
 * switch. It sits above the pages: a switch mounts them anew, and they forget whom they showed.
 */
export function useFollowWatchedProfile(watchedId: string | undefined) {
  const router = useRouter()
  const navigate = useNavigate()
  const last = useRef(watchedId)
  useEffect(() => {
    if (!watchedId) return
    const left = last.current
    last.current = watchedId
    const { pathname, search } = router.state.location
    if (left === watchedId || !left || !pathname.startsWith('/settings/profile/')) return
    if (search.profile !== left) return
    void navigate({
      to: '.',
      search: (current) => ({ ...current, profile: watchedId }),
      replace: true,
    })
  }, [watchedId, router, navigate])
}
