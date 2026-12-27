import { Button } from '@mantine/core'
import { useEffect, useRef, useState } from 'react'
import type { SettingsProfile } from '../profile/settingsProfile'
import { Icon } from '../ui/Icon'
import { useArrivingShareCode } from './arrivingShareCode'
import { ShareForm } from './ShareForm'
import styles from './Sharing.module.css'

// The page's notice sits above the list it points at, and stays if reading the list fails.
const ANSWER_LOST =
  "We couldn't tell whether your request was sent. If it was, it is in the list below."

/**
 * The action that shares a Profile with another Household. Its form opens in its place, so the
 * Households that the Profile is already shared with stay in view.
 */
export function ShareWithAnotherHousehold({
  profile,
  readAgain,
  onSend,
  onChanged,
  onRefused,
  onForbidden,
}: Readonly<{
  profile: SettingsProfile
  readAgain: () => Promise<unknown>
  /** Called when the person sends the share, before the server answers. */
  onSend: () => void
  /** Called with a notice, and with the share request that it is about when it says one was sent. */
  onChanged: (notice: string, sentRequest?: string) => void
  /** Called when the server won't have the Account share the Profile. */
  onRefused: () => unknown
  /** Called with the server's words when the Account may not share it, which can take this away. */
  onForbidden: (words: string) => void
}>) {
  const arriving = useArrivingShareCode()
  const [open, setOpen] = useState(arriving.code !== null)
  const action = useRef<HTMLButtonElement>(null)
  /** Set when the person leaves the form, so that focus returns to the action they left. */
  const returnFocus = useRef(false)

  useEffect(() => {
    if (open || !returnFocus.current) return
    returnFocus.current = false
    action.current?.focus()
  }, [open])

  if (!open) {
    return (
      <Button
        ref={action}
        className={styles.share}
        variant="default"
        leftSection={<Icon name="plus" />}
        onClick={() => setOpen(true)}
      >
        Share with another Household
      </Button>
    )
  }

  return (
    <ShareForm
      profile={profile}
      onSend={() => {
        // The request can spend the code, so from now on it is for no other Profile.
        arriving.take()
        onSend()
      }}
      codeFromLink={arriving.code}
      onCodeFromLinkLeft={arriving.take}
      onRefused={onRefused}
      onForbidden={onForbidden}
      onRequested={async (householdName, shareId) => {
        await readAgain()
        setOpen(false)
        onChanged(`Request sent to ${householdName} for an admin to review.`, shareId)
      }}
      onAnswerLost={async () => {
        await readAgain()
        onChanged(ANSWER_LOST)
      }}
      onCancel={() => {
        arriving.take()
        returnFocus.current = true
        setOpen(false)
      }}
    />
  )
}
