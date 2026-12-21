import { isDeepStrictEqual } from 'node:util'
import { fireEvent, screen } from '@testing-library/react'
import { http, HttpResponse, type JsonBodyType } from 'msw'
import { describe, expect, it } from 'vitest'
import { renderWithProviders } from '../test/render'
import { server } from '../test/server'
import { ResetPasswordScreen } from './ResetPasswordScreen'

const CODE = 'reset-1234.super-secret'

function redeemAnswers(
  body: JsonBodyType,
  init: ResponseInit,
  path = '/api/auth/password-reset/redeem',
) {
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
      redeemAnswers(
        { code: 'INVALID_CODE', message: 'That code is not redeemable.' },
        { status: 404 },
        path,
      )
      const { user } = renderWithProviders(<ResetPasswordScreen method={method} />)

      await submitNewPassword(user)

      expect(await screen.findByRole('alert')).toHaveTextContent('That code is not redeemable.')
      expect(screen.getByRole('link', { name: 'Back to sign in' })).toHaveAttribute(
        'href',
        '/login',
      )
    },
  )

  it('shouldShowTheServersThrottleSentenceOnTooManyAttempts', async () => {
    redeemAnswers(
      {
        code: 'TOO_MANY_ATTEMPTS',
        message: 'Too many failed credential attempts. Try again later.',
      },
      { status: 429 },
    )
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
      redeemAnswers(
        {
          code: 'TOO_MANY_ATTEMPTS',
          message: 'Too many failed credential attempts. Try again later.',
        },
        { status: 429, headers: { 'Retry-After': seconds } },
        path,
      )
      const { user } = renderWithProviders(<ResetPasswordScreen method={method} />)

      await submitNewPassword(user)

      expect(await screen.findByRole('alert')).toHaveTextContent(
        `Too many attempts. Try again in ${wait}.`,
      )
    },
  )

  it('shouldExplainThatThePasswordCannotBeUsedWhenValidationRefusesIt', async () => {
    redeemAnswers({ errors: [{ field: 'newPassword' }] }, { status: 400 })
    const { user } = renderWithProviders(<ResetPasswordScreen />)

    await submitNewPassword(user)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'That password cannot be used. Choose a different one.',
    )
  })

  it('shouldFallBackToAGenericSentenceWhenTheServerSaysNothing', async () => {
    redeemAnswers({}, { status: 503 })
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
    await user.type(password, 'example')
    await user.type(confirm, 'example')

    fireEvent(window, new PageTransitionEvent('pagehide', { persisted: true }))

    expect(code).toHaveValue('')
    expect(password).toHaveValue('')
    expect(confirm).toHaveValue('')
  })
})
