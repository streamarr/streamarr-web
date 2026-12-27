import { waitFor } from '@testing-library/react'
import { expect } from 'vitest'
import type { createAppRouter } from '../router'

/**
 * The address of the page on screen, once the page has finished with it. A page can add to the
 * address that it was opened at, such as the Profile that it is about.
 */
export async function settledAddress(
  router: ReturnType<typeof createAppRouter>['router'],
): Promise<string> {
  await waitFor(() => expect(router.state.status).toBe('idle'))
  return router.state.location.href
}
