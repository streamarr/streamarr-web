import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test'
import {
  alexsShares,
  BOTH_WARNINGS,
  CODE_FOUND,
  codeIssueAnswers,
  serveSharingPages,
  SHARE_CODE,
  SHARED_WITH_US,
  THREE_CODES,
  THREE_OFFERS,
  TWO_ACTIVE_SHARES,
  VISITOR_TVS,
} from './sharingPages'
import { tokenColour } from './tokenColour'

// The sharing pages at phone width: a row's action sits under its text rather than squeezing it,
// and a group of actions wraps or stacks rather than leaving the page or one button behind. At
// every width, the blocks of a panel and the panels of a page share their content edges.
const PHONE = { width: 390, height: 844 }
const DESKTOP = { width: 1440, height: 900 }

test.use({ serviceWorkers: 'block', viewport: PHONE })

async function boxOf(element: Locator) {
  const box = await element.boundingBox()
  expect(box).not.toBeNull()
  return box!
}

/** What the person would paste now, read by a paste into a field of the test's own. */
async function pasted(page: Page) {
  await page.evaluate(() => {
    const field = document.createElement('textarea')
    field.id = 'paste-here'
    document.body.append(field)
    field.focus()
  })
  await page.keyboard.press('ControlOrMeta+V')
  return page.locator('#paste-here').evaluate((field: HTMLTextAreaElement) => {
    field.remove()
    return field.value
  })
}

async function expectNoSidewaysScroll(page: Page) {
  const root = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }))
  expect(root.scrollWidth).toBeLessThanOrEqual(root.clientWidth)
}

// A button squeezed narrower than its label clips it; a whole one overflows nowhere that shows.
// A button that was busy, as Continue is before it becomes Share Profile, overflows by a pixel while
// its spinner fades, so the check waits for the button to settle.
async function expectWhole(action: Locator) {
  await expect
    .poll(() =>
      action.evaluate((button) =>
        [button, ...button.querySelectorAll('*')]
          .filter((part) => part.checkVisibility({ opacityProperty: true }))
          .some((part) => part.scrollWidth > part.clientWidth),
      ),
    )
    .toBe(false)
}

// Each row is its text, then its action.
async function expectEachActionBelowItsText(rows: Locator) {
  await expect(rows.first()).toBeVisible()
  const placements = await rows.evaluateAll((items) =>
    items.map((item) => {
      const text = item.firstElementChild?.getBoundingClientRect()
      const action = item.lastElementChild?.getBoundingClientRect()
      return text && action ? action.top - text.bottom : null
    }),
  )
  expect(placements.length).toBeGreaterThan(0)
  for (const gap of placements) expect(gap).toBeGreaterThanOrEqual(0)
}

test('each share offer puts its decisions below the offer at phone width', async ({
  page,
  request,
}) => {
  await serveSharingPages(page, request, { ShareOffers: THREE_OFFERS })
  await page.goto('/settings/household/offers')

  await expectEachActionBelowItsText(page.getByRole('listitem'))
  await expectNoSidewaysScroll(page)
})

test('a pending share request is a blue card led by the name of the Profile', async ({
  page,
  request,
}) => {
  await serveSharingPages(page, request, { ShareOffers: THREE_OFFERS })
  await page.goto('/settings/household/offers')
  const card = page.getByRole('listitem').first()
  const name = card.getByText('Mara', { exact: true })
  const mark = card.getByText('MA', { exact: true })
  const accept = card.getByRole('button', { name: "Accept Mara's Profile" })
  const [blue, white] = await Promise.all([
    tokenColour(page, '--selection-active'),
    tokenColour(page, '--text-on-selection'),
  ])

  await expect(card).toHaveCSS('background-color', blue)
  await expect(name).toHaveCSS('color', white)
  await expect(name).toHaveCSS('font-size', '20px')
  await expect(accept).toHaveCSS('background-color', white)
  await expect(accept).toHaveCSS('color', blue)
  await accept.focus()
  await page.keyboard.press('Tab')
  const decline = card.getByRole('button', { name: "Decline Mara's Profile" })
  await expect(decline).toBeFocused()
  await expect(decline).toHaveCSS('outline-color', white)

  // At phone width too, the Profile's mark stays beside its name.
  const [markBox, nameBox] = await Promise.all([boxOf(mark), boxOf(name)])
  expect(nameBox.x).toBeGreaterThan(markBox.x + markBox.width)
  expect(nameBox.y).toBeLessThan(markBox.y + markBox.height)
})

