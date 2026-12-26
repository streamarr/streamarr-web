import { useState } from 'react'
import type { MeQuery } from '../graphql/generated/graphql'
import { useHouseholdSwitch } from './useHouseholdSwitch'

/**
 * The way back to the Household that the Account is a member of, for a page that opens only while
 * the person watches there. `open` resolves to whether the switch was made; `refusal` says why not.
 */
export function useSwitchHome(me: MeQuery['me']) {
  const switchHousehold = useHouseholdSwitch(me)
  const [switching, setSwitching] = useState(false)
  const [refusal, setRefusal] = useState<string | null>(null)

  async function open(page: string): Promise<boolean> {
    if (switching) return false
    setSwitching(true)
    setRefusal(null)
    const outcome = await switchHousehold(me.household.id, page)
    setSwitching(false)
    setRefusal(outcome.refusal)
    return outcome.switched
  }

  return { open, switching, refusal }
}
