import { useBlocker } from '@tanstack/react-router'
import { useEffect, useEffectEvent, useRef } from 'react'
import { ConfirmDialog } from './ConfirmDialog'

/**
 * Asks before the person leaves for another page, or for another Profile's settings, while the page
 * holds text that would be lost: it can't be brought back (principle 11.1).
 */
export function DiscardQuestion({
  unsent,
  title,
  body,
  onKeepEditing,
}: Readonly<{
  /** Whether there is text to lose. */
  unsent: boolean
  title: string
  body: string
  /** Called when the person stays, to put focus back on what they were editing. */
  onKeepEditing: () => void
}>) {
  const departure = useBlocker({
    shouldBlockFn: ({ current, next }) =>
      current.pathname !== next.pathname || profileIn(current.search) !== profileIn(next.search),
    // Closing or reloading the tab asks nothing: the browser's own question is about the whole site.
    enableBeforeUnload: false,
    disabled: !unsent,
    withResolver: true,
  })
  const asking = departure.status === 'blocked'
  const stayed = useRef(false)
  const keepEditing = useEffectEvent(onKeepEditing)
  // The dialog gives focus back to what opened it, unless focus has moved on by then.
  useEffect(() => {
    if (asking || !stayed.current) return
    stayed.current = false
    keepEditing()
  }, [asking])

  return (
    <ConfirmDialog
      opened={asking}
      title={title}
      body={body}
      confirmLabel="Discard"
      dismissLabel="Keep editing"
      destructive
      icon={null}
      onClose={() => {
        stayed.current = true
        departure.reset?.()
      }}
      onConfirm={() => departure.proceed?.()}
    />
  )
}

function profileIn(search: object): unknown {
  return 'profile' in search ? search.profile : undefined
}
