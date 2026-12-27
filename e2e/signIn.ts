import { expect, type Page, type Response } from '@playwright/test'

/** Signs in on the open sign-in page, and returns the server's answer. */
export async function signIn(page: Page): Promise<Response> {
  await page.getByLabel(/^email/i).fill('owner@example.com')
  await page.getByLabel(/^password/i).fill('Example password')
  const answer = page.waitForResponse('**/api/auth/login')
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  return answer
}

/** Signs out in the Profile menu, and waits until the server has ended the session. */
export async function signOut(page: Page) {
  await page.getByRole('button', { name: /profile menu/i }).click()
  const revoked = page.waitForResponse('**/api/auth/refresh/revoke')
  await page.getByRole('button', { name: 'Sign out' }).click()
  await revoked
  await expect(page).toHaveURL('/login')
}
