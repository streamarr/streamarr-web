import { screen } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { describe, expect, it } from 'vitest'
import { renderAppAt } from '../test/render'
import { server } from '../test/server'
import { signIn } from '../test/signIn'

describe('Password reset', () => {
  it('shouldOpenTheEmptyFormWhenTheAddressCarriesACode', async () => {
    const { router } = renderAppAt('/reset?code=placeholder')

    expect(await screen.findByLabelText(/^password reset code/i)).toHaveValue('')
    expect(router.state.location.href).toBe('/reset')
  })

  it('shouldOfferOnlyAResetByAServerAdminWhenSignInIsThrottled', async () => {
    server.use(
      http.post('/api/auth/login', () =>
        HttpResponse.json(
          { code: 'TOO_MANY_ATTEMPTS' },
          { status: 429, headers: { 'Retry-After': '1' } },
        ),
      ),
    )
    const { user } = renderAppAt('/login')
    await signIn(user)
    expect(await screen.findByRole('alert')).toHaveTextContent(/try again in 1 second\./i)

    const links = screen.getAllByRole('link')
    expect(links.map((link) => link.textContent)).toEqual(['Reset password'])
    await user.click(links[0])

    const code = await screen.findByLabelText(/^password reset code/i)
    expect(code).toHaveFocus()
    expect(code).toHaveAccessibleDescription('Ask a server admin for this code.')
  })
})
