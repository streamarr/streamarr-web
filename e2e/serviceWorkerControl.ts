import { expect, type Page } from '@playwright/test'

export async function expectServiceWorkerControl(page: Page) {
  await expect
    .poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null), {
      message: 'service worker never took control',
    })
    .toBe(true)
}

export async function navigateUnderServiceWorkerControl(page: Page) {
  // The guard may bounce the uncontrolled first load to /login (its probe races clients.claim()),
  // so navigate again once the worker controls the page.
  await page.goto('/')
  await expectServiceWorkerControl(page)
  await page.goto('/')
}
