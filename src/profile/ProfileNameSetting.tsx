import { Button, TextInput } from '@mantine/core'
import { useEffect, useEffectEvent, useRef, useState, type SubmitEvent } from 'react'
import type { Refusal } from '../graphql/requestErrors'
import settingsStyles from '../styles/settings.module.css'
import { DiscardQuestion } from '../ui/DiscardQuestion'
import { nameLengthError } from '../ui/nameLength'
import { ProfileSetting } from './ProfileSetting'
import { theProfile, TheProfile, type SettingsProfile } from './settingsProfile'
import { returnFocus, useRowEditor } from './useRowEditor'
import styles from './ProfileDetails.module.css'

/** The Profile's name, which a form in its place changes. */
export function ProfileNameSetting({
  profile,
  rename,
  onChanged,
}: Readonly<{
  profile: SettingsProfile
  /** Resolves to null once the Profile has the name, and otherwise to why it doesn't. */
  rename: (name: string) => Promise<Refusal | null>
  onChanged: (notice: string) => void
}>) {
  const editor = useRowEditor<'name'>()

  if (editor.open === null)
    return (
      <ProfileSetting
        label="Name"
        actions={
          <Button
            ref={editor.action('name')}
            variant="default"
            aria-label="Change name"
            onClick={() => editor.show('name')}
          >
            Change
          </Button>
        }
      >
        <p>{profile.name}</p>
      </ProfileSetting>
    )
  return (
    <ProfileSetting label="Name" rowRef={editor.row}>
      <NameForm
        profile={profile}
        rename={rename}
        onRenamed={(renamed) => {
          editor.close()
          onChanged(`You renamed ${theProfile(profile)} to ${renamed}.`)
        }}
        onFoundRenamed={(renamed, before) => {
          editor.close()
          onChanged(`${TheProfile(before)} is called ${renamed} now.`)
        }}
        onCancel={() => editor.close()}
      />
    </ProfileSetting>
  )
}

function NameForm({
  profile,
  rename,
  onRenamed,
  onFoundRenamed,
  onCancel,
}: Readonly<{
  profile: SettingsProfile
  rename: (name: string) => Promise<Refusal | null>
  onRenamed: (name: string) => void
  /** Called when a later answer has the name whose change failed, with the Profile from before. */
  onFoundRenamed: (name: string, before: SettingsProfile) => void
  onCancel: () => void
}>) {
  // Null until the person types, so that an untouched field follows a rename made elsewhere.
  const [draft, setDraft] = useState<string | null>(null)
  const typed = draft ?? profile.name
  const [failure, setFailure] = useState<string | null>(null)
  // Whether the server may have saved a name whose answer was lost.
  const [lost, setLost] = useState(false)
  const [saving, setSaving] = useState(false)
  // A name that wasn't saved as far as the page knows. A later answer can show that the Profile has it.
  const [unconfirmed, setUnconfirmed] = useState<{ name: string; before: SettingsProfile } | null>(
    null,
  )
  const field = useRef<HTMLInputElement>(null)
  // The server takes the spaces around a name off, so the name is compared and sent without them.
  const next = typed.trim()
  // A stored name can have spaces around it, so an untouched field may differ from it without them.
  const changed = typed !== profile.name && next !== '' && next !== profile.name
  // A Profile keeps a longer name that it already has.
  const nameError = changed ? nameLengthError(next) : null
  const canSave = changed && nameError === null
  const made = unconfirmed !== null && unconfirmed.name === profile.name
  const finish = useEffectEvent(() => {
    if (unconfirmed) onFoundRenamed(unconfirmed.name, unconfirmed.before)
  })
  useEffect(() => {
    if (made) finish()
  }, [made])

  async function submit(event: SubmitEvent) {
    event.preventDefault()
    if (!canSave || saving) return
    setFailure(null)
    setUnconfirmed(null)
    setSaving(true)
    const refusal = await rename(next)
    // The form is gone once the right to change the Profile ends, and the page has said so.
    if (!field.current) return
    setSaving(false)
    if (refusal === null) {
      onRenamed(next)
      return
    }
    setFailure(refusal.words)
    if (!refusal.byServer) setLost(true)
    setUnconfirmed({ name: next, before: profile })
    returnFocus(field.current.form, field.current)
  }

  return (
    <form className={styles.form} noValidate onSubmit={(event) => void submit(event)}>
      <DiscardQuestion
        unsent={changed && !saving}
        title="Discard the new name?"
        body={`The new name for ${theProfile(profile)} ${lost ? 'may not have been' : "hasn't been"} saved.`}
        onKeepEditing={() => field.current?.focus()}
      />
      <TextInput
        ref={field}
        aria-label="Name"
        value={typed}
        readOnly={saving}
        autoFocus
        autoComplete="off"
        spellCheck={false}
        error={nameError ?? failure}
        // Focus stays in the field while typing and after Enter, so nothing would read an error out.
        errorProps={{ role: 'alert' }}
        onChange={(event) => {
          setDraft(event.currentTarget.value)
          setFailure(null)
          setUnconfirmed(null)
        }}
      />
      <div className={settingsStyles.formActions}>
        <Button type="submit" loading={saving} disabled={!canSave}>
          Save
        </Button>
        <Button variant="default" disabled={saving} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  )
}
