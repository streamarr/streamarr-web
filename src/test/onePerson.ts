import { graphql, http, HttpResponse } from 'msw'
import { watchingConnection } from './continueWatchingFixtures'
import { HOUSEHOLD_ID, meFixture, profileFixture, type MeFixtureProfile } from './meFixture'
import { menuCountReads, server } from './server'

/**
 * A server that knows one person, and answers for their sign-in as a test sets it. Without a
 * selected Profile their pages open no live connection.
 */
export function serveOnePerson({
  profileSelected = false,
  otherProfiles = [],
  otherHousehold,
}: {
  profileSelected?: boolean
  otherProfiles?: MeFixtureProfile[]
  /** The name of a second Household that they may watch in. */
  otherHousehold?: string
} = {}) {
  const signedIn = {
    as: 'Sam',
    state: 'valid' as 'valid' | 'expired' | 'ended' | 'unreachable',
    /** How often a page asked who is signed in. */
    calls: 0,
    /** The operations refused because the session had ended, in turn. */
    refused: [] as string[],
  }
  const usableHouseholds = [{ id: HOUSEHOLD_ID, name: 'Smith Family', membership: true }]
  if (otherHousehold)
    usableHouseholds.push({ id: 'household-2', name: otherHousehold, membership: false })
  const me = () => ({
    ...meFixture({
      usableHouseholds,
      profiles: [profileFixture({ selected: profileSelected }), ...otherProfiles],
    }),
    displayName: signedIn.as,
  })
  server.use(
    http.post('/graphql', async ({ request }) => {
      const { operationName } = (await request.clone().json()) as { operationName: string }
      if (operationName === 'Me') signedIn.calls += 1
      if (signedIn.state === 'unreachable') return HttpResponse.error()
      if (signedIn.state === 'expired')
        return HttpResponse.json({ code: 'EXPIRED_TOKEN' }, { status: 401 })
      if (signedIn.state === 'ended') {
        signedIn.refused.push(operationName)
        return sessionEnded()
      }
      return undefined
    }),
    http.post('/api/auth/login', () => {
      signedIn.state = 'valid'
      return HttpResponse.json({ accessTokenExpiresAt: '2030-01-01T00:00:00Z', scope: 'account' })
    }),
    graphql.query('Me', () => HttpResponse.json({ data: { me: me() } })),
    graphql.query('Libraries', () => HttpResponse.json({ data: { libraries: [] } })),
    graphql.query('Home', () =>
      HttpResponse.json({ data: { continueWatching: watchingConnection([]), libraries: [] } }),
    ),
    graphql.query('ProfileShares', () =>
      HttpResponse.json({
        data: {
          profileShares: {
            __typename: 'ProfileShareConnection',
            edges: [],
            pageInfo: { endCursor: null, hasNextPage: false },
          },
        },
      }),
    ),
    graphql.mutation('CreatePlaybackSession', () =>
      HttpResponse.json({
        data: {
          createPlaybackSession: {
            playbackSession: null,
            userErrors: [
              { __typename: 'TranscodeCapacityUnavailableError', message: 'Every slot is busy.' },
            ],
          },
        },
      }),
    ),
    ...menuCountReads,
  )
  return signedIn
}

/** The server's refusal of a request whose session has ended. */
export function sessionEnded() {
  return HttpResponse.json({ code: 'AUTHENTICATION_REQUIRED' }, { status: 401 })
}