test("a Profile's own pending request is the same blue card, apart from the shares in the list", async ({
  page,
  request,
}) => {
  await serveSharingPages(page, request, { ProfileShares: alexsShares })
  await page.goto('/settings/profile/sharing')
  const card = page.getByRole('listitem').filter({ hasText: 'Lake House' })
  const share = page.getByRole('listitem').filter({ hasText: 'Cabin' })

  await expect(card).toHaveCSS('background-color', await tokenColour(page, '--selection-active'))
  await expect(card.getByText('Lake House', { exact: true })).toHaveCSS('font-size', '20px')
  await expect(share).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  const [shareBox, cardBox] = await Promise.all([boxOf(share), boxOf(card)])
  expect(cardBox.y - (shareBox.y + shareBox.height)).toBeCloseTo(14, 0)
})

test('each live code puts Withdraw below the code at phone width', async ({ page, request }) => {
  await serveSharingPages(page, request, { HouseholdShareCodes: THREE_CODES })
  await page.goto('/settings/household/codes')

  await expectEachActionBelowItsText(page.getByRole('listitem'))
  await expectNoSidewaysScroll(page)
})

test('each Profile and TV shared with us puts its action below it at phone width', async ({
  page,
  request,
}) => {
  await serveSharingPages(page, request, {
    SharedWithHousehold: SHARED_WITH_US,
    VisitorDevices: VISITOR_TVS,
  })
  await page.goto('/settings/household/visitors')

  await expect(page.getByRole('listitem')).toHaveCount(3)
  await expectEachActionBelowItsText(page.getByRole('listitem'))
  await expectNoSidewaysScroll(page)
})

test('each share of the Profile puts its action below the Household at phone width', async ({
  page,
  request,
}) => {
  await serveSharingPages(page, request, { ProfileShares: alexsShares })
  await page.goto('/settings/profile/sharing')

  await expect(page.getByRole('listitem')).toHaveCount(2)
  await expectEachActionBelowItsText(page.getByRole('listitem'))
  await expectNoSidewaysScroll(page)
})

// Each of the red ones opens a confirmation of something that is not simply undone.
test('Stop sharing and Unlink are red on the page, and Withdraw is not', async ({
  page,
  request,
}) => {
  await serveSharingPages(page, request, {
    ProfileShares: TWO_ACTIVE_SHARES,
    SharedWithHousehold: SHARED_WITH_US,
    VisitorDevices: VISITOR_TVS,
    HouseholdShareCodes: THREE_CODES,
  })

  for (const { path, name, colour } of [
    {
      path: '/settings/profile/sharing',
      name: 'Stop sharing with Cabin',
      colour: '--semantic-error-text',
    },
    {
      path: '/settings/household/visitors',
      name: "Stop sharing Mara's Profile",
      colour: '--semantic-error-text',
    },
    {
      path: '/settings/household/visitors',
      name: 'Unlink Living room TV',
      colour: '--semantic-error-text',
    },
    { path: '/settings/household/codes', name: 'Withdraw', colour: '--text-primary' },
  ]) {
    await page.goto(path)
    const action = page.getByRole('button', { name }).first()
    await expect(action, name).toHaveCSS('color', await tokenColour(page, colour))
  }
})

/** Opens the review of an offer of Alex to Cabin, with both warnings, and returns its actions. */
async function openTheReview(page: Page, request: APIRequestContext) {
  await serveSharingPages(page, request, {
    ProfileShares: alexsShares,
    LookUpShareCode: CODE_FOUND,
    ProfileSharePreview: BOTH_WARNINGS,
  })
  await page.goto('/settings/profile/sharing')
  await page.getByRole('button', { name: 'Share with another Household' }).click()
  await page.getByRole('textbox', { name: 'Share code from the other Household' }).fill(SHARE_CODE)
  await page.getByRole('button', { name: 'Continue' }).click()
  await expect(page.getByRole('heading', { name: 'Share your Profile with Cabin?' })).toBeVisible()
  return ['Share Profile', 'Cancel'].map((name) => page.getByRole('button', { name, exact: true }))
}

