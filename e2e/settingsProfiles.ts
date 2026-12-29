import type { APIRequestContext, Page } from '@playwright/test'
import { STUB_URL } from './ports'

export interface ManagedProfile {
  id: string
  name: string
  /** The name of the Household that it belongs to. */
  household: string
  /** Whether it has a PIN. */
  pin?: boolean
  /** Whether the Household that the person watches in locks it for want of a PIN. */
  locked?: boolean
}

const HOME = 'Smith Family'
export const ALEX: ManagedProfile = { id: 'profile-1', name: 'Alex', household: HOME }
export const ROBIN: ManagedProfile = { id: 'profile-2', name: 'Robin', household: HOME }
export const SAM: ManagedProfile = { id: 'profile-3', name: 'Sam', household: 'Cabin' }

/** The Account that reads the settings. */
const ALEX_READS = { accountId: 'account-1', displayName: 'Alex', email: 'alex@streamarr.test' }

const NO_SHARES = {
  __typename: 'ProfileShareConnection',
  edges: [] as object[],
  pageInfo: { __typename: 'PageInfo', hasNextPage: false, endCursor: null },
}

/**
 * Answers Profile settings as the server answers `account`, Alex unless it says else, who manages
 * `managed`. A test sees and changes the Profiles through the returned list.
 */
export async function serveSettingsProfiles(
  page: Page,
  request: APIRequestContext,
  { managed = [ALEX, ROBIN, SAM], watching = ALEX, shares = NO_SHARES, account = ALEX_READS } = {},
) {
  const household = (name: string) => ({
    __typename: 'HouseholdSummary',
    id: name === HOME ? 'household-1' : `household-${name}`,
    name,
  })
  const profiles = managed.map((profile) => ({ ...profile }))
  const asIs = (profile: ManagedProfile) => profiles.find(({ id }) => id === profile.id) ?? profile
  const selectable = () =>
    [ALEX, ...(watching === ALEX ? [] : [watching])]
      .map(asIs)
      .map(({ id, name, pin = false, locked = false }) => ({
        __typename: 'SelectableProfile',
        id,
        name,
        picture: null,
        kind: 'ADULT',
        personal: id === ALEX.id,
        pinConfigured: pin,
        locked: locked && !pin,
        selected: id === watching.id,
      }))
  const me = () => ({
    __typename: 'Me',
    ...account,
    serverAdmin: false,
    scope: 'profile',
    deviceBound: false,
    householdRole: 'ADMIN',
    household: household(HOME),
    contextHousehold: household(HOME),
    usableHouseholds: {
      __typename: 'UsableHouseholdConnection',
      edges: [
        {
          __typename: 'UsableHouseholdEdge',
          node: { __typename: 'UsableHousehold', membership: true, household: household(HOME) },
        },
      ],
    },
    selectableProfiles: {
      __typename: 'SelectableProfileConnection',
      edges: selectable().map((node) => ({ __typename: 'SelectableProfileEdge', node })),
    },
    selectedProfile: selectable().find(({ selected }) => selected),
  })
  const managedProfiles = () => ({
    __typename: 'ManagedProfileConnection',
    edges: profiles.map(({ id, name, household: belongsTo }) => ({
      node: {
        __typename: 'ManagedProfile',
        profile: {
          __typename: 'ProfileAdministration',
          id,
          name,
          personalProfile: id === ALEX.id,
          restricted: false,
          household: household(belongsTo),
        },
      },
    })),
    pageInfo: { __typename: 'PageInfo', hasNextPage: false, endCursor: null },
  })
  await request.post(`${STUB_URL}/__test/mode`, { data: { mode: 'renewable' } })
  await request.post(`${STUB_URL}/api/auth/refresh`)
  await page.route('**/graphql', (route) => {
    const { operationName, variables } = route.request().postDataJSON() as {
      operationName?: string
      variables?: { profileId?: string; input?: { profileId: string; name?: string } }
    }
    if (operationName === 'Me') return route.fulfill({ json: { data: { me: me() } } })
    if (operationName === 'ManagedProfiles')
      return route.fulfill({
        json: { data: { me: { __typename: 'Me', managedProfiles: managedProfiles() } } },
      })
    if (operationName === 'LanguageSettings')
      return route.fulfill({ json: { data: languageSettings(variables?.profileId, watching.id) } })
    if (operationName === 'ProfileDetails')
      return route.fulfill({
        json: { data: { profileAdministration: detailsOf(profiles, variables?.profileId) } },
      })
    const change = CHANGES.get(operationName ?? '')
    const changed = profiles.find(({ id }) => id === variables?.input?.profileId)
    if (change && changed && variables?.input) {
      Object.assign(changed, change.to(variables.input))
      const profile = detailsOf(profiles, changed.id)
      return route.fulfill({ json: { data: { [change.field]: { profile, userErrors: [] } } } })
    }
    if (operationName === 'ProfileShares')
      return route.fulfill({ json: { data: { profileShares: shares } } })
    return route.fallback()
  })
  return profiles
}

/** What each change of the Profile section makes of the Profile. */
const CHANGES = new Map([
  [
    'RenameProfile',
    { field: 'renameProfile', to: ({ name }: { name?: string }): object => ({ name }) },
  ],
  ['SetProfilePin', { field: 'setProfilePin', to: () => ({ pin: true }) }],
  ['RemoveProfilePin', { field: 'removeProfilePin', to: () => ({ pin: false }) }],
])

// A Profile that the Account doesn't manage is one that it only watches as.
function detailsOf(managed: ManagedProfile[], profileId?: string) {
  const profile = managed.find(({ id }) => id === profileId)
  if (!profile) return null
  return {
    __typename: 'ProfileAdministration',
    id: profile.id,
    name: profile.name,
    pinConfigured: profile.pin ?? false,
    restricted: false,
    readerAuthority: 'MANAGES',
  }
}

function languageSettings(profileId = ALEX.id, watchedId: string) {
  const languagePreferences = {
    __typename: 'ProfileLanguagePreferences',
    audioLanguages: ['EN'],
    subtitleLanguage: null,
    subtitleMode: 'FORCED',
  }
  return {
    me: {
      __typename: 'Me',
      selectedProfile: { __typename: 'SelectableProfile', id: watchedId },
      languagePreferences,
    },
    profileAdministration: {
      __typename: 'ProfileAdministration',
      id: profileId,
      readerAuthority: 'MANAGES',
      languagePreferences,
    },
  }
}
