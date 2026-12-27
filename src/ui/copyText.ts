/** The browser's clipboard, or null where it gives none, as on a page served over plain http. */
export type TextClipboard = Pick<Clipboard, 'writeText'> | null

/**
 * Copies `text`, and answers null, or why the browser did not. After a failure `shown` stays
 * selected, so that the person can copy that themselves.
 */
export async function copyText(
  clipboard: TextClipboard,
  text: string,
  shown: Element | null,
): Promise<string | null> {
  const refusal = await copyRefusal(clipboard, text)
  if (refusal === null) return null
  // The older way to copy needs a selection.
  const selection = document.getSelection()
  if (shown) selection?.selectAllChildren(shown)
  if (!copyInPlaceOfSelection(text)) return refusal
  selection?.removeAllRanges()
  return null
}

/** Copies the text to the clipboard, and answers null, or why the browser did not copy it. */
async function copyRefusal(clipboard: TextClipboard, text: string): Promise<string | null> {
  if (!clipboard) return 'This page uses HTTP, and your browser lets a page copy only over HTTPS.'
  try {
    await clipboard.writeText(text)
    return null
  } catch (error) {
    return isBlocked(error)
      ? 'Your browser blocked this site from using the clipboard.'
      : 'Your browser could not reach the clipboard.'
  }
}

function isBlocked(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'NotAllowedError'
}

/**
 * Copies the text the older way, which also works on a page served over plain http: the browser
 * copies what is selected, and the page puts the text in its place. Answers whether it was copied.
 */
function copyInPlaceOfSelection(text: string): boolean {
  // The method is deprecated, so a browser may come without it.
  const page: { execCommand?: (command: 'copy') => boolean } = document
  let placed = false
  const place = (event: ClipboardEvent) => {
    if (!event.clipboardData) return
    event.clipboardData.setData('text/plain', text)
    event.preventDefault()
    placed = true
  }
  document.addEventListener('copy', place)
  const copied = page.execCommand?.('copy') ?? false
  document.removeEventListener('copy', place)
  return copied && placed
}
