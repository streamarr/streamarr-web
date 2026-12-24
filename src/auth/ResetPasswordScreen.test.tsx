import { fireEvent, screen } from '@testing-library/react'
import { http, HttpResponse, type JsonBodyType } from 'msw'
import { useState } from 'react'
import { describe, expect, it } from 'vitest'
import { deferred } from '../test/deferred'
import { renderWithProviders } from '../test/render'
import { server } from '../test/server'
import { ResetPasswordScreen } from './ResetPasswordScreen'

const REDEEM = '/api/auth/password-reset/redeem'
const CODE = 'reset-1234.super-secret'

function redeemAnswers({ body, ...init }: ResponseInit & { body: JsonBodyType }) {
  server.use(http.post(REDEEM, () => HttpResponse.json(body, init)))
}

async function submitNewPassword(
  user: ReturnType<typeof import('@testing-library/user-event').default.setup>,
) {
  await user.type(screen.getByLabelText(/^password reset code/i), CODE)
  await user.type(screen.getByLabelText(/^new password/i), 'brand new passphrase')
  await user.type(screen.getByLabelText(/^confirm password/i), 'brand new passphrase')
  await user.click(screen.getByRole('button', { name: 'Set new password' }))
}

function RendersAgain() {
  const [, setCount] = useState(0)
  return (
    <>
      <ResetPasswordScreen />
      <button onClick={() => setCount((count) => count + 1)}>Render again</button>
    </>
  )
}

