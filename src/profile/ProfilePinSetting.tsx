import { ActionIcon, Button } from '@mantine/core'
import { useEffect, useEffectEvent, useRef, useState, type SubmitEvent } from 'react'
import type { Refusal } from '../graphql/requestErrors'
import settingsStyles from '../styles/settings.module.css'
import { CodeInput } from '../ui/CodeInput'
import { DestructiveButton } from '../ui/DestructiveButton'
import { DiscardQuestion } from '../ui/DiscardQuestion'
import { Icon } from '../ui/Icon'
import { ProfileSetting } from './ProfileSetting'
import { theProfile, type SettingsProfile } from './settingsProfile'
import { returnFocus, useRowEditor } from './useRowEditor'
import styles from './ProfileDetails.module.css'

const PIN_SHAPE = /^\d{4,8}$/
const NEW_PIN = 'New PIN, 4 to 8 digits'

/** Whether the Profile has a PIN, and the forms in its place that set, change and remove it. */
export function ProfilePinSetting({
  profile,
  configured,
  setPin,
  removePin,
  onChanged,
}: Readonly<{
  profile: SettingsProfile
  /** Whether the Profile has a PIN. The server never says which. */
  configured: boolean
  /** Resolves to null once the Profile has the PIN, and otherwise to why it doesn't. */
  setPin: (pin: string) => Promise<Refusal | null>
  /** Resolves to null once the Profile has no PIN, and otherwise to why it still has one. */
  removePin: () => Promise<Refusal | null>
  onChanged: (notice: string) => void
}>) {
  const editor = useRowEditor<'entry' | 'removal'>()

  if (editor.open === 'entry')
    return (
      <ProfileSetting label="PIN" rowRef={editor.row}>
        <PinForm
          profile={profile}
          setPin={setPin}
          onSaved={() => {
            editor.close()
            onChanged(
              configured
                ? `You changed the PIN of ${theProfile(profile)}.`
                : `You set a PIN for ${theProfile(profile)}.`,
            )
          }}
          onCancel={() => editor.close()}
        />
      </ProfileSetting>
    )
  if (editor.open === 'removal')
    return (
      <ProfileSetting label="PIN" rowRef={editor.row}>
        <PinRemoval
          profile={profile}
          configured={configured}
          removePin={removePin}
          onRemoved={() => {
            // The action that removes a PIN leaves with the PIN.
            editor.close('entry')
            onChanged(`You removed the PIN of ${theProfile(profile)}.`)
          }}
          onRemovedElsewhere={() => editor.close('entry')}
          onCancel={() => editor.close()}
        />
      </ProfileSetting>
    )
  return (
    <ProfileSetting
      label="PIN"
      actions={
        <>
          <Button
            ref={editor.action('entry')}
            variant="default"
            aria-label={configured ? 'Change PIN' : undefined}
            onClick={() => editor.show('entry')}
          >
            {configured ? 'Change' : 'Set a PIN'}
          </Button>
          {configured && (
            <Button
              ref={editor.action('removal')}
              variant="default"
              aria-label="Remove PIN"
              onClick={() => editor.show('removal')}
            >
              Remove
            </Button>
          )}
        </>
      }
    >
      <PinState profile={profile} configured={configured} />
      <p className={styles.note}>The PIN goes with {theProfile(profile)} into every Household.</p>
    </ProfileSetting>
  )
}

/** Whether the Profile has a PIN, and what the want of one does. */
export function PinState({
  profile,
  configured,
}: Readonly<{ profile: SettingsProfile; configured: boolean }>) {
  return (
    <>
      <p>{configured ? 'Set' : 'Not set'}</p>
      {!configured && profile.lockedIn && (
        <p className={styles.locked}>
          <Icon name="lock" size={16} />
          <span>
            {profile.lockedIn} has a Kids Profile, so {theProfile(profile)} is locked there until it
            has a PIN.
          </span>
        </p>
      )}
    </>
  )
}

