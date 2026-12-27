import { useNavigate, useRouter } from '@tanstack/react-router'
import { useAuth } from '../auth/AuthProvider'
import { isSessionRefusal, refusalMessage } from '../auth/refusals'
import { backTo } from '../auth/resume'
import { AFTER_SESSION_CHANGE } from '../auth/sessionChange'
import { useSignInAgain } from '../auth/useSignInAgain'
import type { MeQuery } from '../graphql/generated/graphql'

interface SwitchOutcome {
  switched: boolean
  /** The refusal to show, or null once what comes next is open: the page, the picker or sign-in. */
  refusal: string | null
}

/**
 * Switches the Household that the person watches in, and opens `page` there. Without one, the
 * page that is open stays.
 */
export type SwitchHousehold = (householdId: string, page?: string) => Promise<SwitchOutcome>

/**
 * The switch keeps the selected Profile. Where the Profile has a PIN, or cannot be selected in
 * the other Household, that Household's picker opens first and leads to the page.
 */
export function useHouseholdSwitch(me: MeQuery['me']): SwitchHousehold {
  const { selectHousehold } = useAuth()
  const navigate = useNavigate()
  const router = useRouter()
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
            const next = backTo(page ?? router.state.location.href)
            const search = { profile: selected?.id, ...next }
            return navigate({ to: '/select-profile', search, ...AFTER_SESSION_CHANGE })
          }
          return page === undefined ? undefined : navigate({ href: page, ...AFTER_SESSION_CHANGE })
        },
      })
      return { switched: true, refusal: null }
    } catch (error) {
      if (isSessionRefusal(error)) {
        signInAgain(page)
        return { switched: false, refusal: null }
      }
      return { switched: false, refusal: refusalMessage(error, "Couldn't switch Households.") }
    }
  }
}
