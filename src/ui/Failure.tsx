import { Button, Loader } from '@mantine/core'
import { Link, useNavigate } from '@tanstack/react-router'
import { useState, type ReactNode } from 'react'
import { AFTER_SESSION_CHANGE } from '../auth/sessionChange'
import { useSignOut } from '../auth/useSignOut'
import { DetailBackButton } from '../media/DetailBack'
import styles from './Failure.module.css'

type WayOut = 'sign-out' | 'sign-in' | 'back'

/**
 * A page that could not load: the cause in plain words, Retry, and a way out. A `ceremony` panel
 * sits in the left-aligned column of an auth or pairing screen.
 */
export function FailurePanel({
  children,
  onRetry,
  retryPending,
  wayOut = 'sign-out',
  layout = 'page',
}: Readonly<{
  children: ReactNode
  onRetry?: () => unknown
  retryPending?: boolean
  wayOut?: WayOut
  layout?: 'page' | 'ceremony'
}>) {
  return (
    <div className={layout === 'ceremony' ? `${styles.panel} ${styles.ceremony}` : styles.panel}>
      <p role="alert" className={styles.panelCause}>
        {children}
      </p>
      <div className={styles.actions}>
        {onRetry && <RetryButton retryPending={retryPending} onRetry={onRetry} />}
        <WayOutControl wayOut={wayOut} />
      </div>
    </div>
  )
}

/** A section that could not load, inside a page that did: the cause and Retry. */
export function FailureRow({
  children,
  onRetry,
  retryPending,
  className,
}: Readonly<{
  children: ReactNode
  onRetry: () => unknown
  retryPending?: boolean
  className?: string
}>) {
  return (
    <div className={className ? `${styles.row} ${className}` : styles.row}>
      <p role="alert" className={styles.rowCause}>
        {children}
      </p>
      <RetryButton retryPending={retryPending} onRetry={onRetry} variant="default" />
    </div>
  )
}

function WayOutControl({ wayOut }: Readonly<{ wayOut: WayOut }>) {
  if (wayOut === 'back') {
    return <DetailBackButton />
  }

  if (wayOut === 'sign-in') {
    return (
      <Button component={Link} to="/login" variant="default">
        Sign in
      </Button>
    )
  }

  return <SignOutButton />
}

function RetryButton({
  onRetry,
  retryPending,
  variant = 'filled',
}: Readonly<{
  onRetry: () => unknown
  retryPending?: boolean
  variant?: 'filled' | 'default'
}>) {
  const [pending, setPending] = useState(false)
  // A caller that owns progress can move Retry from a panel to a row. Keep it focusable.
  const keepRetryFocus = retryPending !== undefined
  const busy = retryPending ?? pending
  // A retry that fails again reports through the request's own error state.
  function retry() {
    if (busy) return
    setPending(true)
    void Promise.resolve()
      .then(onRetry)
      .catch(() => undefined)
      .finally(() => setPending(false))
  }

  return (
    <Button
      variant={variant}
      onClick={retry}
      loading={busy && !keepRetryFocus}
      aria-busy={busy}
      aria-disabled={keepRetryFocus && busy}
      leftSection={keepRetryFocus && busy ? <Loader size="xs" color="currentColor" /> : undefined}
    >
      Retry
    </Button>
  )
}

function SignOutButton() {
  const navigate = useNavigate()
  const signOut = useSignOut(() => void navigate({ to: '/login', ...AFTER_SESSION_CHANGE }))
  return (
    <Button variant="default" onClick={signOut}>
      Sign out
    </Button>
  )
}
