import type { ProfileSharesQuery } from '../graphql/generated/graphql'

type ShareFields = ProfileSharesQuery['profileShares']['edges'][number]['node']
export type ShareNode = Omit<ShareFields, 'household'> & {
  __typename: 'ProfileShare'
  household: (NonNullable<ShareFields['household']> & { __typename: 'HouseholdSummary' }) | null
}

const CABIN = { id: '55555555-5555-5555-5555-555555555555', name: 'Cabin' }

/** A request to share a Profile with Cabin that waits for its answer. */
export function share(overrides: Partial<ShareNode> = {}): ShareNode {
  return {
    __typename: 'ProfileShare',
    id: '77777777-7777-7777-7777-777777777777',
    householdId: CABIN.id,
    status: 'PENDING',
    requiredByAccountMembership: false,
    expiresAt: null,
    endedAt: null,
    invalidationReason: null,
    requestedByReader: false,
    household: { __typename: 'HouseholdSummary', ...CABIN },
    ...overrides,
  }
}

/** A Profile's shares as the server lists them, newest first. */
export function sharesData(shares: ShareNode[] = []) {
  return {
    profileShares: {
      __typename: 'ProfileShareConnection',
      edges: shares.map((node, index) => ({
        __typename: 'ProfileShareEdge',
        cursor: node.id,
        orderKey: `m${String(index).padStart(6, '0')}`,
        node,
      })),
      pageInfo: { hasNextPage: false, endCursor: shares.at(-1)?.id ?? null },
    },
  }
}
