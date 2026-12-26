import { Alert, Button, PasswordInput, Stack, Text, TextInput } from '@mantine/core'
import { useState } from 'react'
import { AuthTitle } from '../ui/AuthShell'
import { nameLengthError } from '../ui/nameLength'
import { AuthApiError, type AuthTokens } from './api'
import { useAuth } from './AuthProvider'
import { CSRF_REJECTION_MESSAGE, isCsrfRejection } from './csrf'
import { useDiscardOnPageHide } from './useDiscardOnPageHide'

const ALREADY_SET_UP_MESSAGE = 'This server has already been set up.'
const SIGN_IN_INSTEAD = 'Sign in instead.'
const FALLBACK_MESSAGE = 'Setup failed. Please try again.'

export function SetupForm({
  onAuthenticated,
}: Readonly<{ onAuthenticated: (tokens: AuthTokens) => void }>) {
  const { setup } = useAuth()
  const [fields, setFields] = useState({
    email: '',
    displayName: '',
    password: '',
    householdName: '',
    profileName: '',
  })
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  useDiscardOnPageHide(() => setFields((current) => ({ ...current, password: '' })))

  const bind = (key: keyof typeof fields) => ({
    value: fields[key],
    onChange: (event: React.ChangeEvent<HTMLInputElement>) => {
      const value = event.currentTarget.value
      setFields((current) => ({ ...current, [key]: value }))
    },
    required: true,
  })

  const bindName = (key: 'displayName' | 'householdName' | 'profileName') => ({
    ...bind(key),
    error: nameLengthError(fields[key]),
    // Focus stays in the field, so nothing would read the error out.
    errorProps: { role: 'alert' },
  })
  const nameTooLong = [fields.displayName, fields.householdName, fields.profileName].some(
    (name) => nameLengthError(name) !== null,
  )

  async function onSubmit(event: React.SubmitEvent) {
    event.preventDefault()
    setError(null)
    setSubmitting(true)
    try {
      onAuthenticated(
        await setup({
          ...fields,
          displayName: fields.displayName.trim(),
          householdName: fields.householdName.trim(),
          profileName: fields.profileName.trim(),
        }),
      )
    } catch (setupError) {
      setError(refusalMessage(setupError))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <form onSubmit={onSubmit}>
      <Stack maw={420}>
        <AuthTitle>Set up your server</AuthTitle>
        <Text c="dimmed" size="sm">
          Create the first admin account, Household, and Profile.
        </Text>
        {error && (
          <Alert color="red" role="alert">
            {error}
          </Alert>
        )}
        <TextInput label="Email" type="email" autoComplete="username" {...bind('email')} />
        <TextInput label="Display name" {...bindName('displayName')} />
        <PasswordInput label="Password" autoComplete="new-password" {...bind('password')} />
        <TextInput label="Household name" {...bindName('householdName')} />
        <TextInput label="Profile name" {...bindName('profileName')} />
        <Button type="submit" loading={submitting} disabled={nameTooLong}>
          Create account
        </Button>
      </Stack>
    </form>
  )
}

/** The server's sentence, plus what it cannot say: when to sign in instead and when to reload. */
function refusalMessage(error: unknown): string {
  if (!(error instanceof AuthApiError)) {
    return FALLBACK_MESSAGE
  }
  if (error.code === 'SETUP_ALREADY_COMPLETED') {
    return `${error.serverMessage ?? ALREADY_SET_UP_MESSAGE} ${SIGN_IN_INSTEAD}`
  }
  if (isCsrfRejection(error.status, error.code)) {
    return CSRF_REJECTION_MESSAGE
  }
  return error.serverMessage ?? FALLBACK_MESSAGE
}
