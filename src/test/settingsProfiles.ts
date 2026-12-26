import { graphql, HttpResponse } from 'msw'
import type {
  Language,
  LanguageSettingsQuery,
  LanguageSettingsQueryVariables,
  ManagedProfilesQuery,
  ManagedProfilesQueryVariables,
  ProfileAuthority,
  SetLanguagePreferencesInput,
  SetLanguagePreferencesMutation,
  SetLanguagePreferencesMutationVariables,
  SetProfileLanguagePreferencesMutation,
  SetProfileLanguagePreferencesMutationVariables,
} from '../graphql/generated/graphql'
import { networkFailure } from './graphqlResponses'
import { languageSettingsFixture, profileLanguagesFixture } from './languageFixtures'
import { HOUSEHOLD_ID, meFixture, PROFILE_ID, profileFixture } from './meFixture'
import { profileDetailsHandlers } from './profileDetailsFixtures'
import { profileManagerHandlers, type ServedManagers } from './profileManagersFixtures'
import { managedProfilesFixture, server } from './server'

const SMITH_FAMILY = { id: HOUSEHOLD_ID, name: 'Smith Family' }
const CABIN = { id: '55555555-5555-5555-5555-555555555555', name: 'Cabin' }

export interface TestProfile {
  id: string
  name: string
  household: { id: string; name: string }
  /** Whether it is the Personal Profile of an Account. */
  personalProfile?: boolean
  restricted?: boolean
  /** Whether it has a PIN. */
  pin?: boolean
  /** Whether the Household that the person watches in locks it for want of a PIN. */
  locked?: boolean
  /**
   * What the Account is to it without managing it: null when it only reads the Profile, as an admin
   * does, and absent when it reads nothing of it.
   */
  authority?: ProfileAuthority | null
}

/** The person's own Profile. */
export const ALEX: TestProfile = { id: PROFILE_ID, name: 'Alex', household: SMITH_FAMILY }
export const ROBIN: TestProfile = {
  id: '44444444-4444-4444-4444-444444444444',
  name: 'Robin',
  household: SMITH_FAMILY,
}
/** Belongs to another Household than the person. */
export const SAM: TestProfile = {
  id: '99999999-9999-9999-9999-999999999999',
  name: 'Sam',
  household: CABIN,
}

/**
 * Serves Profile settings to Alex, who manages `managed` and watches as `watching`. A test changes
 * the returned state where the server would. `sent` holds each change of languages with the Profile
 * that it was for; a change without an id is for the one that the session watches as.
 */
export function serveSettingsProfiles({
  managed = [ALEX, ROBIN, SAM],
  watching = ALEX,
  selectable = [ALEX, ROBIN],
  pageSize = 100,
  authority = {},
}: {
  managed?: TestProfile[]
  watching?: TestProfile | null
  selectable?: TestProfile[]
  pageSize?: number
  /** What Alex may do beside managing Profiles: an admin of their Household unless it says else. */
  authority?: Pick<NonNullable<Parameters<typeof meFixture>[0]>, 'serverAdmin' | 'householdRole'>
} = {}) {
  const languages: [TestProfile, Language][] = [
    [ALEX, 'EN'],
    [ROBIN, 'FR'],
    [SAM, 'DE'],
  ]
  const state = {
    managed,
    selectable,
    watching,
    detailChanges: [] as string[][],
    pinNeeded: null as string | null,
    managers: new Map() as ServedManagers['managers'],
    moreManagers: false,
    invitations: [] as ServedManagers['invitations'],
    shares: new Map() as ServedManagers['shares'],
    managersRead: [] as string[],
    managerChanges: [] as string[][],
    managerNeeded: null as string | null,
    passwordConfirmed: false,
    pagesAsked: [] as (string | null)[],
    sent: [] as [string, Language[]][],
    languages: new Map(languages.map(([{ id }, language]) => [id, [language]])),
  }
  const saved = (id: string) =>
    profileLanguagesFixture({ audioLanguages: state.languages.get(id) ?? ['IT'] })
  const save = (id: string, input: SetLanguagePreferencesInput) => {
    const audioLanguages = [input.audioLanguages].flat()
    const name = [...state.managed, ...state.selectable].find((each) => each.id === id)?.name
    state.sent.push([name ?? id, audioLanguages])
    state.languages.set(id, audioLanguages)
    return saved(id)
  }
  server.use(
    graphql.query('Me', () =>
      HttpResponse.json({
        data: {
          me: meFixture({
            ...authority,
            scope: state.watching ? 'profile' : 'account',
            profiles: state.selectable.map(({ id, name, pin = false, locked = false }) =>
              profileFixture({
                id,
                name,
                personal: id === ALEX.id,
                pinConfigured: pin,
                locked: locked && !pin,
                selected: id === state.watching?.id,
              }),
            ),
          }),
        },
      }),
    ),
    graphql.query('Libraries', () => HttpResponse.json({ data: { libraries: [] } })),
    graphql.query<ManagedProfilesQuery, ManagedProfilesQueryVariables>(
      'ManagedProfiles',
      ({ variables: { after = null } }) => {
        state.pagesAsked.push(after)
        const start = after === null ? 0 : state.managed.findIndex(({ id }) => id === after) + 1
        const page = state.managed.slice(start, start + pageSize)
        const hasNextPage = start + pageSize < state.managed.length
        return HttpResponse.json({ data: managedProfilesFixture(page, { hasNextPage }) })
      },
    ),
    graphql.query<LanguageSettingsQuery, LanguageSettingsQueryVariables>(
      'LanguageSettings',
      ({ variables }) => {
        const profileId = String(variables.profileId)
        return HttpResponse.json({
          data: languageSettingsFixture({
            profileId,
            selectedId: state.watching?.id ?? null,
            managed: state.managed.some(({ id }) => id === profileId),
            saved: saved(profileId),
            ...(state.watching && { savedOfTheSelected: saved(state.watching.id) }),
          }),
        })
      },
    ),
    graphql.mutation<
      SetProfileLanguagePreferencesMutation,
      SetProfileLanguagePreferencesMutationVariables
    >('SetProfileLanguagePreferences', ({ variables: { input } }) => {
      const profileId = String(input.profileId)
      if (!state.managed.some(({ id }) => id === profileId)) {
        return HttpResponse.json({
          data: {
            setProfileLanguagePreferences: {
              languagePreferences: null,
              userErrors: [
                {
                  __typename: 'ProfileNotFoundError',
                  message: 'Profile not found.',
                  inputPath: ['input', 'profileId'],
                },
              ],
            },
          },
        })
      }
      return HttpResponse.json({
        data: {
          setProfileLanguagePreferences: {
            languagePreferences: save(profileId, input),
            userErrors: [],
          },
        },
      })
    }),
    graphql.mutation<SetLanguagePreferencesMutation, SetLanguagePreferencesMutationVariables>(
      'SetLanguagePreferences',
      ({ variables: { input } }) =>
        HttpResponse.json({
          data: {
            setLanguagePreferences: {
              languagePreferences: save(state.watching?.id ?? 'no Profile', input),
              userErrors: [],
            },
          },
        }),
    ),
    ...profileDetailsHandlers(state),
    ...profileManagerHandlers(state),
  )
  return state
}

/** Fails each read that could tell the page of a right that ended, so that a refusal must do so. */
export function failReadsOfTheRight() {
  server.use(
    graphql.query('ProfileDetails', networkFailure),
    graphql.query('ManagedProfiles', networkFailure),
  )
}
