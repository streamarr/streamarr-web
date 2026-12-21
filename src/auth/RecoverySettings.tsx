import { Alert, Button, PasswordInput, Stack, Text } from '@mantine/core'
import { useState } from 'react'
import { AuthApiError, issueRecoveryCode } from './api'
import { retryMessage } from './retryMessage'
import { SaveRecoveryCode } from './SaveRecoveryCode'
import { useDiscardOnPageHide } from './useDiscardOnPageHide'

export function RecoverySettings() {
  const [code, setCode] = useState<string | null>(null)

  return (
    <Stack maw={480}>
      <h1>Offline recovery code</h1>
      {code === null ? (
        <GenerateCode onIssued={setCode} />
      ) : (
        <SaveRecoveryCode code={code} onSaved={() => setCode(null)} />
      )}
    </Stack>
  )
}

function GenerateCode({ onIssued }: Readonly<{ onIssued: (code: string) => void }>) {
  const [password, setPassword] = useState('')
  const [failure, setFailure] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useDiscardOnPageHide(() => setPassword(''))

  async function generate(event: React.SubmitEvent) {
    event.preventDefault()
    setFailure(null)
    setBusy(true)
    try {
      onIssued(await issueRecoveryCode(password))
    } catch (error) {
      setPassword('')
      const reason =
        error instanceof AuthApiError ? (retryMessage(error) ?? error.serverMessage) : null
      setFailure(
        reason ??
          'Couldn’t confirm whether the code changed. Generate a new one before relying on it.',
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <form onSubmit={generate}>
      <Stack>
        <Text>
          Use a saved code to reset your password if you can’t sign in. Generating a new code
          replaces any previous code immediately.
        </Text>
        {failure && (
          <Alert color="red" role="alert">
            {failure}
          </Alert>
        )}
        <PasswordInput
          label="Current password"
          autoComplete="current-password"
          value={password}
          onChange={(event) => setPassword(event.currentTarget.value)}
          required
        />
        <div>
          <Button type="submit" loading={busy}>
            Generate new code
          </Button>
        </div>
      </Stack>
    </form>
  )
}
