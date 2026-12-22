import type { Page } from '@playwright/test'

// Dark surfaces use sky. Neutral light surfaces use the deeper blue.
export const LIGHT_RING = { outline: '2px solid rgb(24, 116, 166)', offset: '2px' }
export const RING = { outline: '2px solid rgb(92, 192, 232)', offset: '2px' }

export async function ringOnActiveElement(page: Page) {
  return page.evaluate(() => {
    const active = document.activeElement as HTMLElement
    const style = getComputedStyle(active)
    return {
      name: active.textContent?.trim(),
      outline: `${style.outlineWidth} ${style.outlineStyle} ${style.outlineColor}`,
      offset: style.outlineOffset,
    }
  })
}