test('the review of a share request keeps Share Profile and Cancel whole and on one line at phone width', async ({
  page,
  request,
}) => {
  const actions = await openTheReview(page, request)
  for (const action of actions) await expectWhole(action)
  await expectNoSidewaysScroll(page)

  const form = await boxOf(page.getByTestId('share-form'))
  const [share, cancel] = await Promise.all(actions.map(boxOf))
  expect(share.x).toBeCloseTo(form.x, 0)
  expect(Math.round(cancel.y)).toBe(Math.round(share.y))
  expect(cancel.x + cancel.width).toBeLessThanOrEqual(form.x + form.width)
})

// A 320 pixel phone zoomed to 125%: too narrow for Share Profile and Cancel to share a line.
test('the review of a share request keeps each action whole and inside the form at 256 pixels wide', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 256, height: 844 })
  const actions = await openTheReview(page, request)

  const form = await boxOf(page.getByTestId('share-form'))
  for (const action of actions) {
    await expectWhole(action)
    const box = await boxOf(action)
    expect(box.x).toBeGreaterThanOrEqual(form.x)
    expect(box.x + box.width).toBeLessThanOrEqual(form.x + form.width)
  }
})

test('the share form sits under the list a full-width hairline apart, as each row does, at desktop width', async ({
  page,
  request,
}) => {
  await page.setViewportSize(DESKTOP)
  await serveSharingPages(page, request, { ProfileShares: TWO_ACTIVE_SHARES })
  await page.goto('/settings/profile/sharing')
  await page.getByRole('button', { name: 'Share with another Household' }).click()

  const lastRow = page.getByRole('listitem').last()
  const form = page.getByTestId('share-form')
  await expect(form).toBeVisible()
  const [row, formBox] = await Promise.all([boxOf(lastRow), boxOf(form)])
  expect(formBox.x).toBeCloseTo(row.x, 0)
  expect(formBox.width).toBeCloseTo(row.width, 0)
  expect(formBox.y).toBeGreaterThan(row.y + row.height)
  const divider = (element: Element) => getComputedStyle(element).borderTop
  expect(await form.evaluate(divider)).toBe(await lastRow.evaluate(divider))
})

test('an issued code puts Copy code on a line of its own, then Copy link and Done together, each whole, at phone width', async ({
  page,
  request,
}) => {
  await serveSharingPages(page, request, codeIssueAnswers())
  await page.goto('/settings/household/codes')
  await page.getByRole('button', { name: 'Issue a share code' }).click()

  const actions = ['Copy code', 'Copy link', 'Done'].map((name) =>
    page.getByRole('button', { name, exact: true }),
  )
  for (const action of actions) await expectWhole(action)
  await expectNoSidewaysScroll(page)
  const code = await boxOf(page.getByText(SHARE_CODE, { exact: true }))
  const [copyCode, copyLink, done] = await Promise.all(actions.map(boxOf))
  // The first action spans the panel, the other two share a line.
  expect(copyCode.x).toBeCloseTo(code.x, 0)
  expect(copyCode.x + copyCode.width).toBeCloseTo(code.x + code.width, 0)
  expect(copyLink.y).toBeGreaterThanOrEqual(copyCode.y + copyCode.height)
  expect(Math.round(done.y)).toBe(Math.round(copyLink.y))
  expect(copyLink.x).toBeCloseTo(code.x, 0)
  expect(done.x + done.width).toBeCloseTo(code.x + code.width, 0)
})

