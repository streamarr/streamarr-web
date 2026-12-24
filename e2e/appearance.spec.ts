import { expect, type Page } from '@playwright/test'
import { test } from './policyTest'
import { STUB_URL } from './ports'

test.use({ serviceWorkers: 'block' })

async function expectAppearance(page: Page, mode: 'light' | 'dark') {
  const ground = mode === 'light' ? 'rgb(243, 245, 247)' : 'rgb(10, 11, 14)'
  await expect(page.locator('html')).toHaveAttribute('data-mantine-color-scheme', mode)
  await expect(page.getByTestId('home-shell')).toHaveCSS('background-color', ground)
  await expect(page.getByRole('link', { name: 'Home', exact: true })).toHaveCSS(
    'color',
    'rgb(255, 255, 255)',
  )
}

test('system follows OS changes and both appearance overrides survive reloads', async ({
  page,
  request,
}) => {
  await request.post(`${STUB_URL}/__test/mode`, { data: { mode: 'renewable' } })
  await request.post(`${STUB_URL}/api/auth/refresh`)
  await page.emulateMedia({ colorScheme: 'light' })
  await page.goto('/')
  await expectAppearance(page, 'light')
  const menu = page.getByRole('button', { name: /Profile menu/ })
  await menu.click()
  const system = page.getByRole('radio', { name: 'System' })
  await expect(system).toBeChecked()
  await page.emulateMedia({ colorScheme: 'dark' })
  await expectAppearance(page, 'dark')
  await page.getByRole('radio', { name: 'Light' }).check()
  await expectAppearance(page, 'light')
  await page.reload()
  await expectAppearance(page, 'light')
  await menu.click()
  await expect(page.getByRole('radio', { name: 'Light' })).toBeChecked()
  await page.emulateMedia({ colorScheme: 'light' })
  await page.getByRole('radio', { name: 'Dark' }).check()
  await expectAppearance(page, 'dark')
  await page.reload()
  await expectAppearance(page, 'dark')
  await menu.click()
  await system.check()
  await expectAppearance(page, 'light')
  await page.emulateMedia({ colorScheme: 'dark' })
  await expectAppearance(page, 'dark')
})

test('a light sign-in screen keeps the selected button label white', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' })
  await page.goto('/login')
  const button = page.getByRole('button', { name: /sign in/i })
  await expect(page.getByRole('heading', { name: /sign in/i })).toHaveCSS(
    'color',
    'rgba(12, 16, 22, 0.9)',
  )
  await expect(button).toHaveCSS('color', 'rgb(255, 255, 255)')
})
