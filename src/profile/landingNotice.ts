import { createContext, useContext, useEffect, useEffectEvent } from 'react'

/** Why the open page is another one than the person had or asked for. */
export interface LandingNotice {
  text: string
  /** Called once the page says it, so that no later page does. */
  said: () => void
}

export const LandingNoticeContext = createContext<LandingNotice | null>(null)

/** Has the calling page say why it opened, in its own notice. */
export function useLandingNotice(announce: (notice: string) => void) {
  const landing = useContext(LandingNoticeContext)
  const text = landing?.text
  const say = useEffectEvent((why: string) => {
    announce(why)
    landing?.said()
  })
  // After the page is there, because a screen reader hears only a change of a status it knows.
  useEffect(() => {
    if (text) say(text)
  }, [text])
}