test('an issued code and its link are copied on a page that gets no clipboard, as over plain http', async ({
  page,
  request,
}) => {
  await page.addInitScript(() =>
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined }),
  )
  await serveSharingPages(page, request, codeIssueAnswers())
  await page.goto('/settings/household/codes')
  await page.getByRole('button', { name: 'Issue a share code' }).click()
  const { origin } = new URL(page.url())

  for (const [action, notice, copied] of [
    ['Copy code', 'Code copied.', SHARE_CODE],
    ['Copy link', 'Link copied.', `${origin}/settings/profile/sharing?code=${SHARE_CODE}`],
  ]) {
    const button = page.getByRole('button', { name: action })
    await button.click()

    await expect(page.getByRole('status').filter({ hasText: notice })).toBeAttached()
    await expect(button).toBeFocused()
    expect(await pasted(page)).toBe(copied)
  }
})

// A notice also says what failed or is unknown, so it never takes the colour of a success.
test('a page notice is white on the brand blue, and so is the ring on its dismiss button', async ({
  page,
  request,
}) => {
  await serveSharingPages(page, request, codeIssueAnswers())
  await page.goto('/settings/household/codes')
  await page.getByRole('button', { name: 'Issue a share code' }).click()
  await page.getByRole('button', { name: 'Copy code' }).click()

  const dismiss = page.getByRole('button', { name: 'Dismiss notification' })
  const notice = page.locator('div', { has: dismiss, hasText: /^Code copied\.$/ })
  const label = await tokenColour(page, '--text-on-selection')
  await expect(notice).toHaveCSS('background-color', await tokenColour(page, '--selection-active'))
  await expect(notice).toHaveCSS('color', label)
  await expect(notice).toHaveCSS('border-top-width', '0px')
  await expect(dismiss).toHaveCSS('color', label)
  // The page's own ring is too close to the notice's blue in the light appearance.
  await page.keyboard.press('Shift+Tab')
  await expect(dismiss).toBeFocused()
  await expect(dismiss).toHaveCSS('outline-color', label)
})

test('an issued code shares its content edges with Live codes below it at phone and desktop width', async ({
  page,
  request,
}) => {
  await serveSharingPages(page, request, codeIssueAnswers())
  await page.goto('/settings/household/codes')
  await page.getByRole('button', { name: 'Issue a share code' }).click()
  const code = page.getByText(SHARE_CODE, { exact: true })
  const liveCodes = page.getByRole('heading', { name: 'Live codes' })
  await expect(code).toBeVisible()

  for (const viewport of [PHONE, DESKTOP]) {
    await page.setViewportSize(viewport)
    const [issued, live] = await Promise.all([boxOf(code), boxOf(liveCodes)])
    expect(issued.x, `left edge at ${viewport.width}px`).toBeCloseTo(live.x, 0)
    expect(issued.x + issued.width, `right edge at ${viewport.width}px`).toBeCloseTo(
      live.x + live.width,
      0,
    )
  }
})

test('a refused issue leaves Issue a share code where the person clicked it', async ({
  page,
  request,
}) => {
  await serveSharingPages(page, request, {
    HouseholdShareCodes: THREE_CODES,
    IssueShareCode: {
      issueShareCode: {
        __typename: 'IssueShareCodePayload',
        issued: null,
        userErrors: [
          {
            __typename: 'ShareCodeLimitReachedError',
            message: 'Withdraw a code before issuing another.',
          },
        ],
      },
    },
  })
  await page.goto('/settings/household/codes')
  const issue = page.getByRole('button', { name: 'Issue a share code' })
  await expect(page.getByRole('heading', { name: 'Live codes' })).toBeVisible()
  const before = await boxOf(issue)

  await issue.click()

  await expect(page.getByRole('alert')).toHaveText('Withdraw a code before issuing another.')
  expect((await boxOf(issue)).y).toBeCloseTo(before.y, 0)
})

test('a confirmation in the settings titles itself at 17px semibold', async ({ page, request }) => {
  await page.setViewportSize(DESKTOP)
  await serveSharingPages(page, request, { ProfileShares: alexsShares })
  await page.goto('/settings/profile/sharing')

  await page.getByRole('button', { name: 'Cancel request to Lake House' }).click()

  const title = page.getByRole('dialog').getByRole('heading')
  await expect(title).toHaveCSS('font-size', '17px')
  await expect(title).toHaveCSS('font-weight', '600')
})