describe('ResetPasswordScreen', () => {
  it('shouldOfferSignInWhenTheResetCompletesInCookieMode', async () => {
    let sentBody: unknown
    server.use(
      http.post(REDEEM, async ({ request }) => {
        sentBody = await request.json()
        return HttpResponse.json({})
      }),
    )
    const { user } = renderWithProviders(<ResetPasswordScreen />)

    await submitNewPassword(user)

    expect(await screen.findByRole('heading', { name: 'Password changed' })).toHaveFocus()
    const link = screen.getByRole('link', { name: 'Sign in' })
    expect(link).toHaveAccessibleDescription(
      'Every signed-in session was signed out. Sign in with your new password.',
    )

    expect(link).toHaveAttribute('href', '/login')
    expect(sentBody).toEqual({
      code: CODE,
      newPassword: 'brand new passphrase',
      cookieMode: true,
    })
  })

  it('shouldPreventAnotherSubmissionWhenRedemptionIsPending', async () => {
    const pending = deferred()
    server.use(
      http.post(
        REDEEM,
        async () => {
          await pending.promise
          return HttpResponse.json({})
        },
        { once: true },
      ),
      http.post(REDEEM, () =>
        HttpResponse.json({ code: 'INVALID_CODE', message: 'Already used.' }, { status: 404 }),
      ),
    )
    const { user } = renderWithProviders(<ResetPasswordScreen />)
    await submitNewPassword(user)

    try {
      const submit = screen.getByRole('button', { name: 'Set new password' })
      expect(submit).toBeDisabled()
      await user.click(screen.getByLabelText(/^confirm password/i))
      await user.keyboard('{Enter}')
      expect(submit).toBeDisabled()
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    } finally {
      pending.resolve()
    }

    expect(await screen.findByRole('heading', { name: 'Password changed' })).toBeVisible()
  })

  it('shouldOfferTheWayBackToSignInWhenTheCodeIsInvalid', async () => {
    redeemAnswers({
      status: 404,
      body: { code: 'INVALID_CODE', message: 'This code cannot be used.' },
    })
    const { user } = renderWithProviders(<ResetPasswordScreen />)

    await submitNewPassword(user)

    expect(await screen.findByRole('alert')).toHaveTextContent('This code cannot be used.')
    expect(screen.getByRole('link', { name: 'Back to sign in' })).toHaveAttribute('href', '/login')
  })

  it('shouldShowTheServerMessageWhenTheThrottleOmitsRetryAfter', async () => {
    redeemAnswers({
      status: 429,
      body: {
        code: 'TOO_MANY_ATTEMPTS',
        message: 'Too many failed credential attempts. Try again later.',
      },
    })
    const { user } = renderWithProviders(<ResetPasswordScreen />)

    await submitNewPassword(user)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Too many failed credential attempts. Try again later.',
    )
  })

  it('shouldSayHowLongToWaitWhenTheThrottleCarriesRetryAfter', async () => {
    redeemAnswers({
      status: 429,
      headers: { 'Retry-After': '30' },
      body: {
        code: 'TOO_MANY_ATTEMPTS',
        message: 'Too many failed credential attempts. Try again later.',
      },
    })
    const { user } = renderWithProviders(<ResetPasswordScreen />)

    await submitNewPassword(user)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Too many attempts. Try again in 30 seconds.',
    )
  })

  it('shouldExplainThatThePasswordCannotBeUsedWhenValidationRefusesIt', async () => {
    redeemAnswers({ status: 400, body: { errors: [{ field: 'newPassword' }] } })
    const { user } = renderWithProviders(<ResetPasswordScreen />)

    await submitNewPassword(user)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'That password cannot be used. Choose a different one.',
    )
  })

  it.each([
    {
      status: 503,
      code: 'CREDENTIAL_VERIFICATION_UNAVAILABLE',
      message: 'Credential verification is temporarily unavailable.',
    },
    {
      status: 503,
      code: 'RESOURCE_BUSY',
      message: 'Another change is in progress; try again shortly.',
    },
  ])(
    'shouldAllowRetryWithoutRetypingWhenTheServerRefusesTheChange($code)',
    async ({ status, code, message }) => {
      server.use(
        http.post(REDEEM, () => HttpResponse.json({ code, message }, { status }), { once: true }),
        http.post(REDEEM, () => HttpResponse.json({})),
      )
      const { user } = renderWithProviders(<ResetPasswordScreen />)

      await submitNewPassword(user)

      expect(await screen.findByRole('alert')).toHaveTextContent(message)
      await user.click(screen.getByRole('button', { name: 'Set new password' }))
      expect(await screen.findByRole('heading', { name: 'Password changed' })).toBeVisible()
    },
  )

  it('shouldOfferSignInWithTheNewPasswordWhenTheAnswerIsLost', async () => {
    server.use(http.post(REDEEM, () => HttpResponse.error()))
    const { user } = renderWithProviders(<ResetPasswordScreen />)

    await submitNewPassword(user)

    expect(
      await screen.findByRole('heading', { name: 'Couldn’t confirm the password change' }),
    ).toHaveFocus()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    const link = screen.getByRole('link', { name: 'Sign in' })
    expect(link).toHaveAccessibleDescription(
      'Your password may already have changed. Try to sign in with your new password.',
    )
    expect(link).toHaveAttribute('href', '/login')
    expect(screen.queryByLabelText(/^new password/i)).not.toBeInTheDocument()
  })

  it('shouldLeaveTheFocusAloneWhenTheOutcomeRendersAgain', async () => {
    redeemAnswers({ status: 200, body: {} })
    const { user } = renderWithProviders(<RendersAgain />)
    await submitNewPassword(user)
    expect(await screen.findByRole('heading', { name: 'Password changed' })).toHaveFocus()

    await user.click(screen.getByRole('button', { name: 'Render again' }))

    expect(screen.getByRole('button', { name: 'Render again' })).toHaveFocus()
  })

  it.each([
    { status: 503, body: {} },
    { status: 503, body: { message: 'Credential verification is temporarily unavailable.' } },
    {
      status: 500,
      body: { code: 'INTERNAL_ERROR', message: 'The request could not be completed.' },
    },
    { status: 502, body: { code: 'INTERNAL_ERROR', message: 'Bad gateway.' } },
  ])(
    'shouldTreatTheResetAsUnconfirmedWhenTheResponseIsIndeterminate($status, $body)',
    async ({ status, body }) => {
      redeemAnswers({ status, body })
      const { user } = renderWithProviders(<ResetPasswordScreen />)

      await submitNewPassword(user)

      expect(await screen.findByText(/password may already have changed/i)).toBeVisible()
      expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/login')
    },
  )

  it('shouldExplainHowToRecoverWhenCsrfRetryIsRejected', async () => {
    redeemAnswers({
      status: 403,
      body: { code: 'CSRF_TOKEN_REQUIRED', message: 'The CSRF token is missing or invalid.' },
    })
    const { user } = renderWithProviders(<ResetPasswordScreen />)

    await submitNewPassword(user)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Your session security check failed. Reload the page and try again.',
    )
  })

  it('shouldFallBackToAGenericSentenceWhenTheServerRefusesWithoutAMessage', async () => {
    redeemAnswers({ status: 403, body: {} })
    const { user } = renderWithProviders(<ResetPasswordScreen />)

    await submitNewPassword(user)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Something went wrong. Please try again.',
    )
  })

  it('shouldRevealAndHideOnlyTheCodeWhenCheckingItFromTheKeyboard', async () => {
    const { user } = renderWithProviders(<ResetPasswordScreen />)
    const code = screen.getByLabelText(/^password reset code/i)
    expect(code).toHaveAttribute('type', 'password')
    expect(code).toHaveAttribute('autocomplete', 'off')
    await user.type(code, CODE)

    await user.tab()
    expect(screen.getByRole('button', { name: 'Show password reset code' })).toHaveFocus()
    await user.keyboard(' ')

    expect(code).toHaveAttribute('type', 'text')
    expect(code).toHaveValue(CODE)
    expect(screen.getByLabelText(/^new password/i)).toHaveAttribute('type', 'password')
    expect(screen.getByRole('button', { name: 'Hide password reset code' })).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(code).toHaveAttribute('type', 'password')
  })

  it.each([{ persisted: true }, { persisted: false }])(
    'shouldClearUnsubmittedSecretsWhenThePersonLeavesThePage(persisted $persisted)',
    async ({ persisted }) => {
      const { user } = renderWithProviders(<ResetPasswordScreen />)
      const code = screen.getByLabelText(/^password reset code/i)
      const password = screen.getByLabelText(/^new password/i)
      const confirm = screen.getByLabelText(/^confirm password/i)
      await user.type(code, CODE)
      await user.click(screen.getByRole('button', { name: 'Show password reset code' }))
      expect(code).toHaveAttribute('type', 'text')
      await user.type(password, 'example')
      await user.type(confirm, 'example')

      fireEvent(window, new PageTransitionEvent('pagehide', { persisted }))

      expect(code).toHaveValue('')
      expect(code).toHaveAttribute('type', 'password')
      expect(password).toHaveValue('')
      expect(confirm).toHaveValue('')
    },
  )
})
