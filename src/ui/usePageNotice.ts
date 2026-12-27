import { useLayoutEffect, useRef, useState } from 'react'

/**
 * A page's notice and the heading it returns focus to, only when focus fell to the page's body, as
 * when a change or a dismissal removed the focused element. Focus still on the page stays, and so
 * does all focus after an announcement `inPlace`, for a result such as a copy.
 */
export function usePageNotice() {
  // Each announcement counts, so that the same words a second time are a new notice.
  const [notice, setNotice] = useState({ text: '', count: 0, inPlace: false })
  const heading = useRef<HTMLHeadingElement>(null)

  // After the render of an announcement or a dismissal, the elements that it removed are gone from
  // the page.
  useLayoutEffect(() => {
    if (notice.count === 0 || notice.inPlace || document.activeElement !== document.body) return
    heading.current?.focus({ preventScroll: true })
  }, [notice])

  function announce(text: string, { inPlace = false }: { inPlace?: boolean } = {}) {
    setNotice((last) => ({ text, count: last.count + 1, inPlace }))
  }

  return {
    notice: notice.text,
    count: notice.count,
    heading,
    announce,
    dismiss: () => setNotice((last) => ({ ...last, text: '', inPlace: false })),
  }
}
