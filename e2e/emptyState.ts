import { expect, type Locator } from '@playwright/test'
import { tokenColour } from './tokenColour'

/**
 * Checks that a list with nothing in it says so under a glyph, both in the middle of `section`, or
 * of a panel of their own when the page holds nothing else.
 */
export async function expectEmptyState(sentence: Locator, section?: Locator) {
  const state = sentence.locator('..')
  const icon = state.locator('svg')
  await expect(sentence).toBeVisible()
  await expect(icon).toBeVisible()
  const boxes = [section ?? state, icon, sentence]
  const [area, glyph, words] = await Promise.all(boxes.map((part) => part.boundingBox()))
  expect(glyph!.width).toBe(32)
  expect(glyph!.y + glyph!.height).toBeLessThan(words!.y)
  const middle = area!.x + area!.width / 2
  expect(glyph!.x + glyph!.width / 2).toBeCloseTo(middle, 0)
  expect(words!.x + words!.width / 2).toBeCloseTo(middle, 0)
  await expect(sentence).toHaveCSS('text-align', 'center')
  if (section) return

  expect(area!.height).toBeGreaterThanOrEqual(200)
  const wash = await tokenColour(sentence.page(), '--surface-wash')
  await expect(state).toHaveCSS('background-color', wash)
}
