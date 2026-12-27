import { Button, Text } from '@mantine/core'
import { useState } from 'react'
import { retryMessage } from '../api/retryMessage'
import { AuthApiError } from '../auth/api'
import { AuthTitle } from '../ui/AuthShell'
import { CodeInput } from '../ui/CodeInput'
import { PinGateAvatar } from '../ui/ProfileTile'
import styles from './PinGate.module.css'

const PIN_SHAPE = /^\d{4,8}$/
const FAILURE_MESSAGE = "Couldn't select that Profile."

// A PIN that selects a Profile rides the REST ceremony, where the server verifies, throttles, and
// refuses it. Only Profile settings send one through GraphQL, to set it.
export function PinGate({
  profileName,
  paletteIndex,
  onSubmit,
  onSwitchProfile,
}: Readonly<{
  profileName: string
  paletteIndex: number
  onSubmit: (pin: string) => Promise<void>
  onSwitchProfile: () => void
}>) {
  const [pin, setPin] = useState('')
  const [failure, setFailure] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  async function submit(event: React.SubmitEvent) {
    event.preventDefault()
    if (busy || !PIN_SHAPE.test(pin)) {
      return
    }
    setBusy(true)
    setFailure(null)
    try {
      await onSubmit(pin)
    } catch (error) {
      refuse(error)
    } finally {
      setBusy(false)
    }
  }

  function refuse(error: unknown) {
    setPin('')
    setFailure(refusalMessage(error))
  }

  return (
    <form className={styles.pinGate} onSubmit={submit}>
      <PinGateAvatar name={profileName} paletteIndex={paletteIndex} />
      <div className={styles.pinGateColumn}>
        <AuthTitle>Enter {profileName}&rsquo;s PIN</AuthTitle>
        {failure && (
          <Text role="alert" style={{ color: 'var(--semantic-error-text)' }}>
            {failure}
          </Text>
        )}
        <CodeInput
          label="PIN"
          value={pin}
          onChange={setPin}
          minLength={4}
          secret
          error={failure != null}
          autoFocus
          testId="pin-input"
        />
        <div className={styles.pinGateActions}>
          <Button type="submit" loading={busy} disabled={!PIN_SHAPE.test(pin)}>
            Unlock
          </Button>
          <Button type="button" variant="subtle" onClick={onSwitchProfile} disabled={busy}>
            Switch Profile
          </Button>
        </div>
      </div>
    </form>
  )
}

function refusalMessage(error: unknown): string {
  if (!(error instanceof AuthApiError)) {
    return FAILURE_MESSAGE
  }
  return retryMessage(error) ?? error.serverMessage ?? FAILURE_MESSAGE
}
