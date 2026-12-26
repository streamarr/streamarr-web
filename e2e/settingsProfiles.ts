import type { APIRequestContext, Page } from '@playwright/test'
import { STUB_URL } from './ports'

export interface ManagedProfile {
  id: string
  name: string
  /** The name of the Household that it belongs to. */
  household: string
  /** Whether it has a PIN. */
  pin?: boolean
}

const HOME = 'Smith Family'
export const ALEX: ManagedProfile = { id: 'profile-1', name: 'Alex', household: HOME }
export const ROBIN: ManagedProfile = { id: 'profile-2', name: 'Robin', household: HOME }
export const SAM: ManagedProfile = { id: 'profile-3', name: 'Sam', household: 'Cabin' }

const NO_SHARES = {
  __typename: 'ProfileShareConnection',
  edges: [] as object[],
  pageInfo: { __typename: 'PageInfo', hasNextPage: false, endCursor: null },
}

/**
 * Answers Profile settings as the server answers Alex, who manages `managed`. A test sees and
 * changes the Profiles through the returned list.
 */
export async function serveSettingsProfiles(
  page: Page,
  request: APIRequestContext,
  { managed = [ALEX, ROBIN, SAM], watching = ALEX, shares = NO_SHARES } = {},
) {
  const household = (name: string) => ({
    __typename: 'HouseholdSummary',
    id: name === HOME ? 'household-1' : `household-${name}`,
    name,
  })
  const profiles = managed.map((profile) => ({ ...profile }))
  const asIs = (profile: ManagedProfile) => profiles.find(({ id }) => id === profile.id) ?? profile
  const selectable = () =>
    [ALEX, ...(watching === ALEX ? [] : [watching])].map(asIs).map(({ id, name, pin = false }) => ({
      __typename: 'SelectableProfile',
      id,
      name,
      picture: null,
      kind: 'ADULT',
      personal: id === ALEX.id,
      pinConfigured: pin,
      locked: false,
      selected: id === watching.id,
    }))
  const me = () => ({
    __typename: 'Me',
    accountId: 'account-1',
    email: 'alex@streamarr.test',
    displayName: 'Alex',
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
          linked: id === ALEX.id,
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
      variables?: { profileId?: string; input?: { profileId: string; name: string } }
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
    const renamed = profiles.find(({ id }) => id === variables?.input?.profileId)
    if (operationName === 'RenameProfile' && renamed && variables?.input) {
      renamed.name = variables.input.name
      const profile = detailsOf(profiles, renamed.id)
      return route.fulfill({ json: { data: { renameProfile: { profile, userErrors: [] } } } })
    }
    if (operationName === 'ProfileShares')
      return route.fulfill({ json: { data: { profileShares: shares } } })
    return route.fallback()
  })
  return profiles
}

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
