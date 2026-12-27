import type { MeQuery } from '../graphql/generated/graphql'

type Me = MeQuery['me']

/**
 * Whether the Account administers its Household in this session, wherever it is watching: a
 * HouseholdAdmin, and never a session bound to a TV.
 */
export function administersHousehold(
  me: Pick<Me, 'householdRole' | 'deviceBound'> | null | undefined,
): boolean {
  return me?.householdRole === 'ADMIN' && me.deviceBound === false
}

/**
 * Whether the Household's settings open now: to its admin, while they watch there. This controls
 * presentation only; the server rechecks each operation.
 */
export function canManageHousehold(
  me:
    Pick<Me, 'householdRole' | 'deviceBound' | 'household' | 'contextHousehold'> | null | undefined,
): boolean {
  return administersHousehold(me) && me?.contextHousehold.id === me?.household.id
}
