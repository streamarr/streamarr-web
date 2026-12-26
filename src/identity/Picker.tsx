import { Alert, Center, Loader, SegmentedControl, Stack, Text, VisuallyHidden } from '@mantine/core'
import { useState } from 'react'
import { useAuth } from '../auth/AuthProvider'
import { AuthApiError, type AuthTokens } from '../auth/api'
import type { MeQuery } from '../graphql/generated/graphql'
import { requestFailureMessage } from '../graphql/requestErrors'
import { AuthLede, AuthTitle } from '../ui/AuthShell'
import { FailurePanel } from '../ui/Failure'
import { ProfileTile } from '../ui/ProfileTile'
import { PinGate } from './PinGate'
import { useMe } from './useMe'
import styles from './Picker.module.css'

type SelectableProfile = MeQuery['me']['selectableProfiles']['edges'][number]['node']

const SESSION_REFUSALS = new Set(['AUTHENTICATION_REQUIRED', 'EXPIRED_TOKEN', 'INVALID_TOKEN'])

// pinProfileId is the route's to keep in the URL, so the browser's Back can leave the gate.
export function Picker({
  pinProfileId,
  onPinRequested,
  onPinDismissed,
  onProfileSelected,
  onUnauthenticated,
}: Readonly<{
  pinProfileId?: string
  onPinRequested: (profileId: string) => void
  onPinDismissed: () => void
  onProfileSelected: (tokens: AuthTokens) => void
  onUnauthenticated: () => void
}>) {
  const { data, loading, error, refetch } = useMe()
  const { selectHousehold, selectProfile } = useAuth()
  const [busy, setBusy] = useState<string | null>(null)
  const [switching, setSwitching] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  // One choice at a time: two could answer in either order, and the person would watch as either.
  const choosing = busy !== null || switching

  if (loading && !data) {
    return (
      <Center h={200}>
        <Loader />
      </Center>
    )
  }

  if (error || !data) {
    return (
      <FailurePanel layout="ceremony" onRetry={refetch}>
        {requestFailureMessage(error, "Couldn't load your profiles.")}
      </FailurePanel>
    )
  }

  const me = data.me
  const households = me.usableHouseholds.edges.map((edge) => edge.node)
  const hasOthers = households.length > 1
  const profiles = me.selectableProfiles.edges.map((edge) => edge.node)

  async function switchTo(householdId: string) {
    if (householdId === me.contextHousehold.id || choosing) {
      return
    }
    setFailure(null)
    setSwitching(true)
    try {
      // The auth boundary resets the Apollo store, which refetches the active Me.
      await selectHousehold(householdId)
    } catch (error) {
      refuse(error, "Couldn't switch Households.")
    } finally {
      setSwitching(false)
    }
  }

  function refuse(error: unknown, fallback: string) {
    if (isSessionRefusal(error)) {
      onUnauthenticated()
      return
    }
    setFailure(refusalMessage(error, fallback))
  }

  // The gate shows its own refusals; only a dead session is taken off its hands. The browser's Back
  // leaves the gate while its PIN is on its way, so that choice counts for the grid as well.
  async function unlock(profileId: string, pin: string) {
    if (choosing) return
    setBusy(profileId)
    try {
      onProfileSelected(await selectProfile(profileId, pin))
    } catch (error) {
      if (!isSessionRefusal(error)) {
        throw error
      }
      onUnauthenticated()
    } finally {
      setBusy(null)
    }
  }

  async function choose(profile: SelectableProfile) {
    if (profile.locked || choosing) {
      return
    }
    if (profile.pinConfigured) {
      onPinRequested(profile.id)
      return
    }
    setFailure(null)
    setBusy(profile.id)
    try {
      onProfileSelected(await selectProfile(profile.id))
    } catch (error) {
      refuse(error, "Couldn't select that Profile.")
    } finally {
      setBusy(null)
    }
  }

  const gated = findGatedProfile(profiles, pinProfileId)
  if (gated) {
    return (
      <PinGate
        profileName={gated.name}
        paletteIndex={profiles.findIndex((profile) => profile.id === gated.id)}
        onSwitchProfile={onPinDismissed}
        onSubmit={(pin) => unlock(gated.id, pin)}
      />
    )
  }

  return (
    <Stack gap={28}>
      <AuthTitle>Who's watching?</AuthTitle>
      {failure && (
        <Alert color="red" role="alert">
          {failure}
        </Alert>
      )}
      {/* The server refuses every switch in the session of a linked Device. */}
      {hasOthers && me.deviceBound && (
        <AuthLede className={styles.household}>
          <VisuallyHidden>Household: </VisuallyHidden>
          {me.contextHousehold.name}
        </AuthLede>
      )}
      {hasOthers && !me.deviceBound && (
        <SegmentedControl
          aria-label="Household"
          value={me.contextHousehold.id}
          disabled={choosing}
          onChange={switchTo}
          data={households.map((usable) => ({
            value: usable.household.id,
            label: usable.household.name,
          }))}
        />
      )}
      <div className={styles.profileTiles}>
        {profiles.map((profile, index) => (
          <ProfileTile
            key={profile.id}
            name={profile.name}
            kid={profile.kind === 'KID'}
            pinProtected={profile.pinConfigured}
            locked={profile.locked}
            paletteIndex={index}
            busy={busy === profile.id}
            onSelect={() => choose(profile)}
          />
        ))}
      </div>
      {profiles.length === 0 && (
        <Text c="dimmed">No Profiles are available in {me.contextHousehold.name} yet.</Text>
      )}
    </Stack>
  )
}

// A deep link must never open a gate the grid itself would refuse.
function findGatedProfile(
  profiles: SelectableProfile[],
  pinProfileId: string | undefined,
): SelectableProfile | undefined {
  return profiles.find(
    (profile) => profile.id === pinProfileId && profile.pinConfigured && !profile.locked,
  )
}

function refusalMessage(error: unknown, fallback: string): string {
  if (!(error instanceof AuthApiError)) {
    return fallback
  }
  return error.serverMessage ?? fallback
}

function isSessionRefusal(error: unknown): boolean {
  return (
    error instanceof AuthApiError &&
    error.status === 401 &&
    error.code !== null &&
    SESSION_REFUSALS.has(error.code)
  )
}
