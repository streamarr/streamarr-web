import { Alert, Anchor, Button, PasswordInput, Stack, Text } from '@mantine/core'
import { useState } from 'react'
import { AuthTitle } from '../ui/AuthShell'
import { AuthApiError, redeemPasswordReset } from './api'
import { retryMessage } from './retryMessage'
import { useDiscardOnPageHide } from './useDiscardOnPageHide'

type Step = 'reset' | 'done' | 'unconfirmed'

// The server's validation 400 carries no sentence of its own.
const UNUSABLE_PASSWORD_MESSAGE = 'That password cannot be used. Choose a different one.'
const FALLBACK_MESSAGE = 'Something went wrong. Please try again.'

export function ResetPasswordScreen() {
  const [step, setStep] = useState<Step>('reset')

  if (step === 'reset') return <ResetForm onOutcome={setStep} />

  return (
    <Stack>
      <AuthTitle>
        {step === 'done' ? 'Password changed' : 'Couldn’t confirm the password change'}
      </AuthTitle>
      {step === 'unconfirmed' ? (
        <Alert id="sign-in-after-reset" color="yellow" role="alert">
          Your password may already have changed. Try to sign in with your new password.
        </Alert>
      ) : (
        <Text id="sign-in-after-reset">
          Sign in now in this browser with your email and new password. You can skip the sign-in
          wait for one attempt during the first five minutes after the reset.
        </Text>
      )}
      <Anchor href="/login" aria-describedby="sign-in-after-reset" ref={(link) => link?.focus()}>
        Sign in
      </Anchor>
    </Stack>
  )
}

function ResetForm({ onOutcome }: Readonly<{ onOutcome: (step: Step) => void }>) {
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
          label="Reset code"
          value={code}
          onChange={(event) => setCode(event.currentTarget.value.trim())}
          visible={codeVisible}
          onVisibilityChange={setCodeVisible}
          visibilityToggleFocusable
          visibilityToggleButtonProps={{
            'aria-label': `${codeVisible ? 'Hide' : 'Show'} reset code`,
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

function isResetRefusal(error: unknown): error is AuthApiError {
  if (!(error instanceof AuthApiError)) return false
  if (error.status === 500) return error.code === 'INTERNAL_ERROR'
  if (error.status === 503) {
    return error.code === 'RESOURCE_BUSY' || error.code === 'CREDENTIAL_VERIFICATION_UNAVAILABLE'
  }
  return error.status < 500
}

/** The server's sentence, except that only Retry-After can say how long a throttle lasts. */
function refusalMessage(error: AuthApiError): string {
  return (
    retryMessage(error) ??
    error.serverMessage ??
    (error.status === 400 ? UNUSABLE_PASSWORD_MESSAGE : FALLBACK_MESSAGE)
  )
}
