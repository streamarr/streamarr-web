import { useFragment } from '@apollo/client/react'
import { Button } from '@mantine/core'
import { useLayoutEffect, useRef, useState } from 'react'
import { ManagerInvitationFieldsFragmentDoc } from '../graphql/generated/graphql'
import { copyText, type TextClipboard } from '../ui/copyText'
import { managerInvitationLink } from './managerInvitation'
import { theProfile, type SettingsProfile } from './settingsProfile'
import type { IssuedInvitation } from './useManagerChanges'
import styles from './ProfileDetails.module.css'

/** This page's clipboard, and the client's origin, on which the link opens. */
export interface LinkSource {
  clipboard: TextClipboard
  origin: string
}

/**
 * An invitation just sent, with its link, which shows this once and is kept only here: never in the
 * cache, the address or the browser's storage. The person copies it, or not, and closes the panel.
 */
export function IssuedManagerInvitation({
  profile,
  issued,
  listed,
  source,
  onCopied,
  onDone,
}: Readonly<{
  profile: SettingsProfile
  issued: IssuedInvitation
  /** Whether the invitation is among those that wait for an answer. */
  listed: boolean
  source: LinkSource
  onCopied: () => void
  onDone: () => void
}>) {
  const [failure, setFailure] = useState<string | null>(null)
  const said = useRef<HTMLParagraphElement>(null)
  const shown = useRef<HTMLParagraphElement>(null)
  const email = issued.invitation.recipientEmail
  const link = managerInvitationLink(issued.code, source.origin)
  // The list can come after the invitation, or not at all. Only one that leaves it waits no more.
  const [wasListed, setWasListed] = useState(listed)
  if (listed && !wasListed) setWasListed(true)
  // The person can have canceled it before this panel opened.
  const { data: held } = useFragment({
    fragment: ManagerInvitationFieldsFragmentDoc,
    fragmentName: 'ManagerInvitationFields',
    from: issued.invitation,
  })
  const ended = held.status !== undefined && held.status !== 'PENDING'
  const waits = !ended && (listed || !wasListed)

  // It takes the place of the form and of its focus, before the page's heading does, so a reader hears
  // what came of that. Later Copy link goes. A person who has gone on to a question stays there.
  useLayoutEffect(() => {
    if (document.activeElement === document.body) said.current?.focus()
  }, [waits])

  async function copy() {
    setFailure(null)
    const refusal = await copyText(source.clipboard, link, shown.current)
    if (refusal === null) onCopied()
    else
      setFailure(
        `Couldn't copy the link. ${refusal} The link is selected, so you can copy it yourself.`,
      )
  }

  return (
    <div className={styles.issued}>
      <p ref={said} tabIndex={-1} className={styles.said} aria-live="polite">
        {waits
          ? `If ${email} belongs to an Account on this server that may manage ${theProfile(profile)}, that person has your invitation in Notifications now.`
          : `This invitation to ${email} no longer waits for an answer, so its link no longer works.`}
      </p>
      {waits && (
        <>
          <p>
            You can also send that person this link. It opens the invitation for that Account only,
            and you see it only this once.
          </p>
          <p ref={shown} className={styles.link}>
            {link}
          </p>
          {failure && (
            <p className={styles.failure} role="alert">
              {failure}
            </p>
          )}
        </>
      )}
      <div className={styles.actions}>
        {waits && <Button onClick={() => void copy()}>Copy link</Button>}
        <Button variant="default" onClick={onDone}>
          Done
        </Button>
      </div>
    </div>
  )
}
