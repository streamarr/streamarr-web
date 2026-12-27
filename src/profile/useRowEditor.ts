import { useLayoutEffect, useRef, useState } from 'react'

/**
 * The editor that is open in a setting's row, of those that the row's actions open. Its action takes
 * focus back once the editor closes, unless the person has put focus elsewhere on the page.
 */
export function useRowEditor<Editor extends string>() {
  const [open, setOpen] = useState<Editor | null>(null)
  const row = useRef<HTMLElement>(null)
  const actions = useRef(new Map<Editor, HTMLButtonElement | null>())
  const returnTo = useRef<Editor | null>(null)

  // Before the page's notice looks for focus that fell to the body.
  useLayoutEffect(() => {
    if (open !== null || returnTo.current === null) return
    actions.current.get(returnTo.current)?.focus()
    returnTo.current = null
  }, [open])

  return {
    open,
    /** The row while its editor is open. */
    row,
    /** Takes the button that opens `editor`. */
    action: (editor: Editor) => (button: HTMLButtonElement | null) => {
      actions.current.set(editor, button)
    },
    show: (editor: Editor) => setOpen(editor),
    /** Focus returns to the action of the editor that closes, or to that of `next`. */
    close: (next: Editor | null = open) => {
      if (!isFocusElsewhere(row.current)) returnTo.current = next
      setOpen(null)
    },
  }
}

/** Moves focus back into `editor` after an answer, unless the person has put it elsewhere by then. */
export function returnFocus(
  editor: Element | null | undefined,
  target: HTMLElement | null | undefined,
) {
  if (!isFocusElsewhere(editor)) target?.focus()
}

function isFocusElsewhere(from: Element | null | undefined): boolean {
  const active = document.activeElement
  return active !== document.body && !from?.contains(active)
}
