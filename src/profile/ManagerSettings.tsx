import { useApolloClient } from '@apollo/client/react'
import { useEffect, useEffectEvent, type RefObject } from 'react'
import {
  ProfileManagersDocument,
  ProfileSharesDocument,
  type MeQuery,
} from '../graphql/generated/graphql'
import { readQueriesAgain } from '../graphql/readAgain'
import type { usePageNotice } from '../ui/usePageNotice'
import { DeleteProfileSetting } from './DeleteProfileSetting'
import { deletionObstacles } from './deletionObstacles'
import type { LinkSource } from './IssuedManagerInvitation'
import { ProfileManagersSetting } from './ProfileManagersSetting'
import { theProfile, type SettingsProfile } from './settingsProfile'
import { useLiveShares } from './useLiveShares'
import { useProfileDeletion } from './useProfileDeletion'
import { useProfileManagers } from './useProfileManagers'
import { useProfileRight } from './useProfileRight'

/** The settings of a Profile that only its managers see: who manages it, and its deletion. */
export function ManagerSettings({
  profile,
  ownHousehold,
  readManagedAgain,
  sayOnLeaving,
  linkSource,
  onChanged,
  about,
  onSettled,
  heading,
}: Readonly<{
  profile: SettingsProfile
  ownHousehold: MeQuery['me']['household']
  readManagedAgain: () => Promise<void>
  sayOnLeaving: (text: string) => void
  linkSource: LinkSource
  onChanged: ReturnType<typeof usePageNotice>['announce']
  /** What the page's notice is about, and how it takes its last words or goes. */
  about: string | undefined
  onSettled: ReturnType<typeof usePageNotice>['settle']
  heading: RefObject<HTMLHeadingElement | null>
}>) {
  const client = useApolloClient()
  const right = useProfileRight(profile.id, readManagedAgain)
  const people = useProfileManagers(profile.id, {
    onManagesAgain: () => {
      right.readAgain()
      void readQueriesAgain(client, [ProfileManagersDocument, ProfileSharesDocument])
    },
  })
  const shares = useLiveShares(profile)
  const deleteWith = useProfileDeletion(profile, readManagedAgain, () =>
    sayOnLeaving(`You deleted ${theProfile(profile)}.`),
  )
  const { managers, invitations } = people
  // Someone's Personal Profile is deleted only with its Account. The list of managed Profiles tells
  // whether it is one, and its own Account among the managers does when it became one meanwhile.
  const someonesOwn =
    profile.personal || managers?.some(({ source }) => source === 'DERIVED') === true
  const deletable = profile.managed === true && !someonesOwn
  // The server names the managers only to one of them and to a ServerAdmin, so a list without the
  // reader says that the reader no longer manages the Profile, and nothing of the other managers.
  const ended =
    managers !== null && !people.moreManagers && !managers.some((manager) => manager.reader)
  const end = useEffectEvent(right.end)
  useEffect(() => {
    if (ended) end()
  }, [ended])
  if (ended) return null

  return (
    <>
      <ProfileManagersSetting
        profile={profile}
        people={people}
        requests={shares.hasMore ? null : shares.shares}
        readManagedAgain={readManagedAgain}
        linkSource={linkSource}
        onChanged={onChanged}
        about={about}
        onSettled={onSettled}
        heading={heading}
      />
      {deletable && managers && (shares.shares || !!shares.error) && (
        <DeleteProfileSetting
          profile={profile}
          obstacles={
            shares.shares &&
            deletionObstacles({
              profile,
              ownHouseholdId: ownHousehold.id,
              managers,
              invitations,
              shares: shares.shares,
            })
          }
          shares={shares}
          deleteWith={deleteWith}
          heading={heading}
        />
      )}
    </>
  )
}
