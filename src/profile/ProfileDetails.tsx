import { useApolloClient, useQuery } from '@apollo/client/react'
import { Center, Loader } from '@mantine/core'
import { useEffect, useEffectEvent, useRef, type ComponentProps } from 'react'
import {
  ProfileDetailsDocument,
  type MeQuery,
  type ProfileAuthority,
  type ProfileDetailsFieldsFragment,
} from '../graphql/generated/graphql'
import { refetchAfterReadsInFlight } from '../graphql/readAgain'
import { requestFailureMessage } from '../graphql/requestErrors'
import settingsStyles from '../styles/settings.module.css'
import { FailureRow } from '../ui/Failure'
import { PageNotice } from '../ui/PageNotice'
import { useFocusFallback } from '../ui/useFocusFallback'
import { usePageNotice } from '../ui/usePageNotice'
import type { LinkSource } from './IssuedManagerInvitation'
import { useLandingNotice } from './landingNotice'
import { ManagerSettings } from './ManagerSettings'
import { ProfileHeading } from './ProfileHeading'
import { ProfileNameSetting } from './ProfileNameSetting'
import { PinState, ProfilePinSetting } from './ProfilePinSetting'
import { ProfileSetting } from './ProfileSetting'
import { theProfile, TheProfile, type SettingsProfile } from './settingsProfile'
import { dropManagedProfile, listsManagedProfile } from './useManagedProfiles'
import { useProfileChanges } from './useProfileChanges'
import styles from './ProfileDetails.module.css'

/** A Profile's name and PIN, which its managers change; another reader learns who does. */
export function ProfileDetails({
  profile: listed,
  ownHousehold,
  readManagedAgain,
  sayOnLeaving,
  linkSource,
}: Readonly<{
  profile: SettingsProfile
  /** The Household that the Account is a member of. */
  ownHousehold: MeQuery['me']['household']
  /** Asks the server again whom the Account manages. */
  readManagedAgain: () => Promise<void>
  /** Has the page that opens once this Profile is gone say so. */
  sayOnLeaving: (text: string) => void
  linkSource: LinkSource
}>) {
  const { cache } = useApolloClient()
  const query = useQuery(ProfileDetailsDocument, {
    variables: { profileId: listed.id },
    fetchPolicy: 'cache-and-network',
  })
  const answer = query.data?.profileAdministration ?? null
  const manages = answer?.readerAuthority === 'MANAGES'
  // An answer from before management ended holds what the reader may no longer see.
  const details = manages && listed.managed === false ? null : answer
  // The page's own answer is the first to know of a rename made elsewhere, while it can be read.
  const profile = { ...listed, name: (!query.error && details?.name) || listed.name }
  // The answer and the list of managed Profiles are read apart, so one can be from before a change.
  const disagree = query.data !== undefined && profile.managed === !manages
  async function readAgain() {
    const { data } = await refetchAfterReadsInFlight(query.observable)
    // This answer is newer than the list, which can fail to be read again.
    if (data?.profileAdministration?.readerAuthority !== 'MANAGES')
      dropManagedProfile(cache, listed.id)
  }
  // First the list: a read of the Profile sent now would join the one that has just answered, which
  // can be from before management began.
  const readListAgain = useEffectEvent(readManagedAgain)
  const readProfileAgain = useEffectEvent(async () => {
    // The page shows the new list only later, and there is nothing left to ask once it agrees.
    if (listsManagedProfile(cache, listed.id) !== manages) await readAgain()
  })
  useEffect(() => {
    if (!disagree || query.error) return undefined
    let current = true
    void readListAgain()
      .then(() => (current ? readProfileAgain() : undefined))
      .catch(() => undefined)
    return () => {
      current = false
    }
  }, [disagree, query.error])
  const { notice, count, about, heading, announce, settle, dismiss } = usePageNotice()
  useLandingNotice(announce)
  useEndOfRight(profile, query.data && details, manages, announce)
  const content = useFocusFallback(heading)

  return (
    <div ref={content}>
      <ProfileHeading profile={profile} headingRef={heading} />
      <PageNotice count={count} onDismiss={dismiss}>
        {notice}
      </PageNotice>
      {query.error && (
        <FailureRow onRetry={readAgain}>
          {requestFailureMessage(query.error, `Couldn't load ${theProfile(profile)}.`)}
        </FailureRow>
      )}
      {!query.error && !query.data && (
        <Center h={200}>
          <Loader role="status" aria-label={`Loading ${theProfile(profile)}`} />
        </Center>
      )}
      {!query.error && query.data && (
        <Settings
          // What one authority typed or read isn't for the next one.
          key={details?.readerAuthority ?? 'NONE'}
          profile={profile}
          details={details}
          readManagedAgain={readManagedAgain}
          onChanged={announce}
          forManagers={{
            ownHousehold,
            sayOnLeaving,
            linkSource,
            about,
            onSettled: settle,
            heading,
          }}
        />
      )}
    </div>
  )
}

