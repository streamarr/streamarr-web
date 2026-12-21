import { isDeepStrictEqual } from 'node:util'
import { fireEvent, screen } from '@testing-library/react'
import { http, HttpResponse, type JsonBodyType } from 'msw'
import { describe, expect, it } from 'vitest'
import { deferred } from '../test/deferred'
import { renderWithProviders } from '../test/render'
import { server } from '../test/server'
import { ResetPasswordScreen } from './ResetPasswordScreen'

const CODE = 'reset-1234.super-secret'

function redeemAnswers({
  body,
  path = '/api/auth/password-reset/redeem',
  ...init
}: ResponseInit & { body: JsonBodyType; path?: string }) {
  server.use(http.post(path, () => HttpResponse.json(body, init)))
}

function acceptCode(path: string, response: JsonBodyType) {
  server.use(
    http.post(path, async ({ request }) =>
      isDeepStrictEqual(await request.json(), {
        code: CODE,
        newPassword: 'brand new passphrase',
        cookieMode: true,
      })
        ? HttpResponse.json(response)
        : HttpResponse.json({}, { status: 400 }),
    ),
  )
}

async function submitNewPassword(
  user: ReturnType<typeof import('@testing-library/user-event').default.setup>,
) {
  await user.type(screen.getByLabelText(/^(reset|offline recovery) code/i), CODE)
  await user.type(screen.getByLabelText(/^new password/i), 'brand new passphrase')
  await user.type(screen.getByLabelText(/^confirm password/i), 'brand new passphrase')
  await user.click(screen.getByRole('button', { name: 'Set new password' }))
}

