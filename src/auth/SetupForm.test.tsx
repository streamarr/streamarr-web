import { fireEvent, screen, waitFor } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { describe, expect, it, vi } from 'vitest'
import { refuseCsrfToken } from '../test/csrfCookie'
import { renderWithProviders } from '../test/render'
import { server } from '../test/server'
import { SetupForm } from './SetupForm'

const TOKENS = { accessTokenExpiresAt: '2026-07-08T12:10:00Z', scope: 'profile' }

const TOO_LONG = 'This name is too long. It can have at most 100 characters.'
const FOX = '\u{1F98A}'

type User = ReturnType<typeof renderWithProviders>['user']

async function fillIn(user: User) {
  await user.type(screen.getByLabelText(/^email/i), 'admin@example.com')
  await user.type(screen.getByLabelText(/display name/i), 'Admin')
  await user.type(screen.getByLabelText(/^password/i), 'correct horse battery staple')
  await user.type(screen.getByLabelText(/household name/i), 'Home')
  await user.type(screen.getByLabelText(/profile name/i), 'Owner')
}

async function completeWizard(user: User) {
  await fillIn(user)
  await user.click(screen.getByRole('button', { name: /create/i }))
}

describe('SetupForm', () => {
  it('shouldCreateIdentityAndAuthenticateOnSubmit', async () => {
    let body: unknown
    server.use(
      http.post('/api/auth/setup', async ({ request }) => {
        body = await request.json()
        return HttpResponse.json(TOKENS, { status: 201 })
      }),
    )
    const onAuthenticated = vi.fn()
    const { user } = renderWithProviders(<SetupForm onAuthenticated={onAuthenticated} />)

    await completeWizard(user)

    await waitFor(() => expect(onAuthenticated).toHaveBeenCalledWith(TOKENS))
    expect(body).toMatchObject({
      email: 'admin@example.com',
      displayName: 'Admin',
      householdName: 'Home',
      profileName: 'Owner',
      cookieMode: true,
    })
  })

  it.each(['Display name', 'Household name', 'Profile name'])(
    'shouldKeepAPastedNameWholeAndSayThatItIsTooLongWhenItHasMoreThan100Characters(%s)',
    async (label) => {
      const sent = vi.fn()
      server.use(
        http.post('/api/auth/setup', () => {
          sent()
          return HttpResponse.json(TOKENS, { status: 201 })
        }),
      )
      const { user } = renderWithProviders(<SetupForm onAuthenticated={vi.fn()} />)
      await fillIn(user)
      const field = screen.getByRole('textbox', { name: label })
      const create = screen.getByRole('button', { name: 'Create account' })

      await user.clear(field)
      await user.paste('N'.repeat(101))

      expect(field).toHaveValue('N'.repeat(101))
      expect(field).toHaveAccessibleDescription(TOO_LONG)
      expect(screen.getByRole('alert')).toHaveTextContent(TOO_LONG)
      expect(create).toBeDisabled()
      await user.keyboard('{Enter}')
      expect(sent).not.toHaveBeenCalled()

      await user.keyboard('{Backspace}')

      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(create).toBeEnabled()
      await user.keyboard('{Enter}')
      await waitFor(() => expect(sent).toHaveBeenCalledOnce())
    },
  )

  it('shouldSendNamesOf100CharactersWithoutTheSpacesAroundThem', async () => {
    const longest = FOX.repeat(100)
    let body: unknown
    server.use(
      http.post('/api/auth/setup', async ({ request }) => {
        body = await request.json()
        return HttpResponse.json(TOKENS, { status: 201 })
      }),
    )
    const onAuthenticated = vi.fn()
    const { user } = renderWithProviders(<SetupForm onAuthenticated={onAuthenticated} />)
    await user.type(screen.getByLabelText(/^email/i), 'admin@example.com')
    await user.type(screen.getByLabelText(/^password/i), 'correct horse battery staple')

    for (const label of ['Display name', 'Household name', 'Profile name']) {
      await user.click(screen.getByRole('textbox', { name: label }))
      await user.paste(`  ${longest} `)
    }
    await user.click(screen.getByRole('button', { name: 'Create account' }))

    await waitFor(() => expect(onAuthenticated).toHaveBeenCalledWith(TOKENS))
    expect(body).toMatchObject({
      displayName: longest,
      householdName: longest,
      profileName: longest,
    })
  })

  it('shouldShowTheServersRefusalAndPointAtSignInWhenSetupAlreadyCompleted', async () => {
    server.use(
      http.post('/api/auth/setup', () =>
        HttpResponse.json(
          {
            code: 'SETUP_ALREADY_COMPLETED',
            message: 'Server setup has already been completed.',
          },
          { status: 409 },
        ),
      ),
    )
    const { user } = renderWithProviders(<SetupForm onAuthenticated={vi.fn()} />)

    await completeWizard(user)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Server setup has already been completed. Sign in instead.',
    )
  })

  it('shouldExplainHowToRecoverWhenCsrfRetryIsRejected', async () => {
    server.use(http.post('/api/auth/setup', refuseCsrfToken))
    const { user } = renderWithProviders(<SetupForm onAuthenticated={vi.fn()} />)

    await completeWizard(user)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Your session security check failed. Reload the page and try again.',
    )
  })

  it('shouldClearThePasswordWhenTheBrowserSuspendsSetup', async () => {
    const { user } = renderWithProviders(<SetupForm onAuthenticated={vi.fn()} />)
    const password = screen.getByLabelText(/^password/i)
    await user.type(password, 'example')

    fireEvent(window, new PageTransitionEvent('pagehide', { persisted: true }))

    expect(password).toHaveValue('')
  })
})
