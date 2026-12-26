import { expect, test } from '@playwright/test'
import type { MeQuery } from '../src/graphql/generated/graphql'
import { STUB_URL } from './ports'

test.use({ serviceWorkers: 'block', viewport: { width: 320, height: 700 } })

test('a long Household name stays whole in the picker of a linked Device on a small phone', async ({
  page,
  request,
}) => {
  // Without a space, the name can only break inside the word.
  const cabin = { __typename: 'HouseholdSummary', id: 'household-2', name: 'W'.repeat(40) }
  await request.post(`${STUB_URL}/__test/mode`, { data: { mode: 'renewable' } })
  await request.post(`${STUB_URL}/api/auth/refresh`)
  await page.route('**/graphql', async (route) => {
    const { operationName } = route.request().postDataJSON() as { operationName: string }
    if (operationName !== 'Me') return route.fallback()
    const { data } = (await (await route.fetch()).json()) as { data: MeQuery }
    const { usableHouseholds } = data.me
    const [own] = usableHouseholds.edges
    const visited = { ...own, node: { ...own.node, membership: false, household: cabin } }
    const me = {
      ...data.me,
      deviceBound: true,
      contextHousehold: cabin,
      usableHouseholds: { ...usableHouseholds, edges: [own, visited] },
    }
    return route.fulfill({ json: { data: { me } } })
  })

  await page.goto('/select-profile')

  const name = page.getByText(cabin.name)
  await expect(name).toBeVisible()
  expect(await name.evaluate((node) => node.scrollWidth - node.clientWidth)).toBe(0)
})
