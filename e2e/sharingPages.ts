import type { APIRequestContext, Page, Route } from '@playwright/test'
import { STUB_URL } from './ports'

// The sharing pages as an admin of Smith Family sees them, whose own Profile is Alex. The stub
// answers Me; each page's lists come from `answers`, by operation name.

const DAY = 24 * 60 * 60 * 1000
const inDays = (days: number) => new Date(Date.now() + days * DAY).toISOString()

type Data = Record<string, unknown>
type Answer = Data | ((variables: Data) => Data)

export const SHARE_CODE = 'BCDF-GHJK'

function sharedProfile(id: string, name: string, overrides: object = {}) {
  return {
    __typename: 'ProfileSummary',
    id,
    name,
    picture: null,
    kind: 'ADULT',
    personalProfile: false,
    restricted: false,
    ...overrides,
  }
}

function connection<Node extends { id: string }>(typename: string, nodes: Node[]) {
  return {
    __typename: typename,
    edges: nodes.map((node, index) => ({
      __typename: typename.replace(/Connection$/, 'Edge'),
      cursor: node.id,
      orderKey: String(index).padStart(6, '0'),
      node,
    })),
    pageInfo: { hasNextPage: false, endCursor: nodes.at(-1)?.id ?? null },
  }
}

function shareRequest({
  id,
  name,
  requestedBy,
  overrides = {},
}: {
  id: string
  name: string
  requestedBy: string
  overrides?: object
}) {
  return {
    __typename: 'ProfileShare',
    id,
    profileId: `profile-${id}`,
    householdId: 'household-1',
    status: 'PENDING',
    expiresAt: inDays(7),
    profile: sharedProfile(`profile-${id}`, name),
    requestedByDisplayName: requestedBy,
    visitingProfile: true,
    ...overrides,
  }
}

export const THREE_SHARE_REQUESTS = {
  householdShares: connection('ProfileShareConnection', [
    shareRequest({
      id: 'mara',
      name: 'Mara',
      requestedBy: 'Sam',
      overrides: {
        profile: sharedProfile('profile-mara', 'Mara', { personalProfile: true }),
      },
    }),
    shareRequest({
      id: 'leo',
      name: 'Leo',
      requestedBy: 'Mara',
      overrides: {
        expiresAt: inDays(3),
        profile: sharedProfile('profile-leo', 'Leo', { kind: 'KID', restricted: true }),
      },
    }),
    shareRequest({
      id: 'alex',
      name: 'Alex',
      requestedBy: 'Leo',
      overrides: { expiresAt: inDays(1) },
    }),
  ]),
}

const NO_HOUSEHOLD_SHARES = { householdShares: connection('ProfileShareConnection', []) }

function shareCode(id: string, issuedBy: string | null, daysLeft: number) {
  return {
    __typename: 'ShareCode',
    id,
    householdId: 'household-1',
    status: 'LIVE',
    issuedAt: new Date(Date.now() - (7 - daysLeft) * DAY).toISOString(),
    expiresAt: inDays(daysLeft),
    issuedByDisplayName: issuedBy,
  }
}

const NO_CODES = { householdShareCodes: connection('ShareCodeConnection', []) }

export const THREE_CODES = {
  householdShareCodes: connection('ShareCodeConnection', [
    shareCode('code-1', 'Sam', 7),
    shareCode('code-2', 'Mara', 4),
    shareCode('code-3', null, 1),
  ]),
}

export const ISSUED = {
  issueShareCode: {
    __typename: 'IssueShareCodePayload',
    issued: {
      __typename: 'IssuedShareCode',
      code: SHARE_CODE,
      shareCode: shareCode('code-new', 'Sam', 7),
    },
    userErrors: [],
  },
}

/** Lists the new live code after a successful issue, as the server does. */
export function codeIssueAnswers() {
  let issued = false
  return {
    HouseholdShareCodes: () => ({
      householdShareCodes: connection(
        'ShareCodeConnection',
        issued ? [ISSUED.issueShareCode.issued.shareCode] : [],
      ),
    }),
    IssuedShareCodeStatus: { shareCode: ISSUED.issueShareCode.issued.shareCode },
    IssueShareCode: () => {
      issued = true
      return ISSUED
    },
  }
}

function visitingProfileShare({
  id,
  name,
  requestedBy,
  overrides = {},
}: {
  id: string
  name: string
  requestedBy: string
  overrides?: object
}) {
  return {
    __typename: 'ProfileShare',
    id,
    profileId: `profile-${id}`,
    householdId: 'household-1',
    status: 'ACTIVE',
    requiredByAccountMembership: false,
    profile: sharedProfile(`profile-${id}`, name),
    requestedByDisplayName: requestedBy,
    visitingProfile: true,
    ...overrides,
  }
}

export const SHARED_WITH_US = {
  householdShares: connection('ProfileShareConnection', [
    visitingProfileShare({
      id: 'mara',
      name: 'Mara',
      requestedBy: 'Sam',
      overrides: {
        profile: sharedProfile('profile-mara', 'Mara', { personalProfile: true }),
      },
    }),
    visitingProfileShare({
      id: 'leo',
      name: 'Leo',
      requestedBy: 'Mara',
      overrides: {
        profile: sharedProfile('profile-leo', 'Leo', { kind: 'KID', restricted: true }),
      },
    }),
  ]),
}

