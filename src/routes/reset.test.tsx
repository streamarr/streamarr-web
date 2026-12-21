import { screen } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { describe, expect, it } from 'vitest'
import { renderAppAt } from '../test/render'
import { server } from '../test/server'
import { signIn } from '../test/signIn'

describe('Password recovery', () => {
  it('shouldOpenTheResetFormWhenUsingACodeFromAServerAdmin', async () => {
    const { user } = renderAppAt('/login')

    await user.click(await screen.findByRole('link', { name: /reset code from a server admin/i }))

    expect(await screen.findByLabelText(/^reset code/i)).toHaveFocus()
  })

  it('shouldDiscardUntrustedCodeParametersWhenOpeningReset', async () => {
    const { router } = renderAppAt('/reset?code=placeholder')

    expect(await screen.findByLabelText(/^reset code/i)).toHaveValue('')
    expect(router.state.location.href).toBe('/reset')
  })

  it('shouldOfferOfflineRecoveryWhenSignInIsThrottled', async () => {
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
    await user.click(screen.getByRole('link', { name: /saved recovery code/i }))

    expect(await screen.findByLabelText(/^offline recovery code/i)).toHaveFocus()
    expect(screen.queryByLabelText(/^email/i)).not.toBeInTheDocument()
  })
})
