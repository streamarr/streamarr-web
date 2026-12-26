import { Modal } from '@mantine/core'
import { useEffect, useRef, type ReactNode } from 'react'
import { Icon } from './Icon'
import type { IconName } from './Icon'
import { DestructiveButton } from './DestructiveButton'
import styles from './ConfirmDialog.module.css'

/**
 * The one sanctioned modal: a bulk or destructive action confirms before it runs (principle 11.1).
 * The caller runs the request and closes on success; a pending request cannot be dismissed.
 */
export function ConfirmDialog({
  opened,
  title,
  body,
  confirmLabel,
  dismissLabel = 'Cancel',
  onConfirm,
  onClose,
  destructive = false,
  pending = false,
  disabled = false,
  error,
  icon,
  children,
}: Readonly<{
  opened: boolean
  title: string
  /** What follows from the action, in one paragraph or several. */
  body: string | readonly string[]
  confirmLabel: string
  /** Names the button that leaves without confirming: "Cancel", unless the action itself cancels. */
  dismissLabel?: string
  onConfirm: () => void
  onClose: () => void
  /** Use the shared contained red action treatment. */
  destructive?: boolean
  /** A submitted request is in flight; the dialog cannot be dismissed yet. */
  pending?: boolean
  /** Prevent confirmation when the underlying resource can no longer be changed. */
  disabled?: boolean
  /** Recoverable operation error, announced without closing the dialog. */
  error?: string | null
  /** The glyph beside the confirm label, or null for none. */
  icon: IconName | null
  /** What the person must fill in before they confirm. Its `data-autofocus` takes focus first. */
  children?: ReactNode
}>) {
  const dismiss = useRef<HTMLButtonElement>(null)
  // The pressed button is disabled while the request is on its way and gives up its focus. The dialog
  // itself takes it, or the keyboard would reach the page behind, and hands it on after a refusal. A
  // question that succeeded only closes a moment later, and the page has already placed the focus.
  useEffect(() => {
    const dialog = dismiss.current?.closest<HTMLElement>('[role="dialog"]')
    if (!dialog || hasFocusedControl(dialog)) return
    if (pending) dialog.focus()
    else if (error) dismiss.current?.focus()
  }, [pending, error])

  const content = (
    <>
      {icon && <Icon name={icon} size={16} />}
      {confirmLabel}
    </>
  )
  // In place rather than in a portal, so a page's ambient theme still reaches it.
  return (
    <Modal
      opened={opened}
      onClose={() => {
        if (!pending) onClose()
      }}
      closeOnEscape={!pending}
      closeOnClickOutside={!pending}
      title={title}
      centered
      withCloseButton={false}
      withinPortal={false}
      removeScrollProps={{ className: styles.place }}
      size={440}
      transitionProps={{ duration: 0 }}
      classNames={{
        inner: styles.inner,
        content: styles.content,
        header: styles.header,
        title: styles.title,
        body: styles.body,
      }}
    >
      {[body].flat().map((consequence) => (
        <p key={consequence} className={styles.consequence}>
          {consequence}
        </p>
      ))}
      {children}
      {/* Mounted before the request starts, so the change of text is what gets announced. */}
      <output className={styles.status}>{pending ? 'Working…' : ''}</output>
      {error && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}
      <div className={styles.actions}>
        <button
          ref={dismiss}
          type="button"
          className={styles.cancel}
          onClick={onClose}
          disabled={pending}
          data-autofocus
        >
          {dismissLabel}
        </button>
        {destructive ? (
          <DestructiveButton onClick={onConfirm} disabled={pending || disabled} aria-busy={pending}>
            {content}
          </DestructiveButton>
        ) : (
          <button
            type="button"
            className={styles.confirm}
            onClick={onConfirm}
            disabled={pending || disabled}
            aria-busy={pending}
          >
            {content}
          </button>
        )}
      </div>
    </Modal>
  )
}

function hasFocusedControl(dialog: HTMLElement): boolean {
  const focused = document.activeElement
  return focused !== dialog && dialog.contains(focused) && !focused?.matches(':disabled')
}
