import { expect, type Locator, type Page } from '@playwright/test'
import { paintedText, textContrast } from './contrast'

// Every labelled action takes radius.md on every client (streamarr-ux components.yaml, ActionButton).
export async function actionButtonRadius(page: Page) {
  return page.evaluate(() =>
    getComputedStyle(document.documentElement).getPropertyValue('--radius-md').trim(),
  )
}

export async function cornerRadii(actions: Locator[]) {
  return Promise.all(
    actions.map((action) =>
      action.evaluate((element) => getComputedStyle(element).borderTopLeftRadius),
    ),
  )
}

/** Title colors whose words reach only just 4.5:1 on the accent, which is all the server promises. */
export const BARELY_READABLE = [
  { accent: '#777380', onAccent: '#fcfcfc' },
  { accent: '#ee0703', onAccent: '#130100' },
]

/** Hovers a main button: its fill moves toward its words or away from them, and they stay readable. */
export async function expectHoverMovesTheFill(
  button: Locator,
  direction: 'toward its words' | 'away from its words',
) {
  await button.page().mouse.move(0, 0)
  const atRest = textContrast(await paintedText(button))
  await button.hover()
  const hovered = textContrast(await paintedText(button))

  const [less, more] = direction === 'toward its words' ? [hovered, atRest] : [atRest, hovered]
  expect(more, `moves ${direction}`).toBeGreaterThan(less)
  expect(hovered, 'contrast while hovered').toBeGreaterThanOrEqual(4.5)
}
