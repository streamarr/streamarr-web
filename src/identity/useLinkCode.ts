import { useNavigate, useSearch } from '@tanstack/react-router'
import { useEffect, useState } from 'react'

/**
 * Validates the search of a page that calls `useLinkCode`. It names `code` also when the address
 * holds no code: the router passes on every parameter that the validation leaves out, and it parses
 * a code of digits as a number.
 */
export function validateLinkSearch(search: Record<string, unknown>): { code?: string } {
  return { code: typeof search.code === 'string' && search.code ? search.code : undefined }
}

/**
 * The code that the link to the page carried in `?code=`, if any. The hook then takes the code out
 * of the address, so a reload, the address bar and the page's history entry keep no code.
 */
export function useLinkCode(): string | undefined {
  const { code } = useSearch({ strict: false })
  const navigate = useNavigate()
  // Read once: taking the code out of the address below would otherwise take it from the page.
  const [linkCode] = useState(code)

  useEffect(() => {
    if (code) {
      void navigate({
        to: '.',
        search: (search) => ({ ...search, code: undefined }),
        replace: true,
      })
    }
  }, [code, navigate])

  return linkCode
}