function PinForm({
  profile,
  setPin,
  onSaved,
  onCancel,
}: Readonly<{
  profile: SettingsProfile
  setPin: (pin: string) => Promise<Refusal | null>
  onSaved: () => void
  onCancel: () => void
}>) {
  const [typed, setTyped] = useState('')
  const [revealed, setRevealed] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  // Whether the server may have saved a PIN whose answer was lost.
  const [lost, setLost] = useState(false)
  const [saving, setSaving] = useState(false)
  const form = useRef<HTMLFormElement>(null)
  const complete = PIN_SHAPE.test(typed)
  const focusField = () => form.current?.querySelector('input')?.focus()

  async function submit(event: SubmitEvent) {
    event.preventDefault()
    if (!complete || saving) return
    setFailure(null)
    setSaving(true)
    const refusal = await setPin(typed)
    if (!form.current) return
    setSaving(false)
    if (refusal === null) {
      onSaved()
      return
    }
    setFailure(refusal.words)
    if (!refusal.byServer) setLost(true)
    returnFocus(form.current, form.current.querySelector('input'))
  }

  return (
    <form ref={form} className={styles.form} noValidate onSubmit={(event) => void submit(event)}>
      <DiscardQuestion
        unsent={typed !== '' && !saving}
        title="Discard the new PIN?"
        body={`The new PIN for ${theProfile(profile)} ${lost ? 'may not have been' : "hasn't been"} saved.`}
        onKeepEditing={focusField}
      />
      <div className={styles.fieldLabel}>
        <span aria-hidden>{NEW_PIN}</span>
        <ActionIcon
          variant="subtle"
          color="gray"
          aria-label={revealed ? 'Hide PIN' : 'Show PIN'}
          onClick={() => setRevealed(!revealed)}
        >
          <Icon name={revealed ? 'hide-password' : 'show-password'} size={16} />
        </ActionIcon>
      </div>
      <CodeInput
        label={NEW_PIN}
        value={typed}
        onChange={(next) => {
          if (saving) return
          setTyped(next)
          setFailure(null)
        }}
        minLength={4}
        secret={!revealed}
        error={failure !== null}
        autoFocus
      />
      {failure && (
        <p role="alert" className={styles.failure}>
          {failure}
        </p>
      )}
      <div className={settingsStyles.formActions}>
        <Button type="submit" loading={saving} disabled={!complete}>
          Save
        </Button>
        <Button variant="default" disabled={saving} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  )
}

/** Asks before the PIN goes, because that lets others in, and the server can refuse it. */
function PinRemoval({
  profile,
  configured,
  removePin,
  onRemoved,
  onRemovedElsewhere,
  onCancel,
}: Readonly<{
  profile: SettingsProfile
  configured: boolean
  removePin: () => Promise<Refusal | null>
  onRemoved: () => void
  /** Called when the PIN that the question is about is gone without this form. */
  onRemovedElsewhere: () => void
  onCancel: () => void
}>) {
  const [failure, setFailure] = useState<string | null>(null)
  const [removing, setRemoving] = useState(false)
  const form = useRef<HTMLDivElement>(null)
  const question = useRef<HTMLHeadingElement>(null)
  const confirm = useRef<HTMLButtonElement>(null)
  const pointless = !configured && !removing
  const close = useEffectEvent(onRemovedElsewhere)

  // The question takes focus, so that a reader hears it.
  useEffect(() => question.current?.focus(), [])
  useEffect(() => {
    if (failure !== null) returnFocus(form.current, confirm.current)
  }, [failure])
  useEffect(() => {
    if (pointless) close()
  }, [pointless])

  async function remove() {
    setFailure(null)
    setRemoving(true)
    const refusal = await removePin()
    if (!form.current) return
    setRemoving(false)
    if (refusal === null) onRemoved()
    else setFailure(refusal.words)
  }

  return (
    <div ref={form} className={styles.form}>
      <h3 ref={question} tabIndex={-1} className={styles.question}>
        Remove the PIN of {theProfile(profile)}?
      </h3>
      <p className={styles.note}>
        Anyone in a Household where {theProfile(profile)} is available can then select it without a
        PIN. The PIN stays set if a Household with a Kids Profile would lock {theProfile(profile)}{' '}
        without it.
      </p>
      {failure && (
        <p role="alert" className={styles.failure}>
          {failure}
        </p>
      )}
      <div className={settingsStyles.formActions}>
        <DestructiveButton ref={confirm} disabled={removing} onClick={() => void remove()}>
          Remove PIN
        </DestructiveButton>
        <Button variant="default" disabled={removing} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  )
}
