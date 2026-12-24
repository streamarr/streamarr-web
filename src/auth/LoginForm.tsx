import { Alert, Button, PasswordInput, Stack, TextInput } from '@mantine/core'
import { Link } from '@tanstack/react-router'
import { useState } from 'react'
import { retryMessage } from '../api/retryMessage'
import { AuthTitle } from '../ui/AuthShell'
import { AuthApiError, type AuthTokens } from './api'
import { useAuth } from './AuthProvider'
import { CSRF_REJECTION_MESSAGE, isCsrfRejection } from './csrf'
import { useDiscardOnPageHide } from './useDiscardOnPageHide'

const FALLBACK_MESSAGE = 'Sign in failed. Please try again.'

export function LoginForm({
  onAuthenticated,
}: Readonly<{ onAuthenticated: (tokens: AuthTokens) => void }>) {
  const { login } = useAuth()
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  useDiscardOnPageHide(() => setPassword(''))

  async function onSubmit(event: React.SubmitEvent) {
    event.preventDefault()
    setError(null)
    setSubmitting(true)
    try {
      const tokens = await login({ email, password, deviceName: navigator.userAgent })
      setPassword('')
      onAuthenticated(tokens)
    } catch (loginError) {
      if (isSignInRefused(loginError)) setPassword('')
      setError(refusalMessage(loginError))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <form onSubmit={onSubmit}>
      <Stack maw={360}>
        <AuthTitle>Sign in</AuthTitle>
        {error && (
          <Alert color="red" role="alert">
            {error}
          </Alert>
        )}
        <TextInput
          label="Email"
          type="email"
          autoComplete="username"
          value={email}
          onChange={(event) => setEmail(event.currentTarget.value)}
          required
        />
        <PasswordInput
          label="Password"
          autoComplete="current-password"
          value={password}
          onChange={(event) => setPassword(event.currentTarget.value)}
          required
        />
        <div>
          <Button type="submit" loading={submitting}>
            Sign in
          </Button>
        </div>
        <Link to="/reset">Use a password reset code from a server admin</Link>
      </Stack>
    </form>
  )
}

/** A wait, a server fault or a lost answer says nothing about the password, so it can be sent again. */
function isSignInRefused(error: unknown): boolean {
  return error instanceof AuthApiError && error.status < 500 && error.status !== 429
}

/** The server's sentence, except that only the client knows a CSRF miss is cured by reloading. */
function refusalMessage(error: unknown): string {
  if (!(error instanceof AuthApiError)) {
    return FALLBACK_MESSAGE
  }
  if (isCsrfRejection(error.status, error.code)) {
    return CSRF_REJECTION_MESSAGE
  }
  return retryMessage(error) ?? error.serverMessage ?? FALLBACK_MESSAGE
}
