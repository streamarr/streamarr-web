import { screen } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { describe, expect, it } from 'vitest'
import { renderAppAt } from '../test/render'
import { server } from '../test/server'
import { signIn } from '../test/signIn'

describe('Password recovery', () => {
  it('shouldAllowKeyboardReviewWhenEnteringACodeFromAServerAdmin', async () => {
    const { user } = renderAppAt('/login')

    await user.click(await screen.findByRole('link', { name: /reset code from a server admin/i }))

    const code = await screen.findByLabelText(/^reset code/i)
    expect(code).toHaveFocus()
    await user.type(code, 'example')
    await user.tab()
    expect(screen.getByRole('button', { name: 'Show reset code' })).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(code).toHaveAttribute('type', 'text')
    expect(screen.getByRole('button', { name: 'Hide reset code' })).toHaveFocus()
    await user.keyboard(' ')
    expect(code).toHaveAttribute('type', 'password')
    expect(code).toHaveValue('example')
  })

  it('shouldAllowRetryWithoutRetypingWhenAnotherChangeBlocksOfflineRecovery', async () => {
    const path = '/api/auth/recovery-code/redeem'
    const message = 'Another change is in progress. Try again shortly.'
    server.use(
      http.post(
        path,
        () => HttpResponse.json({ code: 'RESOURCE_BUSY', message }, { status: 503 }),
        { once: true },
      ),
      http.post(path, () => HttpResponse.json({ recoveryCode: 'replacement-example' })),
    )
    const { user } = renderAppAt('/reset?method=offline')
    await user.type(await screen.findByLabelText(/^offline recovery code/i), 'example')
    await user.type(screen.getByLabelText(/^new password/i), 'new passphrase')
    await user.type(screen.getByLabelText(/^confirm password/i), 'new passphrase')
    await user.keyboard('{Enter}')

    expect(await screen.findByRole('alert')).toHaveTextContent(message)
    await user.click(screen.getByRole('button', { name: 'Set new password' }))

    expect(await screen.findByRole('textbox', { name: /offline recovery code/i })).toHaveValue(
      'replacement-example',
    )
  })

  it('shouldOfferSignInWithTheNewPasswordWhenTheAdminResetAnswerIsLost', async () => {
    server.use(
      http.post('/api/auth/password-reset/redeem', () => HttpResponse.error(), { once: true }),
      http.post('/api/auth/password-reset/redeem', () =>
        HttpResponse.json({ code: 'INVALID_CODE', message: 'Already used.' }, { status: 404 }),
      ),
    )
    const { user } = renderAppAt('/reset')
    await user.type(await screen.findByLabelText(/^reset code/i), 'example')
    await user.type(screen.getByLabelText(/^new password/i), 'new passphrase')
    await user.type(screen.getByLabelText(/^confirm password/i), 'new passphrase')
    await user.keyboard('{Enter}')

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/password may already have changed/i)
    expect(alert).not.toHaveTextContent(/recovery code/i)
    const link = screen.getByRole('link', { name: 'Sign in' })
    expect(link).toHaveAccessibleDescription(/sign in with your new password/i)
    expect(link).toHaveAttribute('href', '/login')
    expect(link).toHaveFocus()
    expect(screen.queryByLabelText(/^new password/i)).not.toBeInTheDocument()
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
