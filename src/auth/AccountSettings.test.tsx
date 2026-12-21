import { isDeepStrictEqual } from 'node:util'
import { fireEvent, screen } from '@testing-library/react'
import { graphql, http, HttpResponse } from 'msw'
import { describe, expect, it, vi } from 'vitest'
import { watchingConnection } from '../test/continueWatchingFixtures'
import { deferred } from '../test/deferred'
import { meFixture } from '../test/meFixture'
import { renderAppAt } from '../test/render'
import { server } from '../test/server'
import { signIn } from '../test/signIn'

function signedIn({ deviceBound = false } = {}) {
  const me = meFixture({ scope: 'profile', householdRole: 'MEMBER', deviceBound })
  server.use(
    graphql.query('Me', () => HttpResponse.json({ data: { me } })),
    graphql.query('Libraries', () => HttpResponse.json({ data: { libraries: [] } })),
    graphql.query('Home', () =>
      HttpResponse.json({ data: { continueWatching: watchingConnection([]), libraries: [] } }),
    ),
  )
}

async function generateCode(user: ReturnType<typeof renderAppAt>['user']) {
  await user.type(await screen.findByLabelText(/^current password/i), 'example password')
  await user.click(screen.getByRole('button', { name: /generate new code/i }))
}

describe('Account settings', () => {
  it('shouldFindOfflineRecoveryFromTheMenuWhenSignedInWithoutAdminRights', async () => {
    signedIn()
    const { user } = renderAppAt('/')

    await user.click(await screen.findByRole('button', { name: /profile menu/i }))
    await user.click(screen.getByRole('button', { name: 'Account settings' }))

    expect(await screen.findByRole('heading', { name: 'Offline recovery code' })).toBeVisible()
    expect(screen.getByText(/replaces any previous code/i)).toBeVisible()
  })

  it('shouldHideAccountSettingsAndRefuseDirectAccessWhenOnALinkedDevice', async () => {
    signedIn({ deviceBound: true })
    const { user } = renderAppAt('/settings/account')

    expect(await screen.findByRole('alert')).toHaveTextContent(/linked device/i)
    expect(screen.queryByLabelText(/^current password/i)).not.toBeInTheDocument()
    await user.click(await screen.findByRole('button', { name: /profile menu/i }))
    expect(screen.queryByRole('button', { name: 'Account settings' })).not.toBeInTheDocument()
  })

  it('shouldShowTheNewCodeOnceWhenTheCurrentPasswordIsAccepted', async () => {
    signedIn()
    server.use(
      http.post('/api/auth/recovery-code', async ({ request }) =>
        isDeepStrictEqual(await request.json(), { currentPassword: 'example password' })
          ? HttpResponse.json({ recoveryCode: 'account-example' })
          : HttpResponse.json({}, { status: 401 }),
      ),
    )
    const { user } = renderAppAt('/settings/account')

    await generateCode(user)

    const code = await screen.findByRole('textbox', { name: /offline recovery code/i })
    expect(code).toHaveValue('account-example')
    expect(screen.queryByLabelText(/^current password/i)).not.toBeInTheDocument()
    await user.click(screen.getByRole('checkbox', { name: /saved my recovery code/i }))
    await user.click(screen.getByRole('button', { name: 'Continue' }))

    expect(code).not.toBeInTheDocument()
    expect(screen.getByLabelText(/^current password/i)).toHaveValue('')
  })

  it.each([
    { status: 401, code: 'INVALID_CREDENTIALS', message: 'Invalid credentials.' },
    { status: 403, code: 'DEVICE_BOUND_SESSION', message: 'This device may only view.' },
  ])(
    'shouldExplainTheRefusalAndClearThePasswordWhenIssuanceFails($code)',
    async ({ status, code, message }) => {
      signedIn()
      server.use(
        http.post('/api/auth/recovery-code', () =>
          HttpResponse.json({ code, message }, { status }),
        ),
      )
      const { user } = renderAppAt('/settings/account')

      await generateCode(user)

      expect(await screen.findByRole('alert')).toHaveTextContent(message)
      expect(screen.getByLabelText(/^current password/i)).toHaveValue('')
      expect(
        screen.queryByRole('textbox', { name: /offline recovery code/i }),
      ).not.toBeInTheDocument()
    },
  )

  it('shouldPreventAnotherSubmissionWhenCodeGenerationIsPending', async () => {
    signedIn()
    const pending = deferred()
    server.use(
      http.post(
        '/api/auth/recovery-code',
        async () => {
          await pending.promise
          return HttpResponse.json({ recoveryCode: 'first-example' })
        },
        { once: true },
      ),
      http.post('/api/auth/recovery-code', () =>
        HttpResponse.json({ recoveryCode: 'replacement-example' }),
      ),
    )
    const { user } = renderAppAt('/settings/account')
    await generateCode(user)

    try {
      const submit = screen.getByRole('button', { name: /generate new code/i })
      expect(submit).toBeDisabled()
      await user.click(screen.getByLabelText(/^current password/i))
      await user.keyboard('{Enter}')
      expect(submit).toBeDisabled()
      expect(screen.queryByLabelText(/^offline recovery code/i)).not.toBeInTheDocument()
    } finally {
      pending.resolve()
    }

    expect(await screen.findByLabelText(/^offline recovery code/i)).toHaveValue('first-example')
  })

  it('shouldWarnThatTheCodeMayHaveChangedWhenTheIssuanceAnswerIsLost', async () => {
    signedIn()
    server.use(http.post('/api/auth/recovery-code', () => HttpResponse.error()))
    const { user } = renderAppAt('/settings/account')

    await generateCode(user)

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/couldn’t confirm whether the code changed/i)
    expect(alert).toHaveTextContent(/generate a new one before relying on it/i)
    expect(screen.getByLabelText(/^current password/i)).toHaveValue('')
    expect(screen.queryByLabelText(/^offline recovery code/i)).not.toBeInTheDocument()
  })

  it('shouldKeepTheCodeVisibleWhenLeavingWithoutSavingIsCancelled', async () => {
    signedIn()
    server.use(
      http.post('/api/auth/recovery-code', () =>
        HttpResponse.json({ recoveryCode: 'unsaved-example' }),
      ),
    )
    vi.stubGlobal('confirm', () => false)
    const { user } = renderAppAt('/settings/account')
    await generateCode(user)
    const home = screen.getByRole('link', { name: 'Home' })
    const code = await screen.findByRole('textbox', { name: /offline recovery code/i })

    await user.click(home)

    expect(code).toBeVisible()
    await user.click(screen.getByRole('checkbox', { name: /saved my recovery code/i }))
    await user.click(home)

    expect(await screen.findByText(/nothing to watch yet/i)).toBeVisible()
    expect(code).not.toBeInTheDocument()
  })

  it('shouldDiscardTheUnsavedCodeImmediatelyWhenSigningOut', async () => {
    signedIn()
    server.use(
      http.post('/api/auth/recovery-code', () =>
        HttpResponse.json({ recoveryCode: 'unsaved-example' }),
      ),
      http.post('/api/auth/refresh/revoke', () => new HttpResponse(null, { status: 204 })),
    )
    vi.stubGlobal('confirm', () => false)
    const { user } = renderAppAt('/settings/account')
    await generateCode(user)
    const code = await screen.findByRole('textbox', { name: /offline recovery code/i })

    await user.click(screen.getByRole('button', { name: /profile menu/i }))
    await user.click(screen.getByRole('button', { name: 'Sign out' }))

    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeVisible()
    expect(code).not.toBeInTheDocument()
  })

  it('shouldAnnounceTheWaitWhenCurrentPasswordVerificationIsThrottled', async () => {
    signedIn()
    server.use(
      http.post('/api/auth/recovery-code', () =>
        HttpResponse.json(
          { code: 'TOO_MANY_ATTEMPTS' },
          { status: 429, headers: { 'Retry-After': '75' } },
        ),
      ),
    )
    const { user } = renderAppAt('/settings/account')

    await generateCode(user)

    expect(await screen.findByRole('alert')).toHaveTextContent('Try again in 75 seconds.')
  })

  it('shouldOfferRetryWhenAccountAccessCannotBeConfirmed', async () => {
    signedIn()
    server.use(
      http.post('/api/auth/login', () =>
        HttpResponse.json({ accessTokenExpiresAt: '2026-08-05T12:00:00Z', scope: 'profile' }),
      ),
      graphql.query('Me', () => HttpResponse.error(), { once: true }),
    )
    const { user } = renderAppAt('/login?redirect=/settings/account')

    await signIn(user)

    expect(await screen.findByRole('alert')).toHaveTextContent(/couldn’t confirm access/i)
    expect(screen.queryByLabelText(/^current password/i)).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByLabelText(/^current password/i)).toBeVisible()
  })

  it('shouldDiscardTheCodeBeforeTheBrowserCachesThePageWhenLeaving', async () => {
    signedIn()
    server.use(
      http.post('/api/auth/recovery-code', () =>
        HttpResponse.json({ recoveryCode: 'history-example' }),
      ),
    )
    const { user } = renderAppAt('/settings/account')
    await generateCode(user)
    const code = await screen.findByRole('textbox', { name: /offline recovery code/i })

    fireEvent(window, new PageTransitionEvent('pagehide', { persisted: true }))

    expect(code).not.toBeInTheDocument()
    expect(screen.getByLabelText(/^current password/i)).toHaveValue('')
  })

  it('shouldClearTheCurrentPasswordWhenTheBrowserSuspendsSettings', async () => {
    signedIn()
    const { user } = renderAppAt('/settings/account')
    const password = await screen.findByLabelText(/^current password/i)
    await user.type(password, 'example')

    fireEvent(window, new PageTransitionEvent('pagehide', { persisted: true }))

    expect(password).toHaveValue('')
  })
})
