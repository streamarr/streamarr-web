import { expect, test, type Page, type Route } from '@playwright/test'
import { paintedText, textContrast } from './contrast'
import { expectNothingCutOff } from './nothingCutOff'
import {
  ALEX_MANAGES,
  invitationTo,
  KIM_MANAGES,
  LINK_PATH,
  PASSWORD,
  serveManagers,
} from './profileManagers'
import { ALEX, ROBIN, serveSettingsProfiles } from './settingsProfiles'

test.use({ serviceWorkers: 'block' })

const DETAILS = '/settings/profile/details'
const row = (page: Page, name: string) => page.getByRole('region', { name, exact: true })
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const heading = (page: Page, name: string) => page.getByRole('heading', { level: 1, name })
const TO_ALEX = invitationTo('alex@streamarr.test', {
  inviterAccountId: KIM_MANAGES.accountId,
  inviterDisplayName: 'Kim',
  addressedToReader: true,
})

test('the keyboard alone invites a manager and cancels the invitation', async ({
  page,
  request,
}) => {
  await serveManagers(page, await serveSettingsProfiles(page, request))
  await page.goto(`${DETAILS}?profile=${ROBIN.id}`)
  await button(page, 'Invite a manager').focus()

  await page.keyboard.press('Enter')
  await page.keyboard.type('jo@example.com')
  await page.keyboard.press('Enter')
  await expect(page.getByText('If jo@example.com belongs to an Account')).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(button(page, 'Copy link')).toBeFocused()
  await page.keyboard.press('Tab')
  await page.keyboard.press('Enter')
  await expect(button(page, 'Invite a manager')).toBeFocused()

  await button(page, 'Cancel invitation to jo@example.com').focus()
  await page.keyboard.press('Enter')
  const question = page.getByRole('dialog', { name: 'Cancel your invitation to jo@example.com?' })
  await expect(question.getByRole('button', { name: 'Go back' })).toBeFocused()
  await page.keyboard.press('Tab')
  await page.keyboard.press('Enter')
  await expect(page.getByText('You canceled your invitation to jo@example.com.')).toBeVisible()
  await expect(page.getByText('jo@example.com', { exact: true })).toBeHidden()
  await expect(heading(page, 'Robin')).toBeFocused()
})

test('two people who manage a Profile see what the other one changes', async ({
  page,
  request,
  browser,
}) => {
  const robin = `${DETAILS}?profile=${ROBIN.id}`
  const state = await serveManagers(page, await serveSettingsProfiles(page, request), {
    managers: [ALEX_MANAGES, KIM_MANAGES],
    invitations: [invitationTo('lee@example.com')],
  })
  const other = await browser.newContext({ serviceWorkers: 'block' })
  const kim = await other.newPage()
  const kims = await serveSettingsProfiles(kim, request, {
    managed: [ROBIN],
    watching: ROBIN,
    account: { ...KIM_MANAGES, email: 'kim@streamarr.test' },
  })
  await serveManagers(kim, kims, { together: state, reader: KIM_MANAGES })
  await Promise.all([page.goto(robin), kim.goto(robin)])
  const cards = row(page, 'Managers').getByRole('listitem')
  await expect(cards).toHaveCount(3)
  await expect(row(kim, 'Managers').getByRole('listitem')).toHaveCount(3)
  await expect(page.getByText("Kim also manages Robin's Profile.")).toBeVisible()

  // What one person is typing stays as it is while the other one invites somebody.
  await button(page, 'Invite a manager').click()
  await page.keyboard.type('max@exam')
  await button(kim, 'Invite a manager').click()
  await kim.keyboard.type('jo@example.com')
  await kim.keyboard.press('Enter')
  await expect(cards.nth(2)).toContainText('jo@example.com')
  await expect(cards.nth(2)).toContainText('Kim invited this person')
  await page.keyboard.type('ple.com')
  await expect(page.getByLabel('Email of the person to invite')).toHaveValue('max@example.com')
  await page.keyboard.press('Enter')
  await expect(button(page, 'Copy link')).toBeVisible()
  await expect(row(kim, 'Managers').getByRole('listitem').nth(2)).toContainText('max@example.com')

  // The button that has focus leaves with its row, and the link stops working.
  await button(page, 'Cancel invitation to max@example.com').focus()
  state.decline('invitation-to-max@example.com')
  await expect(page.getByText(/^This invitation to max@example.com no longer waits/)).toBeFocused()
  await expect(button(page, 'Copy link')).toBeHidden()
  await button(page, 'Done').click()
  await button(page, 'Cancel invitation to lee@example.com').focus()
  state.decline('invitation-to-lee@example.com')
  await expect(heading(page, 'Robin')).toBeFocused()
  await expect(cards).toHaveCount(3)

  // Kim's invitation goes with Kim, and nobody else is in the way of the deletion.
  await button(kim, "Stop managing Robin's Profile").click()
  await button(kim, 'Stop managing').click()
  await expect(kim.getByText('You no longer manage Robin.')).toBeVisible()
  await expect(cards).toHaveCount(1)
  await expect(cards).toContainText('Alex')
  await expect(button(page, "Delete Robin's Profile")).toBeVisible()
  await other.close()
})

