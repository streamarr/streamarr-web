import { graphql, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import type { ManagedProfilesQuery } from '../graphql/generated/graphql'
import { HOUSEHOLD_ID, PROFILE_ID } from './meFixture'

/**
 * What the Profile menu's counts read on every page of an account session, answered with nothing
 * to count, so that a test about something else need not serve it. A test that cares serves its
 * own, and a test that answers every other read itself serves these again.
 */
export const menuCountReads = [
  graphql.query('UnreadNotificationCount', () =>
    HttpResponse.json({ data: { unreadNotificationCount: 0 } }),
  ),
  graphql.query('PendingShareRequestCount', () =>
    HttpResponse.json({
      data: {
        householdAdministration: {
          __typename: 'HouseholdAdministration',
          pendingShareRequestCount: 0,
        },
      },
    }),
  ),
]

/** One page of the Profiles that the Account manages. */
export function managedProfilesFixture(
  profiles: {
    id: string
    name: string
    household: { id: string; name: string }
    personalProfile?: boolean
    restricted?: boolean
  }[],
  { hasNextPage = false }: { hasNextPage?: boolean } = {},
): ManagedProfilesQuery {
  return {
    me: {
      __typename: 'Me',
      managedProfiles: {
        __typename: 'ManagedProfileConnection',
        edges: profiles.map(({ id, name, household, personalProfile, restricted = false }) => ({
          node: {
            __typename: 'ManagedProfile',
            profile: {
              __typename: 'ProfileAdministration',
              id,
              name,
              personalProfile: personalProfile ?? id === PROFILE_ID,
              restricted,
              household: { __typename: 'HouseholdSummary', ...household },
            },
          },
        })),
        pageInfo: { __typename: 'PageInfo', hasNextPage, endCursor: profiles.at(-1)?.id ?? null },
      },
    },
  }
}

/** Every page of Profile settings reads whom the Account manages: only its own Profile here. */
export const managedProfilesRead = graphql.query('ManagedProfiles', () =>
  HttpResponse.json({
    data: managedProfilesFixture([
      { id: PROFILE_ID, name: 'Alex', household: { id: HOUSEHOLD_ID, name: 'Smith Family' } },
    ]),
  }),
)

export const server = setupServer(...menuCountReads, managedProfilesRead)
