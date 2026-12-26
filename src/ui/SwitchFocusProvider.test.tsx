import { screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { CABIN, serveHouseholdSession } from '../test/householdSession'
import { renderAppAt } from '../test/render'

describe('Focus after a Profile switch', () => {
  it('shouldGoBackToTheProfileMenuWhenThePersonSwitchesProfiles', async () => {
    const session = serveHouseholdSession({ watchingIn: CABIN })
    const { user } = renderAppAt('/')
    await user.click(await screen.findByRole('button', { name: /^Profile menu \(Alex\)/ }))

    await user.click(
      within(screen.getByTestId('profile-menu')).getByRole('button', { name: 'Mara' }),
    )

    await waitFor(() => expect(session.profileId).toBe('p-mara'))
    const chosen = await screen.findByRole('button', { name: /^Profile menu \(Mara\)/ })
    await waitFor(() => expect(chosen).toHaveFocus())
  })
})
