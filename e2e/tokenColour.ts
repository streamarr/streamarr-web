import type { Page } from '@playwright/test'

/** The colour a design token resolves to in the page, as computed styles report it. */
export function tokenColour(page: Page, token: string) {
  return page.evaluate((name) => {
    const probe = document.createElement('span')
    probe.style.color = `var(${name})`
    document.body.append(probe)
    const colour = getComputedStyle(probe).color
    probe.remove()
    return colour
  }, token)
}
