import { fireEvent, screen, waitFor } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { describe, expect, it, vi } from 'vitest'
import { renderWithProviders } from '../test/render'
import { server } from '../test/server'
import { SetupForm } from './SetupForm'

const TOKENS = { accessTokenExpiresAt: '2026-07-08T12:10:00Z', scope: 'profile' }

async function completeWizard(
  user: ReturnType<typeof import('@testing-library/user-event').default.setup>,
) {
  await user.type(screen.getByLabelText(/^email/i), 'admin@example.com')
  await user.type(screen.getByLabelText(/display name/i), 'Admin')
  await user.type(screen.getByLabelText(/^password/i), 'correct horse battery staple')
  await user.type(screen.getByLabelText(/household name/i), 'Home')
  await user.type(screen.getByLabelText(/profile name/i), 'Owner')
  await user.click(screen.getByRole('button', { name: /create/i }))
}

describe('SetupForm', () => {
  it('shouldWaitForTheRecoveryCodeToBeSavedWhenCreatingTheFirstAccount', async () => {
    let body: unknown
    server.use(
      http.post('/api/auth/setup', async ({ request }) => {
        body = await request.json()
        return HttpResponse.json({ ...TOKENS, recoveryCode: 'first-example' }, { status: 201 })
      }),
    )
    const onAuthenticated = vi.fn()
    const { user } = renderWithProviders(<SetupForm onAuthenticated={onAuthenticated} />)

    await completeWizard(user)

    const code = await screen.findByRole('textbox', { name: /offline recovery code/i })
    expect(code).toHaveFocus()
    expect(code).toHaveValue('first-example')
    expect(code).toHaveAttribute('readonly')
    expect(code).toHaveAccessibleDescription(
      /only shown once.*offline.*separate from your password/i,
    )
    expect(screen.queryByLabelText(/^password/i)).not.toBeInTheDocument()
    const proceed = screen.getByRole('button', { name: 'Continue' })
    expect(proceed).toBeDisabled()
    expect(onAuthenticated).not.toHaveBeenCalled()

    await user.click(screen.getByRole('checkbox', { name: /saved my recovery code/i }))
    await user.click(proceed)

    await waitFor(() => expect(onAuthenticated).toHaveBeenCalledWith(TOKENS))
    expect(code).not.toBeInTheDocument()
    expect(body).toMatchObject({
      email: 'admin@example.com',
      displayName: 'Admin',
      householdName: 'Home',
      profileName: 'Owner',
      cookieMode: true,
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

  it('shouldClearThePasswordWhenTheBrowserSuspendsSetup', async () => {
    const { user } = renderWithProviders(<SetupForm onAuthenticated={vi.fn()} />)
    const password = screen.getByLabelText(/^password/i)
    await user.type(password, 'example')

    fireEvent(window, new PageTransitionEvent('pagehide', { persisted: true }))

    expect(password).toHaveValue('')
  })

  it('shouldLetTheFirstAdminContinueWithoutRestoringTheCodeWhenSetupResumes', async () => {
    server.use(
      http.post('/api/auth/setup', () =>
        HttpResponse.json({ ...TOKENS, recoveryCode: 'first-example' }, { status: 201 }),
      ),
    )
    const onAuthenticated = vi.fn()
    const { user } = renderWithProviders(<SetupForm onAuthenticated={onAuthenticated} />)
    await completeWizard(user)
    const code = await screen.findByRole('textbox', { name: /offline recovery code/i })

    fireEvent(window, new PageTransitionEvent('pagehide', { persisted: true }))

    expect(code).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Setup complete' })).toBeVisible()
    expect(onAuthenticated).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Continue' }))
    expect(onAuthenticated).toHaveBeenCalledWith(TOKENS)
  })
})
