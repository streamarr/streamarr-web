import { screen, waitFor } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { describe, expect, it } from 'vitest'
import { renderAppAt } from '../test/render'
import { server } from '../test/server'

const CODE = 'pub-1234.super-secret'
const LINK = `/invite?code=${encodeURIComponent(CODE)}`

/** Answers every lookup as one of a code that does not work, and records the codes, in order. */
function refuseLookUps() {
  const asked = { codes: [] as string[] }
  server.use(
    http.post<never, { code: string }>('/api/auth/invitation/lookup', async ({ request }) => {
      asked.codes.push((await request.json()).code)
      return HttpResponse.json(
        { code: 'INVALID_CODE', message: 'That code is not redeemable.' },
        { status: 404 },
      )
    }),
  )
  return asked
}

describe('/invite', () => {
  it('shouldTakeTheCodeOutOfTheAddressWhileKeepingItAsThePrefillWhenALinkArrives', async () => {
    const asked = refuseLookUps()
    const { router } = renderAppAt(LINK)

    expect(await screen.findByRole('alert')).toHaveTextContent('That code is not redeemable.')
    expect(screen.getByLabelText(/^invitation code/i)).toHaveValue(CODE)
    expect(asked.codes).toEqual([CODE])

    await waitFor(() => expect(router.state.location.searchStr).toBe(''))
    expect(router.state.location.pathname).toBe('/invite')
    // Taken out through the router, so the entry keeps the index later navigations build on.
    expect(typeof router.state.location.state.__TSR_index).toBe('number')
    expect(router.history).toHaveLength(1)
  })

  it('shouldLookNothingUpWhenThePersonReloadsThePageTheLinkOpened', async () => {
    const asked = refuseLookUps()
    const { router, unmount } = renderAppAt(LINK)
    await screen.findByRole('alert')
    await waitFor(() => expect(router.state.location.searchStr).toBe(''))
    const reloaded = router.state.location.href
    unmount()

    renderAppAt(reloaded)

    expect(await screen.findByLabelText(/^invitation code/i)).toHaveValue('')
    expect(asked.codes).toEqual([CODE])
  })
})
