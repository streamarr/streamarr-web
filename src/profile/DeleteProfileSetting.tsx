import { PasswordInput } from '@mantine/core'
import { Link } from '@tanstack/react-router'
import { useRef, useState, type RefObject, type SubmitEvent } from 'react'
import { requestFailureMessage } from '../graphql/requestErrors'
import { ConfirmDialog } from '../ui/ConfirmDialog'
import { DestructiveButton } from '../ui/DestructiveButton'
import { FailureRow } from '../ui/Failure'
import type { Obstacle } from './deletionObstacles'
import { ProfileSetting } from './ProfileSetting'
import { theProfile, whose, type SettingsProfile } from './settingsProfile'
import type { LiveShares } from './useLiveShares'
import type { DeletionFailure } from './useProfileDeletion'
import styles from './ProfileDetails.module.css'

const LABEL = 'Delete Profile'

/** Deletes the Profile, or says what keeps it from being deleted. */
export function DeleteProfileSetting({
  profile,
  obstacles,
  shares,
  deleteWith,
  heading,
}: Readonly<{
  profile: SettingsProfile
  /** What is in the way, or null while the client can't tell. */
  obstacles: readonly Obstacle[] | null
  shares: LiveShares
  /** Resolves to null once the Profile is deleted, and otherwise to why it isn't. */
  deleteWith: (password: string) => Promise<DeletionFailure | null>
  /** Takes focus when the person leaves the question after the row's action is gone. */
  heading: RefObject<HTMLHeadingElement | null>
}>) {
  const [asking, setAsking] = useState(false)
  const action = useRef<HTMLButtonElement>(null)
  const clear = obstacles?.length === 0

  return (
    <>
      <ProfileSetting
        label={LABEL}
        actions={
          clear && (
            <DestructiveButton
              ref={action}
              aria-label={`Delete ${theProfile(profile)}`}
              onClick={() => setAsking(true)}
            >
              {LABEL}
            </DestructiveButton>
          )
        }
      >
        {clear && <p className={styles.note}>{consequence(profile)}</p>}
        {obstacles && !clear && <Obstacles profile={profile} obstacles={obstacles} />}
        {!shares.shares && !!shares.error && (
          <FailureRow onRetry={shares.readAgain}>
            {requestFailureMessage(
              shares.error,
              `Couldn't load where ${theProfile(profile)} is shared, so you can't delete it now.`,
            )}
          </FailureRow>
        )}
      </ProfileSetting>
      {/* Beside any obstacle too, so that a refusal's words outlast the row's action. */}
      <DeleteProfileQuestion
        profile={profile}
        opened={asking}
        deleteWith={deleteWith}
        onClose={() => {
          setAsking(false)
          if (!action.current) heading.current?.focus()
        }}
      />
    </>
  )
}

function consequence(profile: SettingsProfile): string {
  return `${whose(profile)} watch history, progress and preferences are deleted with the Profile. Nobody can undo this.`
}

function Obstacles({
  profile,
  obstacles,
}: Readonly<{ profile: SettingsProfile; obstacles: readonly Obstacle[] }>) {
  return (
    <>
      <p className={styles.note}>{`You can't delete ${theProfile(profile)} yet.`}</p>
      <ul className={styles.obstacles}>
        {obstacles.map(({ id, says, first }) => (
          <li key={id}>
            {says}
            {first && ' '}
            {first?.inSharing && (
              <Link to="/settings/profile/sharing" search={{ profile: profile.id }}>
                {first.action}
              </Link>
            )}
            {first && !first.inSharing && first.action}
            {first && ' first.'}
          </li>
        ))}
      </ul>
    </>
  )
}

function DeleteProfileQuestion({
  profile,
  opened,
  deleteWith,
  onClose,
}: Readonly<{
  profile: SettingsProfile
  opened: boolean
  deleteWith: (password: string) => Promise<DeletionFailure | null>
  onClose: () => void
}>) {
  const [password, setPassword] = useState('')
  const [failure, setFailure] = useState<DeletionFailure | null>(null)
  const [pending, setPending] = useState(false)
  const field = useRef<HTMLInputElement>(null)

  async function confirm() {
    if (password === '' || pending) return
    setFailure(null)
    setPending(true)
    const why = await deleteWith(password)
    // The question is gone with the Profile, and the page that follows says why.
    if (!field.current) return
    setPending(false)
    setFailure(why)
    if (why?.ofPassword) field.current.focus()
  }

  return (
    <ConfirmDialog
      opened={opened}
      title={`Delete ${theProfile(profile)}?`}
      body={consequence(profile)}
      confirmLabel={LABEL}
      destructive
      icon={null}
      pending={pending}
      disabled={password === ''}
      error={failure && !failure.ofPassword ? failure.words : null}
      onClose={() => {
        setPassword('')
        setFailure(null)
        onClose()
      }}
      onConfirm={() => void confirm()}
    >
      <form
        noValidate
        onSubmit={(event: SubmitEvent) => {
          event.preventDefault()
          void confirm()
        }}
      >
        <PasswordInput
          ref={field}
          label="Password of your Account"
          value={password}
          readOnly={pending}
          autoComplete="current-password"
          data-autofocus
          error={failure?.ofPassword ? failure.words : null}
          errorProps={{ role: 'alert' }}
          onChange={(event) => {
            setPassword(event.currentTarget.value)
            setFailure(null)
          }}
        />
      </form>
    </ConfirmDialog>
  )
}
