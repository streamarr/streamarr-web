import { graphql, HttpResponse } from 'msw'
import type {
  ProfileDetailsFieldsFragment,
  ProfileDetailsQuery,
  ProfileDetailsQueryVariables,
} from '../graphql/generated/graphql'
import type { TestProfile } from './settingsProfiles'

/** The Profiles as the server has them. */
export interface ServedProfiles {
  managed: TestProfile[]
  selectable: TestProfile[]
}

/** Answers the Profile section. */
export function profileDetailsHandlers(state: ServedProfiles) {
  const find = (id: string) =>
    [...state.managed, ...state.selectable].find((each) => each.id === id)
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
  return [
    graphql.query<ProfileDetailsQuery, ProfileDetailsQueryVariables>(
      'ProfileDetails',
      ({ variables: { profileId } }) =>
        HttpResponse.json({ data: { profileAdministration: details(String(profileId)) } }),
    ),
  ]
}