test('the keyboard alone deletes a Profile with the password of the Account', async ({
  page,
  request,
}) => {
  await serveManagers(page, await serveSettingsProfiles(page, request))
  await page.goto(`${DETAILS}?profile=${ROBIN.id}`)
  await button(page, "Delete Robin's Profile").focus()

  await page.keyboard.press('Enter')
  await expect(page.getByLabel('Password of your Account')).toBeFocused()
  await page.keyboard.type('wrong')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('alert')).toHaveText("That isn't the password of your Account.")
  await expect(page.getByLabel('Password of your Account')).toBeFocused()
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.type(PASSWORD)
  await page.keyboard.press('Enter')

  await expect(page.getByText("You deleted Robin's Profile.")).toBeVisible()
  await expect(heading(page, 'Alex')).toBeFocused()
})

test('the link opens the invitation without its code, and the keyboard accepts it', async ({
  page,
  request,
}) => {
  const profiles = await serveSettingsProfiles(page, request, { managed: [ALEX] })
  const state = await serveManagers(page, profiles, { invitations: [TO_ALEX] })
  await page.goto(LINK_PATH)
  await expect(page.getByText("Kim invited you to manage Robin's Profile.")).toBeVisible()
  await expect(page).toHaveURL(`/manager-invitation?invitation=${encodeURIComponent(TO_ALEX.id)}`)
  await expect(page.getByRole('status')).toHaveCount(0)
  // Each lookup counts as an attempt, also the second one that React's Strict Mode would cause.
  expect(state.lookUps).toBe(1)

  // Accept gives up its focus while it waits, and takes it back when the answer is lost.
  let loseDecline: () => void = () => {}
  const declineLost = new Promise<void>((resolve) => (loseDecline = resolve))
  const loseTheAnswer = async (route: Route) => {
    const sent = route.request().postData() ?? ''
    if (!/(Accept|Decline)ManagerInvitation/.test(sent)) return route.fallback()
    if (sent.includes('Decline')) await declineLost
    return route.abort()
  }
  await page.route('**/graphql', loseTheAnswer)
  await button(page, 'Accept').focus()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('alert')).toHaveText(
    "Couldn't confirm that you accepted the invitation. Try again.",
  )
  await expect(button(page, 'Accept')).toBeFocused()
  // So does the question, whose way out is its first button.
  await page.keyboard.press('Tab')
  await page.keyboard.press('Enter')
  const question = page.getByRole('dialog')
  await expect(question.getByRole('button', { name: 'Cancel' })).toBeFocused()
  await page.keyboard.press('Tab')
  await page.keyboard.press('Enter')
  // While the answer is on its way, no key reaches the page behind the question.
  await expect(question.getByText('Working…')).toBeAttached()
  await expect(question).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(question).toBeFocused()
  loseDecline()
  await expect(question.getByRole('alert')).toBeVisible()
  await expect(question.getByRole('button', { name: 'Cancel' })).toBeFocused()
  await page.keyboard.press('Enter')
  await page.unroute('**/graphql', loseTheAnswer)
  await button(page, 'Accept').focus()
  await page.keyboard.press('Enter')
  await expect(
    page.getByText("You accepted the invitation to manage Robin's Profile."),
  ).toBeFocused()
  await page.keyboard.press('Tab')
  await page.keyboard.press('Enter')
  await expect(heading(page, 'Robin')).toBeVisible()
  await expect(row(page, 'Managers')).toBeVisible()
})