describe('ResetPasswordScreen', () => {
  it('shouldPreventAnotherSubmissionWhenRedemptionIsPending', async () => {
    const path = '/api/auth/password-reset/redeem'
    const pending = deferred()
    server.use(
      http.post(
        path,
        async () => {
          await pending.promise
          return HttpResponse.json({})
        },
        { once: true },
      ),
      http.post(path, () =>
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

    expect(await screen.findByRole('link', { name: 'Sign in' })).toHaveFocus()
  })

  it('shouldOfferSignInWhenTheServerAdminResetCompletesInCookieMode', async () => {
    acceptCode('/api/auth/password-reset/redeem', {})
    const { user } = renderWithProviders(<ResetPasswordScreen />)

    await submitNewPassword(user)

    expect(await screen.findByText('Password changed')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAccessibleDescription(
      /this browser.*new password.*one attempt.*five minutes/i,
    )
    expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/login')
  })

  it.each([
    { method: 'admin', path: '/api/auth/password-reset/redeem' },
    { method: 'offline', path: '/api/auth/recovery-code/redeem' },
  ] as const)(
    'shouldOfferAnotherWayBackWhenTheCodeIsInvalid($method)',
    async ({ method, path }) => {
      redeemAnswers({
        path,
        status: 404,
        body: { code: 'INVALID_CODE', message: 'That code is not redeemable.' },
      })
      const { user } = renderWithProviders(<ResetPasswordScreen method={method} />)

      await submitNewPassword(user)

      expect(await screen.findByRole('alert')).toHaveTextContent('That code is not redeemable.')
      expect(screen.getByRole('link', { name: 'Back to sign in' })).toHaveAttribute(
        'href',
        '/login',
      )
    },
  )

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

  it.each([
    { method: 'admin', path: '/api/auth/password-reset/redeem', seconds: '30', wait: '30 seconds' },
    { method: 'offline', path: '/api/auth/recovery-code/redeem', seconds: '1', wait: '1 second' },
  ] as const)(
    'shouldSayHowLongToWaitWhenTheThrottleCarriesRetryAfter($method)',
    async ({ method, path, seconds, wait }) => {
      redeemAnswers({
        path,
        status: 429,
        headers: { 'Retry-After': seconds },
        body: {
          code: 'TOO_MANY_ATTEMPTS',
          message: 'Too many failed credential attempts. Try again later.',
        },
      })
      const { user } = renderWithProviders(<ResetPasswordScreen method={method} />)

      await submitNewPassword(user)

      expect(await screen.findByRole('alert')).toHaveTextContent(
        `Too many attempts. Try again in ${wait}.`,
      )
    },
  )

  it('shouldExplainThatThePasswordCannotBeUsedWhenValidationRefusesIt', async () => {
    redeemAnswers({ status: 400, body: { errors: [{ field: 'newPassword' }] } })
    const { user } = renderWithProviders(<ResetPasswordScreen />)

    await submitNewPassword(user)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'That password cannot be used. Choose a different one.',
    )
  })

  it('shouldExplainHowToReplaceTheMissingCodeWhenTheOfflineResetAnswerIsLost', async () => {
    server.use(http.post('/api/auth/recovery-code/redeem', () => HttpResponse.error()))
    const { user } = renderWithProviders(<ResetPasswordScreen method="offline" />)

    await submitNewPassword(user)

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/password may already have changed/i)
    expect(alert).toHaveTextContent(/sign in with your new password/i)
    expect(alert).toHaveTextContent(/account settings.*generate and save a new recovery code/i)
    expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/login')
    expect(screen.queryByLabelText(/^offline recovery code/i)).not.toBeInTheDocument()
    expect(screen.queryByText('Password changed')).not.toBeInTheDocument()
  })

  it.each([
    {
      status: 503,
      code: 'CREDENTIAL_VERIFICATION_UNAVAILABLE',
      message: 'Credential verification is temporarily unavailable.',
    },
    { status: 500, code: 'INTERNAL_ERROR', message: 'The request could not be completed.' },
  ])(
    'shouldKeepTheResetFormWhenTheServerRefusesTheChange($code)',
    async ({ status, code, message }) => {
      redeemAnswers({ status, body: { code, message } })
      const { user } = renderWithProviders(<ResetPasswordScreen />)

      await submitNewPassword(user)

      expect(await screen.findByRole('alert')).toHaveTextContent(message)
      expect(screen.getByLabelText(/^reset code/i)).toHaveValue(CODE)
      expect(screen.getByRole('button', { name: 'Set new password' })).toBeEnabled()
    },
  )

  it.each([
    { status: 503, body: {} },
    { status: 503, body: { message: 'Credential verification is temporarily unavailable.' } },
    { status: 500, body: { code: 'UPSTREAM_ERROR', message: 'Please try again.' } },
    { status: 502, body: { code: 'INTERNAL_ERROR', message: 'Bad gateway.' } },
  ])(
    'shouldTreatTheResetAsUnconfirmedWhenTheResponseIsIndeterminate($status, $body)',
    async ({ status, body }) => {
      redeemAnswers({ status, body })
      const { user } = renderWithProviders(<ResetPasswordScreen />)

      await submitNewPassword(user)

      expect(await screen.findByRole('alert')).toHaveTextContent(
        /password may already have changed/i,
      )
      expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/login')
    },
  )

  it('shouldFallBackToAGenericSentenceWhenTheServerRefusesWithoutAMessage', async () => {
    redeemAnswers({ status: 403, body: {} })
    const { user } = renderWithProviders(<ResetPasswordScreen />)

    await submitNewPassword(user)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Something went wrong. Please try again.',
    )
  })

  it('shouldKeepTheCodePrivateWhenEnteringItManually', () => {
    renderWithProviders(<ResetPasswordScreen />)

    const code = screen.getByLabelText(/^reset code/i)
    expect(code).toHaveAttribute('type', 'password')
    expect(code).toHaveAttribute('autocomplete', 'off')
  })

  it('shouldRevealAndHideOnlyTheCodeWhenCheckingAnOfflineRecoveryCode', async () => {
    const { user } = renderWithProviders(<ResetPasswordScreen method="offline" />)
    const code = screen.getByLabelText(/^offline recovery code/i)
    expect(code).toHaveAttribute('type', 'password')
    expect(code).toHaveAttribute('autocomplete', 'off')
    await user.type(code, CODE)

    await user.tab()
    expect(screen.getByRole('button', { name: 'Show offline recovery code' })).toHaveFocus()
    await user.keyboard(' ')

    expect(code).toHaveAttribute('type', 'text')
    expect(code).toHaveValue(CODE)
    expect(screen.getByLabelText(/^new password/i)).toHaveAttribute('type', 'password')
    expect(screen.getByRole('button', { name: 'Hide offline recovery code' })).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(code).toHaveAttribute('type', 'password')
  })

  it('shouldOfferSignInOnlyAfterSavingTheReplacementWhenRecoveringOffline', async () => {
    acceptCode('/api/auth/recovery-code/redeem', { recoveryCode: 'replacement-example' })
    const { user } = renderWithProviders(<ResetPasswordScreen method="offline" />)

    await submitNewPassword(user)

    const replacement = await screen.findByRole('textbox', { name: /offline recovery code/i })
    expect(replacement).toHaveValue('replacement-example')
    expect(screen.queryByLabelText(/^new password/i)).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /sign in/i })).not.toBeInTheDocument()
    await user.tab()
    await user.keyboard('[Space]')
    await user.tab()
    await user.keyboard('[Enter]')

    expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/login')
    expect(replacement).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Sign in' })).toHaveFocus()
  })

  it('shouldForgetTheReplacementCodeWhenTheBrowserSuspendsThePage', async () => {
    acceptCode('/api/auth/recovery-code/redeem', { recoveryCode: 'replacement-example' })
    const { user } = renderWithProviders(<ResetPasswordScreen method="offline" />)
    await submitNewPassword(user)
    const replacement = await screen.findByRole('textbox', { name: /offline recovery code/i })

    fireEvent(window, new PageTransitionEvent('pagehide', { persisted: true }))

    expect(replacement).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Sign in' })).toBeVisible()
  })

  it('shouldClearUnsubmittedSecretsWhenTheBrowserSuspendsTheForm', async () => {
    const { user } = renderWithProviders(<ResetPasswordScreen method="offline" />)
    const code = screen.getByLabelText(/^offline recovery code/i)
    const password = screen.getByLabelText(/^new password/i)
    const confirm = screen.getByLabelText(/^confirm password/i)
    await user.type(code, CODE)
    await user.click(screen.getByRole('button', { name: 'Show offline recovery code' }))
    expect(code).toHaveAttribute('type', 'text')
    await user.type(password, 'example')
    await user.type(confirm, 'example')

    fireEvent(window, new PageTransitionEvent('pagehide', { persisted: true }))

    expect(code).toHaveValue('')
    expect(code).toHaveAttribute('type', 'password')
    expect(password).toHaveValue('')
    expect(confirm).toHaveValue('')
  })
})