/** A Profile shared with us by an Account's membership, which no admin can stop. */
export const SHARED_BY_MEMBERSHIP = {
  householdShares: connection('ProfileShareConnection', [
    visitingProfileShare({
      id: 'mara',
      name: 'Mara',
      requestedBy: 'Sam',
      overrides: { requiredByAccountMembership: true },
    }),
  ]),
}

export const VISITOR_TVS = {
  householdDevices: connection('DeviceRegistrationConnection', [
    {
      __typename: 'DeviceRegistrationDetails',
      id: 'tv-1',
      householdId: 'household-1',
      displayName: 'Living room TV',
      authorizingAccountDisplayName: 'Mara',
      status: 'ACTIVE',
      pairedAt: new Date(Date.now() - 2 * DAY).toISOString(),
    },
  ]),
}

function profileShare({
  id,
  household,
  status,
  overrides = {},
}: {
  id: string
  household: string
  status: string
  overrides?: object
}) {
  return {
    __typename: 'ProfileShare',
    id,
    householdId: `household-${id}`,
    status,
    requiredByAccountMembership: false,
    expiresAt: status === 'PENDING' ? inDays(6) : null,
    endedAt: null,
    invalidationReason: null,
    requestedByReader: false,
    household: { __typename: 'HouseholdSummary', id: `household-${id}`, name: household },
    ...overrides,
  }
}

/** Alex's Profile is shared with Cabin, and a request to share it with Lake House is pending. */
export function alexsShares(variables: Record<string, unknown>) {
  const statuses = [variables.statuses].flat()
  const shares = [
    profileShare({ id: 'cabin', household: 'Cabin', status: 'ACTIVE' }),
    profileShare({ id: 'lake-house', household: 'Lake House', status: 'PENDING' }),
  ].filter((share) => statuses.includes(share.status))
  return { profileShares: connection('ProfileShareConnection', shares) }
}

/** A request to a Household whose name has no place to break, as the server allows. */
export const LONG_NAMED_REQUEST = {
  profileShares: connection('ProfileShareConnection', [
    profileShare({ id: 'long', household: 'W'.repeat(40), status: 'PENDING' }),
  ]),
}

/** Alex's Profile shared with two Households, with no request pending. */
export const TWO_ACTIVE_SHARES = {
  profileShares: connection('ProfileShareConnection', [
    profileShare({ id: 'cabin', household: 'Cabin', status: 'ACTIVE' }),
    profileShare({ id: 'lake-house', household: 'Lake House', status: 'ACTIVE' }),
  ]),
}

/** A Household and a Profile that share nothing and wait for nothing. */
export const NOTHING_SHARED = {
  PendingShareRequests: NO_HOUSEHOLD_SHARES,
  SharedWithHousehold: NO_HOUSEHOLD_SHARES,
  VisitorDevices: { householdDevices: connection('DeviceRegistrationConnection', []) },
  HouseholdShareCodes: NO_CODES,
  ProfileShares: { profileShares: connection('ProfileShareConnection', []) },
}

export const CODE_FOUND = {
  lookUpShareCode: { __typename: 'LookUpShareCodePayload', householdName: 'Cabin', userErrors: [] },
}

export const CODE_REFUSED = {
  lookUpShareCode: {
    __typename: 'LookUpShareCodePayload',
    householdName: null,
    userErrors: [
      {
        __typename: 'ShareCodeRefusedError',
        message: 'This share code does not work. Ask the Household for a new one.',
      },
    ],
  },
}

export const BOTH_WARNINGS = {
  profileSharePreview: {
    __typename: 'ProfileSharePreview',
    wouldLock: true,
    nameConflict: true,
  },
}

/**
 * Signs in to the stub and answers the sharing pages' questions from `answers`. `alterMe` changes
 * the JSON text of the Account that the pages read.
 */
export async function serveSharingPages(
  page: Page,
  request: APIRequestContext,
  answers: Record<string, Answer>,
  alterMe = (me: string) => me,
) {
  // Asked of the stub once: a page that asks again as its test ends would leave that request open.
  const account = new Map<string, Promise<object>>()
  await request.post(`${STUB_URL}/__test/mode`, { data: { mode: 'renewable' } })
  await request.post(`${STUB_URL}/api/auth/refresh`)
  await page.route('**/graphql', async (route) => {
    const { operationName, variables } = route.request().postDataJSON() as {
      operationName?: string
      variables?: Record<string, unknown>
    }
    if (operationName === 'Me' || operationName === 'ManagedProfiles') {
      const known = account.get(operationName) ?? smithFamily(route, alterMe)
      account.set(operationName, known)
      return route.fulfill({ json: await known })
    }
    const answer = operationName === undefined ? undefined : answers[operationName]
    if (answer === undefined) return route.fallback()
    const data = typeof answer === 'function' ? answer(variables ?? {}) : answer
    return route.fulfill({ json: { data } })
  })
}

// The stub's Account, renamed: an admin of Smith Family whose own Profile is Alex.
async function smithFamily(route: Route, alterMe: (me: string) => string) {
  const answer = (await (await route.fetch()).json()) as { data: object }
  const text = JSON.stringify(answer)
    .replaceAll('Dev Household', 'Smith Family')
    .replaceAll('Dev Admin', 'Sam')
    .replaceAll('"Dev"', '"Alex"')
  return JSON.parse(alterMe(text)) as object
}
