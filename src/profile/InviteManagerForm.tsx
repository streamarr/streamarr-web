import { Button, TextInput } from '@mantine/core'
import { useRef, useState, type SubmitEvent } from 'react'
import { useMe } from '../identity/useMe'
import settingsStyles from '../styles/settings.module.css'
import { DiscardQuestion } from '../ui/DiscardQuestion'
import { isSameEmail } from './managerInvitation'
import { theProfile, type SettingsProfile } from './settingsProfile'
import type { InviteAnswer, IssuedInvitation } from './useManagerChanges'
import { returnFocus } from './useRowEditor'
import styles from './ProfileDetails.module.css'

/** Asks for the email of the person to invite as a manager of the Profile. */
export function InviteManagerForm({
  profile,
  invite,
  onInvited,
  onCancel,
}: Readonly<{
  profile: SettingsProfile
  invite: (email: string) => Promise<InviteAnswer>
  onInvited: (issued: IssuedInvitation) => void
  onCancel: () => void
}>) {
  const [typed, setTyped] = useState('')
  // Each failure counts, so that the same words a second time are written, and read out, anew.
  const [failure, setFailure] = useState<{ words: string; count: number } | null>(null)
  // Whether the server may have made an invitation whose answer was lost.
  const [lost, setLost] = useState(false)
  const [sending, setSending] = useState(false)
  const field = useRef<HTMLInputElement>(null)
  const ownEmail = useMe().data?.me.email
  const email = typed.trim()

  function fail(words: string) {
    setFailure((last) => ({ words, count: (last?.count ?? 0) + 1 }))
  }

  async function submit(event: SubmitEvent) {
    event.preventDefault()
    if (email === '' || sending) return
    // The server would let the invitation wait, as it may not say that nobody can accept it.
    if (ownEmail !== undefined && isSameEmail(email, ownEmail)) {
      fail('This is your own email.')
      field.current?.focus()
      return
    }
    setFailure(null)
    setSending(true)
    const answer = await invite(email)
    // The form is gone once the right to manage the Profile ends, and the page has said so.
    if (!field.current) return
    setSending(false)
    if (answer.kind === 'issued') {
      onInvited(answer.issued)
      return
    }
    fail(answer.words)
    if (answer.lost) setLost(true)
    returnFocus(field.current.form, field.current)
  }

  return (
    <form className={styles.form} noValidate onSubmit={(event) => void submit(event)}>
      <DiscardQuestion
        unsent={email !== '' && !sending}
        title="Discard the invitation?"
        body={`The invitation to manage ${theProfile(profile)} ${lost ? 'may not have been' : "hasn't been"} sent.`}
        onKeepEditing={() => field.current?.focus()}
      />
      <TextInput
        ref={field}
        type="email"
        label="Email of the person to invite"
        value={typed}
        readOnly={sending}
        autoFocus
        autoComplete="off"
        spellCheck={false}
        error={failure && <span key={failure.count}>{failure.words}</span>}
        // A refusal after Enter leaves focus in the field, so nothing would read it out.
        errorProps={{ role: 'alert' }}
        onChange={(event) => {
          setTyped(event.currentTarget.value)
          setFailure(null)
        }}
      />
      <div className={settingsStyles.formActions}>
        <Button type="submit" loading={sending} disabled={email === ''}>
          Send invitation
        </Button>
        <Button variant="default" disabled={sending} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  )
}
