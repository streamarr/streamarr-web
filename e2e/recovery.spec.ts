import { expect, test, type PlaywrightTestArgs } from '@playwright/test'
import { STUB_URL } from './ports'

test.use({ serviceWorkers: 'block', trace: 'off', screenshot: 'off' })

for (const offline of [true, false]) {
  const method = offline ? 'offline recovery' : 'a server admin reset'
  test(`the browser returns to ordinary sign-in with a scoped cookie after ${method}`, async ({
    page,
    request,
  }) => {
    await recoverAndSignIn({ page, request, offline })
  })
}

test.describe('With service worker control', () => {
  test.use({ serviceWorkers: 'allow' })

  test('the scoped cookie reaches ordinary sign-in after offline recovery', async ({
    page,
    request,
  }) => {
    await recoverAndSignIn({ page, request, offline: true, worker: true })
  })
})

async function recoverAndSignIn({
  page,
  request,
  offline,
  worker = false,
}: Pick<PlaywrightTestArgs, 'page' | 'request'> & { offline: boolean; worker?: boolean }) {
  await request.post(`${STUB_URL}/__test/mode`, { data: { mode: 'renewable' } })
  const endpoint = offline ? 'recovery-code' : 'password-reset'
  await page.context().route(`**/api/auth/${endpoint}/redeem`, (route) =>
    route.fulfill({
      headers: {
        'Set-Cookie': 'example=verified; Path=/api/auth/login; HttpOnly; Secure; SameSite=Strict',
      },
      json: offline ? { recoveryCode: 'Example only' } : {},
    }),
  )
  await page.context().route('**/api/auth/login', async (route) => {
    const cookie = await route.request().headerValue('cookie')
    if (!cookie?.includes('example=verified') || (worker && !route.request().serviceWorker())) {
      return route.fulfill({ status: 429, json: { code: 'TOO_MANY_ATTEMPTS' } })
    }
    await request.post(`${STUB_URL}/api/auth/refresh`)
    await route.fulfill({
      json: { scope: 'profile', accessTokenExpiresAt: '2099-01-01T00:00:00Z' },
    })
  })

  await page.goto('/login')
  if (worker) {
    await page.evaluate(async () => {
      if (navigator.serviceWorker.controller) return
      await new Promise<void>((resolve) =>
        navigator.serviceWorker.addEventListener('controllerchange', () => resolve(), {
          once: true,
        }),
      )
    })
  }
  const choice = offline ? /saved recovery code/i : /reset code from a server admin/i
  await page.getByRole('link', { name: choice }).press('Enter')
  await page.getByLabel(/^(offline recovery|reset) code/i).fill('Example only')
  await page.getByLabel(/^new password/i).fill('Example password')
  await page.getByLabel(/^confirm password/i).fill('Example password')
  await page.keyboard.press('Enter')

  if (offline) {
    await expect(page.getByRole('textbox', { name: 'Offline recovery code' })).toBeFocused()
    await page.keyboard.press('Tab')
    await page.keyboard.press('Space')
    await page.keyboard.press('Tab')
    await page.keyboard.press('Enter')
  }
  await expect(page.getByRole('link', { name: 'Sign in' })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL('/login')
  await page.getByLabel(/^email/i).fill('owner@example.com')
  await page.getByLabel(/^password/i).fill('Example password')
  await page.keyboard.press('Enter')

  await expect(page.getByText('Nothing to watch yet.')).toBeVisible()
}

test('the whole recovery code is selectable on a narrow screen during setup and replacement', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 360, height: 740 })
  await request.post(`${STUB_URL}/__test/mode`, { data: { mode: 'renewable' } })
  const recoveryCode = 'example'.repeat(12)
  await page.route('**/api/auth/status', (route) =>
    route.fulfill({ json: { setupComplete: false } }),
  )
  await page.route('**/api/auth/setup', async (route) => {
    await request.post(`${STUB_URL}/api/auth/refresh`)
    await route.fulfill({
      status: 201,
      json: { recoveryCode, scope: 'profile', accessTokenExpiresAt: '2099-01-01T00:00:00Z' },
    })
  })
  await page.route('**/api/auth/recovery-code', (route) =>
    route.fulfill({ json: { recoveryCode } }),
  )
  await page.goto('/setup-server')
  await page.getByLabel(/^email/i).fill('owner@example.com')
  await page.getByLabel(/^display name/i).fill('Owner')
  await page.getByLabel(/^password/i).fill('Example password')
  await page.getByLabel(/^household name/i).fill('Home')
  await page.getByLabel(/^profile name/i).fill('Alex')
  await page.getByRole('button', { name: 'Create account' }).click()

  const code = page.getByRole('textbox', { name: 'Offline recovery code' })
  async function expectSelectableCode() {
    await expect(code).toBeFocused()
    const visible = await code.evaluate(
      (element: HTMLTextAreaElement) =>
        element.scrollWidth <= element.clientWidth &&
        element.scrollHeight <= element.clientHeight &&
        element.selectionStart === 0 &&
        element.selectionEnd === element.value.length &&
        element.value.length > 0,
    )
    expect(visible).toBe(true)
  }
  await expectSelectableCode()
  await page.getByRole('checkbox').check()
  await page.getByRole('button', { name: 'Continue' }).click()
  await page.getByRole('button', { name: /Profile menu/i }).click()
  await page.getByRole('button', { name: 'Account settings' }).click()
  await page.getByLabel(/^current password/i).fill('Example password')
  await page.getByRole('button', { name: 'Generate new code' }).click()
  await expectSelectableCode()
})
