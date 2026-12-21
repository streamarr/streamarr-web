import { Alert, Anchor, Button, PasswordInput, Stack, Text, TextInput } from '@mantine/core'
import { useState } from 'react'
import { AuthTitle } from '../ui/AuthShell'
import { AuthApiError, redeemPasswordReset, redeemRecoveryCode } from './api'
import { retryMessage } from './retryMessage'
import { SaveRecoveryCode } from './SaveRecoveryCode'
import { useDiscardOnPageHide } from './useDiscardOnPageHide'

type Method = 'admin' | 'offline'
type Step = { at: 'reset' } | { at: 'save'; code: string } | { at: 'done' }

// The server's validation 400 carries no sentence of its own.
const UNUSABLE_PASSWORD_MESSAGE = 'That password cannot be used. Choose a different one.'
const FALLBACK_MESSAGE = 'Something went wrong. Please try again.'

export function ResetPasswordScreen({ method = 'admin' }: Readonly<{ method?: Method }>) {
  const [step, setStep] = useState<Step>({ at: 'reset' })

  if (step.at === 'reset') return <ResetForm method={method} onChanged={setStep} />

  return (
    <Stack>
      <AuthTitle>Password changed</AuthTitle>
      {step.at === 'save' ? (
        <>
          <Text>Save your new recovery code. The old one no longer works.</Text>
          <SaveRecoveryCode code={step.code} onSaved={() => setStep({ at: 'done' })} />
        </>
      ) : (
        <>
          <Text id="sign-in-after-reset">
            Sign in now in this browser with your email and new password. You can skip the sign-in
            wait for one attempt during the first five minutes after the reset.
          </Text>
          <Anchor
            href="/login"
            aria-describedby="sign-in-after-reset"
            ref={(link) => link?.focus()}
          >
            Sign in
          </Anchor>
        </>
      )}
    </Stack>
  )
}

function ResetForm({
  method,
  onChanged,
}: Readonly<{ method: Method; onChanged: (step: Step) => void }>) {
  const [code, setCode] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [failure, setFailure] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useDiscardOnPageHide(() => {
    setCode('')
    setNewPassword('')
    setConfirm('')
  })

  async function redeem(event: React.SubmitEvent) {
    event.preventDefault()
    setFailure(null)
    setBusy(true)
    try {
      if (method === 'offline') {
        onChanged({ at: 'save', code: await redeemRecoveryCode(code, newPassword) })
        return
      }
      await redeemPasswordReset(code, newPassword)
      onChanged({ at: 'done' })
    } catch (error) {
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
        <TextInput
          label={method === 'offline' ? 'Offline recovery code' : 'Reset code'}
          value={code}
          onChange={(event) => setCode(event.currentTarget.value.trim())}
          type="password"
          autoComplete="off"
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

/** The server's sentence, except that only Retry-After can say how long a throttle lasts. */
function refusalMessage(error: unknown): string {
  if (!(error instanceof AuthApiError)) {
    return FALLBACK_MESSAGE
  }
  return (
    retryMessage(error) ??
    error.serverMessage ??
    (error.status === 400 ? UNUSABLE_PASSWORD_MESSAGE : FALLBACK_MESSAGE)
  )
}
