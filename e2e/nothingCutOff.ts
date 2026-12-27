import { expect, type Locator, type Page } from '@playwright/test'

/** Checks that the page doesn't scroll sideways and that `element` holds all of its words. */
export async function expectNothingCutOff(page: Page, element: Locator) {
  const sideways = () =>
    page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
  expect(await sideways()).toBe(0)
  const overflow = await element.evaluate((node) => {
    const words = document.createRange()
    words.selectNodeContents(node)
    const text = words.getBoundingClientRect()
    const box = node.getBoundingClientRect()
    return Math.max(box.left - text.left, text.right - box.right, text.bottom - box.bottom)
  })
  expect(overflow).toBeLessThanOrEqual(0.5)
}
