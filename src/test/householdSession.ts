import { graphql, HttpResponse, http } from 'msw'
import type { MeQuery } from '../graphql/generated/graphql'
import { watchingConnection } from './continueWatchingFixtures'
import { PROFILE_REQUIRED } from './graphqlResponses'
import { serveGraphqlSocket } from './graphqlSocket'
import { HOUSEHOLD_ID, meFixture, profileFixture, type MeFixtureProfile } from './meFixture'
import { server } from './server'

export const SMITH_FAMILY = { id: HOUSEHOLD_ID, name: 'Smith Family' }
export const CABIN = { id: '55555555-5555-5555-5555-555555555555', name: 'Cabin' }

const refusal = (status: number, code: string, message: string) =>
  HttpResponse.json({ code, message }, { status })

/**
 * The session of an Account that administers Smith Family and may also watch in Cabin. The server
 * changes it as the real one does: a Household switch clears the Profile, and a page's content is
 * refused while none is selected, which `refusedReads` records.
 */
export function serveHouseholdSession({
  watchingIn = SMITH_FAMILY,
  alex = {},
  mara: aboutMara = {},
  watchingAs = 'p-alex',
  role = 'ADMIN',
  deviceBound = false,
  households = [SMITH_FAMILY, CABIN],
}: {
  watchingIn?: typeof SMITH_FAMILY
  /** What differs about Alex, the Account's own Profile, which is selected. */
  alex?: Partial<MeFixtureProfile>
  /** What differs about Mara, a Profile of Cabin. */
  mara?: Partial<MeFixtureProfile>
  /** The selected Profile: Alex, or Leo, who is available only in Smith Family. */
  watchingAs?: 'p-alex' | 'p-leo'
  role?: MeQuery['me']['householdRole']
  deviceBound?: boolean
  households?: (typeof SMITH_FAMILY)[]
} = {}) {
  const socket = serveGraphqlSocket()
  const session = {
    household: watchingIn,
    profileId: watchingAs as string | null,
    requests: [] as string[],
    refusedReads: [] as string[],
    pendingShareRequestCountReads: 0,
    socket,
  }
  const own = profileFixture({ id: 'p-alex', name: 'Alex', ...alex })
  const mara = profileFixture({ id: 'p-mara', name: 'Mara', personal: false, ...aboutMara })
  const leo = profileFixture({ id: 'p-leo', name: 'Leo', personal: false })
  const available = () => {
    if (session.household.id !== SMITH_FAMILY.id) return [mara, own]
    return watchingAs === 'p-leo' ? [own, leo] : [own]
  }
  const me = () =>
    meFixture({
      profiles: available().map((profile) => ({
        ...profile,
        selected: profile.id === session.profileId,
      })),
      usableHouseholds: households.map((household) => ({
        ...household,
        membership: household.id === SMITH_FAMILY.id,
      })),
      contextHouseholdId: session.household.id,
      contextHouseholdName: session.household.name,
      householdRole: role,
      deviceBound,
    })
  const tokens = () =>
    HttpResponse.json({
      accessTokenExpiresAt: new Date(Date.now() + 600_000).toISOString(),
      scope: session.profileId ? 'profile' : 'account',
    })
  const needsProfile = (operation: string, data: () => Record<string, unknown>) =>
    graphql.query(operation, () => {
      if (session.profileId) return HttpResponse.json({ data: data() })
      session.refusedReads.push(operation)
      return HttpResponse.json(PROFILE_REQUIRED)
    })

  server.use(
    graphql.query('Me', () => HttpResponse.json({ data: { me: me() } })),
    needsProfile('Libraries', () => ({ libraries: [] })),
    needsProfile('Home', () => ({ continueWatching: watchingConnection([]), libraries: [] })),
    graphql.query('PendingShareRequestCount', () => {
      session.pendingShareRequestCountReads += 1
      return HttpResponse.json({
        data: {
          householdAdministration: {
            __typename: 'HouseholdAdministration',
            pendingShareRequestCount: 1,
          },
        },
      })
    }),
    graphql.query('PendingShareRequests', () =>
      HttpResponse.json({
        data: {
          householdShares: {
            __typename: 'ProfileShareConnection',
            edges: [],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      }),
    ),
    graphql.query('HouseholdShareCodes', () =>
      HttpResponse.json({
        data: { householdShareCodes: { __typename: 'ShareCodeConnection', edges: [] } },
      }),
    ),
    http.post('/api/auth/select-household', async ({ request }) => {
      const { householdId } = (await request.json()) as { householdId: string }
      const household = households.find(({ id }) => id === householdId)
      session.requests.push(`select-household ${household?.name ?? householdId}`)
      if (!household) return refusal(403, 'HOUSEHOLD_ACCESS_DENIED', 'No such Household.')
      session.household = household
      session.profileId = null
      return tokens()
    }),
    http.post('/api/auth/select-profile', async ({ request }) => {
      const { profileId, pin } = (await request.json()) as { profileId: string; pin?: string }
      const profile = available().find(({ id }) => id === profileId)
      session.requests.push(`select-profile ${profile?.name ?? profileId}`)
      if (!profile) return refusal(403, 'PROFILE_ACCESS_DENIED', 'No such Profile.')
      if (profile.pinConfigured && pin !== '4242')
        return refusal(401, 'INVALID_PROFILE_PIN', 'The PIN is incorrect.')
      session.profileId = profileId
      return tokens()
    }),
  )
  return session
}
