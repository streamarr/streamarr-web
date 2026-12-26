import { Button } from '@mantine/core'
import { type Ref, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { ShareCodeStatus } from '../graphql/generated/graphql'
import { requestFailureMessage } from '../graphql/requestErrors'
import { copyText, type TextClipboard } from '../ui/copyText'
import { shareCodeLink } from './shareCode'
import styles from './ShareCodes.module.css'
import sharingStyles from './Sharing.module.css'

const UNTIL = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' })

/** What the page says once a copy worked, or that it failed and what the person can do instead. */
type CopyWords = Readonly<{ notice: string; failed: string; instead: string }>

/**
 * A share code just issued, shown this once and kept only in this panel: never in the cache, the
 * address or the browser's storage. The person copies the code or its link, then closes the panel.
 * Each code mounts a panel of its own.
 */
export function IssuedShareCode({
  householdName,
  code,
  expiresAt,
  status,
  statusError,
  onStatusRetry,
  clipboard,
  origin,
  onCopied,
  onDone,
  ref,
}: Readonly<{
  /** The Household that the code shares a Profile with. */
  householdName: string
  code: string | null
  expiresAt: string
  status: ShareCodeStatus | null
  statusError: unknown
  onStatusRetry: () => Promise<unknown>
  clipboard: TextClipboard
  /** The client's origin, which the link opens the Sharing page on. */
  origin: string
  onCopied: (notice: string) => void
  onDone: () => void
  /** The panel's outer element. */
  ref?: Ref<HTMLDivElement>
}>) {
  const [failure, setFailure] = useState<string | null>(null)
  const shown = useRef<HTMLParagraphElement>(null)
  const copyActions = useRef<HTMLDivElement>(null)
  const sentence = useId()
  const live = status === 'LIVE' && code !== null

  // The code takes focus, so a reader hears it and the sentence that says it shows only now.
  useEffect(() => {
    shown.current?.focus()
  }, [])

  // The copy actions stop with the code, and the browser drops the focus of one that had it.
  useLayoutEffect(() => {
    const focused = document.activeElement
    if (live || !copyActions.current?.contains(focused)) return
    if (focused?.matches(':disabled')) shown.current?.focus()
  }, [live])

  async function copy(text: string, { notice, failed, instead }: CopyWords) {
    setFailure(null)
    const refusal = await copyText(clipboard, text, shown.current)
    if (refusal === null) {
      onCopied(notice)
      return
    }
    setFailure(`${failed} ${refusal} ${instead}`)
  }

  return (
    <div ref={ref} className={styles.issued}>
      <p
        ref={shown}
        className={live ? styles.code : styles.once}
        tabIndex={-1}
        aria-describedby={live ? sentence : undefined}
        aria-live="polite"
      >
        {live ? code : endedCodeMessage(status, householdName)}
      </p>
      {live && (
        <p id={sentence} className={styles.once}>
          {`This is the only time the code is shown. It works until ${UNTIL.format(new Date(expiresAt))}.`}
        </p>
      )}
      {live && failure && (
        <p className={styles.failure} role="alert">
          {failure}
        </p>
      )}
      {statusError !== undefined && (
        <div>
          <p className={styles.failure} role="alert">
            {requestFailureMessage(statusError, "Couldn't check the share code's status.")}
          </p>
          <Button variant="default" onClick={() => void onStatusRetry()}>
            Retry
          </Button>
        </div>
      )}
      {/* At phone width: Copy code across a line, the others under it. */}
      <div ref={copyActions} className={`${sharingStyles.actions} ${sharingStyles.leadingActions}`}>
        <Button
          disabled={!live}
          onClick={() =>
            code !== null &&
            void copy(code, {
              notice: 'Code copied.',
              failed: "Couldn't copy the code.",
              instead: 'The code is selected, so you can copy it yourself.',
            })
          }
        >
          Copy code
        </Button>
        <Button
          variant="default"
          disabled={!live}
          onClick={() =>
            code !== null &&
            void copy(shareCodeLink(code, origin), {
              notice: 'Link copied.',
              failed: "Couldn't copy the link.",
              instead: 'The code is selected, so you can copy it and give that instead.',
            })
          }
        >
          Copy link
        </Button>
        <Button variant="default" onClick={onDone}>
          Done
        </Button>
      </div>
    </div>
  )
}

function endedCodeMessage(status: ShareCodeStatus | null, household: string): string {
  switch (status) {
    case 'SPENT':
      return `Someone used this code to request sharing a Profile with ${household}. Accept or decline it in Pending share requests.`
    case 'WITHDRAWN':
      return 'This share code was withdrawn. To share again, issue a new share code.'
    case 'EXPIRED':
      return 'This share code expired. To share again, issue a new share code.'
    case 'INVALIDATED':
      return `This share code was withdrawn because its issuer can no longer issue codes for ${household}. To share again, issue a new share code.`
    default:
      return 'This share code is no longer available. To share again, issue a new share code.'
  }
}
