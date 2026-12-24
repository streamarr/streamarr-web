import { fireEvent, screen, waitFor } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { describe, expect, it, vi } from 'vitest'
import { renderWithProviders } from '../test/render'
import { server } from '../test/server'
import { LoginForm } from './LoginForm'

const TOKENS = {
  accessTokenExpiresAt: '2026-07-08T12:10:00Z',
  scope: 'profile',
}

const EMAIL = 'user@example.com'
const PASSWORD = 'correct horse battery staple'

function refusal(status: number, code: string) {
  return HttpResponse.json({ code, message: 'Refused.' }, { status })
}

async function fillAndSubmit(
  user: ReturnType<typeof import('@testing-library/user-event').default.setup>,
) {
  await user.type(screen.getByLabelText(/^email/i), EMAIL)
  await user.type(screen.getByLabelText(/^password/i), PASSWORD)
  await user.click(screen.getByRole('button', { name: /sign in/i }))
}

describe('LoginForm', () => {
  it('shouldAuthenticateAndReportScopeOnSuccess', async () => {
    server.use(http.post('/api/auth/login', () => HttpResponse.json(TOKENS)))
    const onAuthenticated = vi.fn()
    const { user } = renderWithProviders(<LoginForm onAuthenticated={onAuthenticated} />)

    await fillAndSubmit(user)

    await waitFor(() => expect(onAuthenticated).toHaveBeenCalledWith(TOKENS))
  })

  it('shouldSignInWhenAStaleAuthCookieMakesTheServerDemandCsrf', async () => {
    document.cookie = 'XSRF-TOKEN=csrf-abc'
    // A stale access cookie on the login POST puts it under the server's CSRF matcher.
    server.use(
      http.post('/api/auth/login', ({ request }) =>
        request.headers.get('X-XSRF-TOKEN')
          ? HttpResponse.json(TOKENS)
          : HttpResponse.json({ code: 'FORBIDDEN' }, { status: 403 }),
      ),
    )
    const onAuthenticated = vi.fn()
    const { user } = renderWithProviders(<LoginForm onAuthenticated={onAuthenticated} />)

    await fillAndSubmit(user)

    await waitFor(() => expect(onAuthenticated).toHaveBeenCalledWith(TOKENS))
  })

  it('shouldShowTheServersRefusalAndNotAuthenticateOnInvalidCredentials', async () => {
    server.use(
      http.post('/api/auth/login', () =>
        HttpResponse.json(
          { code: 'INVALID_CREDENTIALS', message: 'Invalid email or password.' },
          { status: 401 },
        ),
      ),
    )
    const onAuthenticated = vi.fn()
    const { user } = renderWithProviders(<LoginForm onAuthenticated={onAuthenticated} />)

    await fillAndSubmit(user)

    expect(await screen.findByRole('alert')).toHaveTextContent('Invalid email or password.')
    expect(onAuthenticated).not.toHaveBeenCalled()
  })

  it('shouldAnnounceTheServerWaitWhenSignInIsThrottled', async () => {
    server.use(
      http.post('/api/auth/login', () =>
        HttpResponse.json(
          { code: 'TOO_MANY_ATTEMPTS', message: 'Too many attempts. Try again later.' },
          { status: 429, headers: { 'Retry-After': '37' } },
        ),
      ),
    )
    const { user } = renderWithProviders(<LoginForm onAuthenticated={vi.fn()} />)

    await fillAndSubmit(user)

    expect(await screen.findByRole('alert')).toHaveTextContent('Try again in 37 seconds.')
  })

  it('shouldShowTheServerMessageWhenTheThrottleOmitsRetryAfter', async () => {
    server.use(
      http.post('/api/auth/login', () =>
        HttpResponse.json(
          {
            code: 'TOO_MANY_ATTEMPTS',
            message: 'Too many failed login attempts. Try again later.',
          },
          { status: 429 },
        ),
      ),
    )
    const { user } = renderWithProviders(<LoginForm onAuthenticated={vi.fn()} />)

    await fillAndSubmit(user)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Too many failed login attempts. Try again later.',
    )
  })

  it('shouldExplainHowToRecoverWhenCsrfRetryIsRejected', async () => {
    server.use(
      http.post('/api/auth/login', () =>
        HttpResponse.json(
          { code: 'CSRF_TOKEN_REQUIRED', message: 'The CSRF token is missing or invalid.' },
          { status: 403 },
        ),
      ),
    )
    const { user } = renderWithProviders(<LoginForm onAuthenticated={vi.fn()} />)

    await fillAndSubmit(user)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Your session security check failed. Reload the page and try again.',
    )
  })

  it.each([
    ['NoAnswer', () => HttpResponse.error()],
    ['AServerError', () => refusal(500, 'INTERNAL_ERROR')],
    ['ABusyServer', () => refusal(503, 'RESOURCE_BUSY')],
    ['TooManyAttempts', () => refusal(429, 'TOO_MANY_ATTEMPTS')],
  ])('shouldKeepThePasswordAfter%s', async (_cause, failure) => {
    server.use(http.post('/api/auth/login', failure))
    const { user } = renderWithProviders(<LoginForm onAuthenticated={vi.fn()} />)

    await fillAndSubmit(user)

    await screen.findByRole('alert')
    expect(screen.getByLabelText(/^password/i)).toHaveValue(PASSWORD)
  })

  it.each([
    ['AWrongEmailOrPassword', () => refusal(401, 'INVALID_CREDENTIALS')],
    ['AnyOtherRefusal', () => refusal(400, 'VALIDATION_ERROR')],
  ])('shouldClearOnlyThePasswordAfter%s', async (_cause, failure) => {
    server.use(http.post('/api/auth/login', failure))
    const { user } = renderWithProviders(<LoginForm onAuthenticated={vi.fn()} />)

    await fillAndSubmit(user)

    await screen.findByRole('alert')
    expect(screen.getByLabelText(/^password/i)).toHaveValue('')
    expect(screen.getByLabelText(/^email/i)).toHaveValue(EMAIL)
  })

  it('shouldClearThePasswordOnceSignInSucceeds', async () => {
    server.use(http.post('/api/auth/login', () => HttpResponse.json(TOKENS)))
    const { user } = renderWithProviders(<LoginForm onAuthenticated={vi.fn()} />)

    await fillAndSubmit(user)

    await waitFor(() => expect(screen.getByLabelText(/^password/i)).toHaveValue(''))
  })

  it('shouldClearThePasswordWhenTheBrowserSuspendsSignIn', async () => {
    const { user } = renderWithProviders(<LoginForm onAuthenticated={vi.fn()} />)
    const password = screen.getByLabelText(/^password/i)
    await user.type(password, 'example')

    fireEvent(window, new PageTransitionEvent('pagehide', { persisted: true }))

    expect(password).toHaveValue('')
  })
})
