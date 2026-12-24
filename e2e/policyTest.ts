import { expect, test as base } from '@playwright/test'

// Keep violations across navigations. A blocked URL can carry a playback token, so record only
// the directive. The inline-script rejection test deliberately triggers a violation and uses base.
export const test = base.extend({
  page: async ({ page }, use) => {
    const violations: string[] = []
    const prefix = 'Blocked by CSP: '
    page.on('console', (message) => {
      if (message.text().startsWith(prefix)) violations.push(message.text().slice(prefix.length))
    })
    await page.addInitScript((marker) => {
      document.addEventListener('securitypolicyviolation', (event) => {
        console.error(marker + event.effectiveDirective)
      })
    }, prefix)
    await use(page)
    expect(violations, 'The page blocked resources under its Content Security Policy').toEqual([])
  },
})