const LONG_NAME = 'Maximilianawilhelminafeatherstonehaughthethirdofthatname'
const LONG_EMAIL = 'maximiliana.wilhelmina.featherstonehaugh.the.third@example.com'
for (const width of [1280, 390]) {
  test(`long names and emails stay inside their rows at ${width}px`, async ({ page, request }) => {
    await page.setViewportSize({ width, height: 860 })
    const robin = { ...ROBIN, name: LONG_NAME }
    const profiles = await serveSettingsProfiles(page, request, { managed: [ALEX, robin] })
    const kim = { ...KIM_MANAGES, displayName: LONG_NAME }
    const state = await serveManagers(page, profiles, {
      managers: [ALEX_MANAGES, kim],
      invitations: [invitationTo(LONG_EMAIL)],
      shares: [{ household: LONG_NAME, status: 'PENDING', requestedByReader: true }],
      profileName: LONG_NAME,
    })
    await page.goto(`${DETAILS}?profile=${ROBIN.id}`)
    await expect(row(page, 'Delete Profile')).toContainText('first.')
    await expectNothingCutOff(page, row(page, 'Managers'))
    await expectNothingCutOff(page, row(page, 'Delete Profile'))

    await button(page, `Stop managing ${LONG_NAME}'s Profile`).click()
    await expectNothingCutOff(page, page.getByRole('dialog'))
    await button(page, 'Cancel').click()
    await button(page, 'Invite a manager').click()
    await page.keyboard.type(`x${LONG_EMAIL}`)
    await expectNothingCutOff(page, row(page, 'Managers'))
    await page.keyboard.press('Enter')
    await expect(button(page, 'Copy link')).toBeVisible()
    await expectNothingCutOff(page, row(page, 'Managers'))

    state.managers = [ALEX_MANAGES]
    state.invitations = []
    state.shares = []
    await page.reload()
    await button(page, `Delete ${LONG_NAME}'s Profile`).click()
    await expectNothingCutOff(page, page.getByRole('dialog'))
  })

  test(`a long invitation stays inside its page at ${width}px`, async ({ page, request }) => {
    await page.setViewportSize({ width, height: 860 })
    const profiles = await serveSettingsProfiles(page, request, { managed: [ALEX] })
    const state = await serveManagers(page, profiles, {
      invitations: [{ ...TO_ALEX, inviterDisplayName: LONG_NAME }],
      profileName: LONG_NAME,
    })
    await page.goto(LINK_PATH)
    await expect(button(page, 'Accept')).toBeVisible()
    await expectNothingCutOff(page, page.getByRole('main'))

    await button(page, 'Decline').click()
    await expectNothingCutOff(page, page.getByRole('dialog'))
    await page.getByRole('dialog').getByRole('button', { name: 'Decline' }).click()
    await expect(page.getByText(/^You declined the invitation/)).toBeVisible()
    await expectNothingCutOff(page, page.getByRole('main'))

    state.invitations = [{ ...TO_ALEX, status: 'ACCEPTED' }]
    await page.reload()
    const settings = page.getByRole('link', { name: `Open the settings of ${LONG_NAME}'s Profile` })
    await expect(settings).toBeVisible()
    await expectNothingCutOff(page, settings)
  })
}

for (const colorScheme of ['dark', 'light'] as const) {
  test(`what the ${colorScheme} rows and pages say can be read`, async ({ page, request }) => {
    const readable = async (...all: string[]) => {
      for (const words of all)
        expect
          .soft(textContrast(await paintedText(page.getByText(words, { exact: true }))), words)
          .toBeGreaterThanOrEqual(4.5)
    }
    await page.emulateMedia({ colorScheme })
    await serveManagers(page, await serveSettingsProfiles(page, request), {
      invitations: [invitationTo('jo@example.com'), TO_ALEX],
      shares: [{ household: 'Smith Family', status: 'ACTIVE' }],
    })
    await page.goto(`${DETAILS}?profile=${ROBIN.id}`)
    await expect(page.getByRole('link', { name: 'Stop sharing it' })).toBeVisible()
    await readable(
      "A manager can change the settings of Robin's Profile and invite other managers.",
      'You',
      'You invited this person',
      'Stop managing',
      "You can't delete Robin's Profile yet.",
      'Stop sharing it',
    )
    await button(page, 'Invite a manager').click()
    await page.keyboard.type('max@example.com')
    await page.keyboard.press('Enter')
    await expect(button(page, 'Copy link')).toBeVisible()
    await readable(new URL(LINK_PATH, page.url()).href)

    await page.goto(`/manager-invitation?invitation=${encodeURIComponent(TO_ALEX.id)}`)
    await expect(button(page, 'Accept')).toBeVisible()
    await readable("Kim invited you to manage Robin's Profile.", 'Expires in 7 days')
  })
}
