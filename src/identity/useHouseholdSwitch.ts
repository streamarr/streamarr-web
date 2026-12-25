import { useNavigate } from '@tanstack/react-router'
import { useAuth } from '../auth/AuthProvider'
import { isSessionRefusal, refusalMessage } from '../auth/refusals'
import { useSignInAgain } from '../auth/useSignInAgain'
import type { MeQuery } from '../graphql/generated/graphql'

/**
 * Switches the Household that the person watches in, and opens `page` there when one is given.
 * Resolves to the refusal to show, or to null once what comes next is open.
 */
export type SwitchHousehold = (householdId: string, page?: string) => Promise<string | null>

/**
 * The switch keeps the selected Profile. Where the Profile has a PIN, or cannot be selected in
 * the other Household, that Household's picker opens first and leads to the page.
 */
export function useHouseholdSwitch(me: MeQuery['me']): SwitchHousehold {
  const { selectHousehold } = useAuth()
  const navigate = useNavigate()
  const signInAgain = useSignInAgain()
  const selected = me.selectableProfiles.edges
    .map((edge) => edge.node)
    .find((profile) => profile.selected)

  return async (householdId, page) => {
    try {
      await selectHousehold(householdId, {
        profileId: selected?.pinConfigured ? undefined : selected?.id,
        openNext: ({ profileSelected }) => {
          if (!profileSelected) {
            const search = { profile: selected?.id, redirect: page }
            return navigate({ to: '/select-profile', search })
          }
          return page === undefined ? undefined : navigate({ href: page })
        },
      })
      return null
    } catch (error) {
      if (isSessionRefusal(error)) {
        signInAgain(page)
        return null
      }
      return refusalMessage(error, "Couldn't switch Households.")
    }
  }
}
