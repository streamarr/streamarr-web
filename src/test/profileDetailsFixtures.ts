import { graphql, HttpResponse } from 'msw'
import type {
  ProfileDetailsFieldsFragment,
  ProfileDetailsQuery,
  ProfileDetailsQueryVariables,
  RemoveProfilePinMutation,
  RemoveProfilePinMutationVariables,
  RenameProfileMutation,
  RenameProfileMutationVariables,
  SetProfilePinMutation,
  SetProfilePinMutationVariables,
} from '../graphql/generated/graphql'
import type { TestProfile } from './settingsProfiles'

/** The Profiles as the server has them, which these handlers change as it would. */
export interface ServedProfiles {
  managed: TestProfile[]
  selectable: TestProfile[]
  /** Each change of a name or a PIN that reached the server, with the Profile that it names. */
  detailChanges: string[][]
  /** Why the server refuses to remove a PIN, or null when no Household needs one. */
  pinNeeded: string | null
}

/** Answers the Profile section, and changes names and PINs for those who may. */
export function profileDetailsHandlers(state: ServedProfiles) {
  const find = (id: string) =>
    [...state.managed, ...state.selectable].find((each) => each.id === id)
  const change = (id: string, next: Partial<TestProfile>) => {
    const changed = (each: TestProfile) => (each.id === id ? { ...each, ...next } : each)
    state.managed = state.managed.map(changed)
    state.selectable = state.selectable.map(changed)
  }
  const authorityOf = (id: string) =>
    state.managed.some((each) => each.id === id) ? 'MANAGES' : find(id)?.authority
  const details = (id: string): ProfileDetailsFieldsFragment | null => {
    const profile = find(id)
    const authority = authorityOf(id)
    if (!profile || authority === undefined) return null
    return {
      __typename: 'ProfileAdministration',
      id,
      name: profile.name,
      pinConfigured: profile.pin ?? false,
      restricted: profile.restricted ?? false,
      readerAuthority: authority,
    }
  }
  // The Account may change what it manages or supervises, and learns of the rest only what it may read.
  const refusalFor = (id: string) => {
    const authority = authorityOf(id)
    if (authority) return null
    return authority === null
      ? {
          __typename: 'ProfileManagersOnlyError' as const,
          message: "Only the Profile's managers may do this.",
          reason: 'NOT_RESTRICTED' as const,
        }
      : { __typename: 'ProfileNotFoundError' as const, message: 'Profile not found.' }
  }
  const nameOf = (id: string) => find(id)?.name ?? id

  return [
    graphql.query<ProfileDetailsQuery, ProfileDetailsQueryVariables>(
      'ProfileDetails',
      ({ variables: { profileId } }) =>
        HttpResponse.json({ data: { profileAdministration: details(String(profileId)) } }),
    ),
    graphql.mutation<RenameProfileMutation, RenameProfileMutationVariables>(
      'RenameProfile',
      ({ variables: { input } }) => {
        const id = String(input.profileId)
        state.detailChanges.push(['name', nameOf(id), input.name])
        const taken = [...state.managed, ...state.selectable].some(
          (each) => each.id !== id && each.name.toLowerCase() === input.name.toLowerCase(),
        )
        const refusal =
          refusalFor(id) ??
          (taken
            ? {
                __typename: 'ProfileNameTakenError' as const,
                message: 'Another Profile in that Household already uses that name.',
              }
            : null)
        if (refusal) {
          return HttpResponse.json({
            data: { renameProfile: { profile: null, userErrors: [refusal] } },
          })
        }
        change(id, { name: input.name })
        return HttpResponse.json({
          data: { renameProfile: { profile: details(id), userErrors: [] } },
        })
      },
    ),
    graphql.mutation<SetProfilePinMutation, SetProfilePinMutationVariables>(
      'SetProfilePin',
      ({ variables: { input } }) => {
        const id = String(input.profileId)
        state.detailChanges.push(['pin', nameOf(id), input.pin])
        const refusal = refusalFor(id)
        if (refusal) {
          return HttpResponse.json({
            data: { setProfilePin: { profile: null, userErrors: [refusal] } },
          })
        }
        change(id, { pin: true })
        return HttpResponse.json({
          data: { setProfilePin: { profile: details(id), userErrors: [] } },
        })
      },
    ),
    graphql.mutation<RemoveProfilePinMutation, RemoveProfilePinMutationVariables>(
      'RemoveProfilePin',
      ({ variables: { input } }) => {
        const id = String(input.profileId)
        state.detailChanges.push(['no pin', nameOf(id)])
        const refusal =
          refusalFor(id) ??
          (state.pinNeeded === null
            ? null
            : { __typename: 'ProfilePinRequiredError' as const, message: state.pinNeeded })
        if (refusal) {
          return HttpResponse.json({
            data: { removeProfilePin: { profile: null, userErrors: [refusal] } },
          })
        }
        change(id, { pin: false })
        return HttpResponse.json({
          data: { removeProfilePin: { profile: details(id), userErrors: [] } },
        })
      },
    ),
  ]
}