function Settings({
  profile,
  details,
  readManagedAgain,
  onChanged,
  forManagers,
}: Readonly<{
  profile: SettingsProfile
  details: ProfileDetailsFieldsFragment | null
  readManagedAgain: () => Promise<void>
  onChanged: ReturnType<typeof usePageNotice>['announce']
  /** What only the settings of a manager need. */
  forManagers: Pick<
    ComponentProps<typeof ManagerSettings>,
    'ownHousehold' | 'sayOnLeaving' | 'linkSource' | 'about' | 'onSettled' | 'heading'
  >
}>) {
  const changes = useProfileChanges(profile, readManagedAgain)
  const editable = !!details?.readerAuthority
  return (
    <div className={settingsStyles.formPanel}>
      {editable ? (
        <ProfileNameSetting profile={profile} rename={changes.rename} onChanged={onChanged} />
      ) : (
        <ProfileSetting label="Name">
          <p>{profile.name}</p>
        </ProfileSetting>
      )}
      {details && editable && (
        <ProfilePinSetting
          profile={profile}
          configured={details.pinConfigured}
          setPin={changes.setPin}
          removePin={changes.removePin}
          onChanged={onChanged}
        />
      )}
      {details?.readerAuthority === 'MANAGES' && (
        <ManagerSettings
          profile={profile}
          readManagedAgain={readManagedAgain}
          onChanged={onChanged}
          {...forManagers}
        />
      )}
      {details && !editable && (
        <ProfileSetting label="PIN">
          <PinState profile={profile} configured={details.pinConfigured} />
        </ProfileSetting>
      )}
      {!editable && (
        <p className={styles.note}>
          {profile.own ? `${TheProfile(profile)}'s` : `${profile.name}'s`} managers change these
          settings.
        </p>
      )}
    </div>
  )
}

type Authority = ProfileAuthority | 'NONE'

/**
 * Says so when the Account's right to change the Profile ends while its page is open. Of a Profile
 * that was in the list of managed ones, the page that opens once it leaves that list says it.
 */
function useEndOfRight(
  profile: SettingsProfile,
  /** What the reader may know of it, or undefined until the first answer. */
  details: ProfileDetailsFieldsFragment | null | undefined,
  /** Whether the latest answer says that the Account manages it, though the list may not yet. */
  manages: boolean,
  announce: (notice: string) => void,
) {
  const authority: Authority | undefined =
    details === undefined ? undefined : (details?.readerAuthority ?? 'NONE')
  const held = useRef<Authority | undefined>(authority)
  const wasListed = useRef(false)
  const settle = useEffectEvent((before: Authority | undefined) => {
    if (before === 'MANAGES' && !wasListed.current)
      announce(`You no longer manage ${profile.own ? 'your Profile' : profile.name}.`)
    if (before === 'SUPERVISES' && authority === 'NONE' && !manages)
      announce(
        details?.restricted === false
          ? `${profile.name} is no longer restricted.`
          : `You no longer supervise ${profile.name}.`,
      )
  })
  useEffect(() => {
    if (profile.managed) wasListed.current = true
  }, [profile.managed])
  useEffect(() => {
    if (!authority) return
    const before = held.current
    held.current = authority
    if (before !== authority) settle(before)
  }, [authority])
}
