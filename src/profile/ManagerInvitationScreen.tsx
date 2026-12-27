import { useApolloClient } from '@apollo/client/react'
import { Button, Center, Loader } from '@mantine/core'
import { Link } from '@tanstack/react-router'
import { useEffect, useRef, useState, type ReactNode, type Ref } from 'react'
import type { ManagerInvitationFieldsFragment } from '../graphql/generated/graphql'
import { requestFailureMessage } from '../graphql/requestErrors'
import { expiryLabel } from '../identity/shareText'
import settingsStyles from '../styles/settings.module.css'
import { ConfirmDialog } from '../ui/ConfirmDialog'
import { DestructiveButton } from '../ui/DestructiveButton'
import { FailureRow } from '../ui/Failure'
import { useFocusFallback } from '../ui/useFocusFallback'
import { theProfile } from './settingsProfile'
import { useInvitationByCode } from './useInvitationByCode'
import { forgetManagedProfiles } from './useManagedProfiles'
import { useReceivedInvitation } from './useReceivedInvitation'
import styles from './ManagerInvitation.module.css'

type Invitation = ManagerInvitationFieldsFragment

/** Where the person who was invited to manage a Profile answers, from Notifications or by the link. */
export function ManagerInvitationScreen({
  invitationId,
  code,
  onAnswered,
}: Readonly<{
  /** The invitation that the address names. */
  invitationId: string | undefined
  /** The code that the link carried, while the address names no invitation. */
  code: string | undefined
  /** Called with the invitation that the code opens, or with none. */
  onAnswered: (invitationId: string | undefined) => void
}>) {
  const lookUp = useInvitationByCode(invitationId ? undefined : code, onAnswered)
  const { received, readAgain, accept, decline } = useReceivedInvitation(invitationId)
  const failure = [lookUp, received].find((each) => each.at === 'failed')
  const loading = lookUp.at === 'looking' || received.at === 'loading'
  const heading = useRef<HTMLHeadingElement>(null)
  // Retry goes away once it works.
  const content = useFocusFallback(heading)

  return (
    <div className={`${settingsStyles.settings} ${settingsStyles.readingPage}`}>
      <div className={settingsStyles.pageHeading}>
        <h1 ref={heading} tabIndex={-1}>
          Invitation to manage a Profile
        </h1>
      </div>
      <div ref={content} className={`${settingsStyles.formPanel} ${styles.invitation}`}>
        {failure && (
          <FailureRow onRetry={failure === lookUp ? lookUp.retry : readAgain}>
            {requestFailureMessage(failure.error, "Couldn't load the invitation.")}
          </FailureRow>
        )}
        {!failure && loading && (
          <Center h={120}>
            <Loader role="status" aria-label="Loading the invitation" />
          </Center>
        )}
        {!failure && !loading && received.at === 'none' && (
          <Ended>There is no invitation for you at this address.</Ended>
        )}
        {received.at === 'found' && (
          <FoundInvitation invitation={received.invitation} accept={accept} decline={decline} />
        )}
      </div>
    </div>
  )
}

/** The invitation while it waits, and how it ended after that. */
function FoundInvitation({
  invitation,
  accept,
  decline,
}: Readonly<{
  invitation: Invitation
  accept: () => Promise<string | null>
  decline: () => Promise<string | null>
}>) {
  const waits = invitation.status === 'PENDING'
  const ending = useRef<HTMLParagraphElement>(null)
  const waited = useRef(waits)
  // The controls that had focus are gone, and a reader hears how the invitation ended.
  useEffect(() => {
    if (waited.current && !waits) ending.current?.focus()
    waited.current = waits
  }, [waits])

  if (waits) return <WaitingInvitation invitation={invitation} accept={accept} decline={decline} />
  return (
    <Ended
      sentenceRef={ending}
      action={
        invitation.status === 'ACCEPTED' &&
        invitation.profileId && (
          <SettingsLink profileId={invitation.profileId}>
            Open the settings of {profileOf(invitation)}
          </SettingsLink>
        )
      }
    >
      {endingOf(invitation)}
    </Ended>
  )
}

