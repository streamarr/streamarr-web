import { useLayoutEffect, useRef, useState } from 'react'

interface Notice {
  text: string
  count: number
  inPlace: boolean
  /** The id of what the notice is about, when the notice can change with it. */
  about?: string
}

/**
 * A page's notice and the heading it returns focus to, only when focus fell to the page's body, as
 * when a change or a dismissal removed the focused element. Focus still on the page stays, and so
 * does all focus after an announcement `inPlace`, for a result such as a copy.
 */
export function usePageNotice() {
  // Each announcement counts, so that the same words a second time are a new notice.
  const [notice, setNotice] = useState<Notice>({ text: '', count: 0, inPlace: false })
  const heading = useRef<HTMLHeadingElement>(null)

  // After the render of an announcement or a dismissal, the elements that it removed are gone from
  // the page.
  useLayoutEffect(() => {
    if (notice.count === 0 || notice.inPlace || document.activeElement !== document.body) return
    heading.current?.focus({ preventScroll: true })
  }, [notice])

  function announce(
    text: string,
    { inPlace = false, about }: { inPlace?: boolean; about?: string } = {},
  ) {
    setNotice((last) => ({ text, count: last.count + 1, inPlace, about }))
  }

  /**
   * Gives the notice about `about` its last words, or takes it away when they are empty. A notice that
   * came later stays. Focus moves only when it was on the button that goes with the notice.
   */
  function settle(about: string, text: string) {
    const inPlace = document.activeElement === document.body
    setNotice((last) => (last.about === about ? { text, count: last.count + 1, inPlace } : last))
  }

  return {
    notice: notice.text,
    count: notice.count,
    about: notice.about,
    heading,
    announce,
    settle,
    dismiss: () => setNotice(({ count }) => ({ text: '', count, inPlace: false })),
  }
}
