import { Button, TextInput } from '@mantine/core'
import { useRef, useState, type SubmitEvent } from 'react'
import settingsStyles from '../styles/settings.module.css'
import { DiscardQuestion } from '../ui/DiscardQuestion'
import { ProfileSetting } from './ProfileSetting'
import { theProfile, type SettingsProfile } from './settingsProfile'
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
  rename: (name: string) => Promise<string | null>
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
        onCancel={() => editor.close()}
      />
    </ProfileSetting>
  )
}

function NameForm({
  profile,
  rename,
  onRenamed,
  onCancel,
}: Readonly<{
  profile: SettingsProfile
  rename: (name: string) => Promise<string | null>
  onRenamed: (name: string) => void
  onCancel: () => void
}>) {
  // Null until the person types, so that an untouched field follows a rename made elsewhere.
  const [draft, setDraft] = useState<string | null>(null)
  const typed = draft ?? profile.name
  const [failure, setFailure] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const field = useRef<HTMLInputElement>(null)
  // The server takes the spaces around a name off, so the name is compared and sent without them.
  const next = typed.trim()
  const changed = next !== '' && next !== profile.name

  async function submit(event: SubmitEvent) {
    event.preventDefault()
    if (!changed || saving) return
    setFailure(null)
    setSaving(true)
    const reason = await rename(next)
    // The form is gone once the right to change the Profile ends, and the page has said so.
    if (!field.current) return
    setSaving(false)
    if (reason === null) {
      onRenamed(next)
      return
    }
    setFailure(reason)
    returnFocus(field.current.form, field.current)
  }

  return (
    <form className={styles.form} noValidate onSubmit={(event) => void submit(event)}>
      <DiscardQuestion
        unsent={changed && !saving}
        title="Discard the new name?"
        body={`The new name for ${theProfile(profile)} hasn't been saved.`}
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
        error={failure}
        // A refusal after Enter leaves focus in the field, so nothing would read it out.
        errorProps={{ role: 'alert' }}
        onChange={(event) => {
          setDraft(event.currentTarget.value)
          setFailure(null)
        }}
      />
      <div className={settingsStyles.formActions}>
        <Button type="submit" loading={saving} disabled={!changed}>
          Save
        </Button>
        <Button variant="default" disabled={saving} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  )
}