function WaitingInvitation({
  invitation,
  accept,
  decline,
}: Readonly<{
  invitation: Invitation
  accept: () => Promise<string | null>
  decline: () => Promise<string | null>
}>) {
  const [answering, setAnswering] = useState<'accept' | 'decline' | null>(null)
  const [refusal, setRefusal] = useState<string | null>(null)
  const [asking, setAsking] = useState(false)
  const pressed = useRef<HTMLButtonElement | null>(null)
  const profile = profileOf(invitation)

  // Accept works again after a refusal, and takes back the focus that it gave up while it waited.
  useEffect(() => {
    if (answering !== null) return
    if (document.activeElement === document.body) pressed.current?.focus()
    pressed.current = null
  }, [answering])

  async function answer(kind: 'accept' | 'decline') {
    setRefusal(null)
    setAnswering(kind)
    setRefusal(await (kind === 'accept' ? accept() : decline()))
    setAnswering(null)
  }

  return (
    <>
      <p className={styles.lead}>
        {invitation.inviterDisplayName} invited you to manage {profile}.
      </p>
      <p>If you accept, you can change the settings of {profile} and invite other managers.</p>
      <p className={styles.expiry}>{expiryLabel(invitation.expiresAt, new Date())}</p>
      {refusal && !asking && (
        <p className={styles.failure} role="alert">
          {refusal}
        </p>
      )}
      <div className={styles.actions}>
        <Button
          loading={answering === 'accept'}
          disabled={answering !== null}
          onClick={(event) => {
            pressed.current = event.currentTarget
            void answer('accept')
          }}
        >
          Accept
        </Button>
        <DestructiveButton
          disabled={answering !== null}
          onClick={() => {
            setRefusal(null)
            setAsking(true)
          }}
        >
          Decline
        </DestructiveButton>
      </div>
      <ConfirmDialog
        opened={asking}
        title={`Decline the invitation to manage ${profile}?`}
        body="To manage it later, a manager must invite you again."
        confirmLabel="Decline"
        destructive
        icon={null}
        pending={answering === 'decline'}
        error={refusal}
        onClose={() => {
          setRefusal(null)
          setAsking(false)
        }}
        onConfirm={() => void answer('decline')}
      />
    </>
  )
}

/** What there is to say when nothing waits, with the way to the person's Notifications. */
function Ended({
  sentenceRef,
  action,
  children,
}: Readonly<{
  sentenceRef?: Ref<HTMLParagraphElement>
  action?: ReactNode
  children: ReactNode
}>) {
  return (
    <>
      <p ref={sentenceRef} tabIndex={-1} className={styles.lead}>
        {children}
      </p>
      <div className={styles.actions}>
        {action}
        <Button component={Link} to="/notifications" variant="default">
          Open Notifications
        </Button>
      </div>
    </>
  )
}

function SettingsLink({
  profileId,
  children,
}: Readonly<{ profileId: string; children: ReactNode }>) {
  const { cache } = useApolloClient()
  return (
    <Button
      // A list from before the person accepted, here or elsewhere, lacks the Profile.
      onClick={() => forgetManagedProfiles(cache)}
      classNames={{ root: styles.settingsLink, label: styles.settingsLinkLabel }}
      renderRoot={(props) => (
        <Link {...props} to="/settings/profile/details" search={{ profile: profileId }} />
      )}
    >
      {children}
    </Button>
  )
}

const profileOf = ({ profileName }: Invitation) => theProfile({ name: profileName, own: false })

function endingOf(invitation: Invitation): string {
  const profile = profileOf(invitation)
  switch (invitation.status) {
    case 'ACCEPTED':
      return `You accepted the invitation to manage ${profile}.`
    case 'DECLINED':
      return `You declined the invitation to manage ${profile}.`
    case 'CANCELED':
      return `The invitation to manage ${profile} was canceled.`
    case 'EXPIRED':
      return `The invitation to manage ${profile} expired.`
    default:
      return `The invitation to manage ${profile} no longer works. If someone invited you again, the new invitation is in your Notifications.`
  }
}
