import { Alert, Anchor, Button, PasswordInput, Stack, Text } from '@mantine/core'
import { useEffect, useRef, useState } from 'react'
import { retryMessage } from '../api/retryMessage'
import { AuthTitle } from '../ui/AuthShell'
import { AuthApiError, redeemPasswordReset } from './api'
import { CSRF_REJECTION_MESSAGE, isCsrfRejection } from './csrf'
import { useDiscardOnPageHide } from './useDiscardOnPageHide'

type Outcome = 'done' | 'unconfirmed'

// The server's validation 400 carries no sentence of its own.
const UNUSABLE_PASSWORD_MESSAGE = 'That password cannot be used. Choose a different one.'
const FALLBACK_MESSAGE = 'Something went wrong. Please try again.'

export function ResetPasswordScreen() {
  const [outcome, setOutcome] = useState<Outcome | null>(null)

  if (!outcome) return <ResetForm onOutcome={setOutcome} />
  return <ResetOutcome outcome={outcome} />
}

function ResetOutcome({ outcome }: Readonly<{ outcome: Outcome }>) {
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => heading.current?.focus(), [])

  return (
    <Stack>
      <AuthTitle ref={heading} tabIndex={-1}>
        {outcome === 'done' ? 'Password changed' : 'Couldn’t confirm the password change'}
      </AuthTitle>
      {outcome === 'unconfirmed' ? (
        // The focus announces this page. Without a role, Mantine makes this an alert.
        <Alert id="sign-in-after-reset" color="yellow" role="note">
          Your password may already have changed. Try to sign in with your new password.
        </Alert>
      ) : (
        <Text id="sign-in-after-reset">
          Every signed-in session was signed out. Sign in with your new password.
        </Text>
      )}
      <Anchor href="/login" aria-describedby="sign-in-after-reset">
        Sign in
      </Anchor>
    </Stack>
  )
}

function ResetForm({ onOutcome }: Readonly<{ onOutcome: (outcome: Outcome) => void }>) {
  const [code, setCode] = useState('')
  const [codeVisible, setCodeVisible] = useState(false)
  const [newPassword, setNewPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [failure, setFailure] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useDiscardOnPageHide(() => {
    setCode('')
    setCodeVisible(false)
    setNewPassword('')
    setConfirm('')
  })

  async function redeem(event: React.SubmitEvent) {
    event.preventDefault()
    setFailure(null)
    setBusy(true)
    try {
      await redeemPasswordReset(code, newPassword)
      onOutcome('done')
    } catch (error) {
      if (!isResetRefusal(error)) {
        onOutcome('unconfirmed')
        return
      }
      setFailure(refusalMessage(error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form onSubmit={redeem}>
      <Stack maw={480}>
        <AuthTitle>Choose a new password</AuthTitle>
        {failure && (
          <Alert color="red" role="alert">
            {failure}
          </Alert>
        )}
        <PasswordInput
          label="Password reset code"
          description="Ask a server admin for this code."
          value={code}
          onChange={(event) => setCode(event.currentTarget.value.trim())}
          visible={codeVisible}
          onVisibilityChange={setCodeVisible}
          visibilityToggleFocusable
          visibilityToggleButtonProps={{
            'aria-label': `${codeVisible ? 'Hide' : 'Show'} password reset code`,
            'aria-pressed': undefined,
          }}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          autoFocus
          required
        />
        <PasswordInput
          label="New password"
          value={newPassword}
          onChange={(event) => setNewPassword(event.currentTarget.value)}
          autoComplete="new-password"
          required
        />
        <PasswordInput
          label="Confirm password"
          autoComplete="new-password"
          value={confirm}
          onChange={(event) => setConfirm(event.currentTarget.value)}
          error={
            confirm.length > 0 && confirm !== newPassword ? "Passwords don't match" : undefined
          }
          required
        />
        <div>
          <Button type="submit" loading={busy} disabled={confirm !== newPassword}>
            Set new password
          </Button>
        </div>
        <Text size="sm" c="dimmed">
          This code works once.{' '}
          <Anchor href="/login" size="sm">
            Back to sign in
          </Anchor>
        </Text>
      </Stack>
    </form>
  )
}

// The server sends both 503 codes before it saves anything. A 500 can also follow a saved change.
function isResetRefusal(error: unknown): error is AuthApiError {
  if (!(error instanceof AuthApiError)) return false
  if (error.status === 503) {
    return error.code === 'RESOURCE_BUSY' || error.code === 'CREDENTIAL_VERIFICATION_UNAVAILABLE'
  }
  return error.status < 500
}

/** The server's sentence, except for a wait and for a failed security check. */
function refusalMessage(error: AuthApiError): string {
  if (isCsrfRejection(error.status, error.code)) {
    return CSRF_REJECTION_MESSAGE
  }
  return (
    retryMessage(error) ??
    error.serverMessage ??
    (error.status === 400 ? UNUSABLE_PASSWORD_MESSAGE : FALLBACK_MESSAGE)
  )
}
