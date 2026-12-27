import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test'
import { expectHoverMovesTheFill } from './actionButton'
import { paintedText, textContrast } from './contrast'
import { expectEmptyState } from './emptyState'
import { expectNothingCutOff } from './nothingCutOff'
import {
  alexsShares,
  BOTH_WARNINGS,
  CODE_FOUND,
  codeIssueAnswers,
  LONG_NAMED_REQUEST,
  NOTHING_SHARED,
  serveSharingPages,
  SHARE_CODE,
  SHARED_BY_MEMBERSHIP,
  SHARED_WITH_US,
  THREE_CODES,
  THREE_SHARE_REQUESTS,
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

/** A button's own fill and the colour of its words. */
async function paintOf(button: Locator) {
  const { color, layers } = await paintedText(button)
  return { color, fill: layers[0].background }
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

test('each share request puts its decisions below its words at phone width', async ({
  page,
  request,
}) => {
  await serveSharingPages(page, request, { PendingShareRequests: THREE_SHARE_REQUESTS })
  await page.goto('/settings/household/pending-share-requests')

  await expectEachActionBelowItsText(page.getByRole('listitem'))
  await expectNoSidewaysScroll(page)
})

test('a card holds a Household name that has no place to break', async ({ page, request }) => {
  await page.setViewportSize({ width: 375, height: 812 })
  await serveSharingPages(page, request, { ProfileShares: LONG_NAMED_REQUEST })
  await page.goto('/settings/profile/sharing')
  const card = page.getByRole('listitem').filter({ hasText: 'Waiting for an admin of' })
  await expect(card).toBeVisible()

  await expectNothingCutOff(page, card)
})

// A page that lists nothing else says so in a panel of its own; a section says so in its place.
for (const { path, sentence, section } of [
  { path: '/settings/household/pending-share-requests', sentence: 'No pending share requests.' },
  {
    path: '/settings/household/visitors',
    sentence: 'No Profile from another Household is shared with Smith Family.',
    section: 'Profiles shared with Smith Family',
  },
  {
    path: '/settings/household/visitors',
    sentence: 'No visitor has linked a TV to Smith Family.',
    section: 'TVs linked by visitors',
  },
  {
    path: '/settings/household/codes',
    sentence: /^No live share codes\. To let someone/,
    section: 'Live codes',
  },
  {
    path: '/settings/profile/sharing',
    sentence: "Your Profile isn't shared with another Household.",
    section: 'Where your Profile is shared',
  },
]) {
  test(`${section ?? 'Pending share requests'} without an entry says so under a glyph, in the middle`, async ({
    page,
    request,
  }) => {
    await serveSharingPages(page, request, NOTHING_SHARED)
    await page.goto(path)

    await expectEmptyState(
      page.getByText(sentence),
      section === undefined ? undefined : page.getByRole('region', { name: section }),
    )
    await expectNoSidewaysScroll(page)
  })
}

test('a pending share request is a blue card led by the name of the Profile', async ({
  page,
  request,
}) => {
  await serveSharingPages(page, request, { PendingShareRequests: THREE_SHARE_REQUESTS })
  await page.goto('/settings/household/pending-share-requests')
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

for (const colorScheme of ['light', 'dark'] as const) {
  test(`what a blue card says can be read in the ${colorScheme} appearance`, async ({
    page,
    request,
  }) => {
    await serveSharingPages(page, request, { PendingShareRequests: THREE_SHARE_REQUESTS })
    await page.emulateMedia({ colorScheme })
    await page.goto('/settings/household/pending-share-requests')
    const card = page.getByRole('listitem').first()

    for (const words of ['Mara', 'Requested by Sam', 'Expires in 7 days']) {
      const text = await paintedText(card.getByText(words, { exact: true }))
      expect.soft(textContrast(text), words).toBeGreaterThanOrEqual(4.5)
    }
  })
}

test("a Profile's own pending request is the blue card among its shares, which are grey", async ({
  page,
  request,
}) => {
  await serveSharingPages(page, request, { ProfileShares: alexsShares })
  await page.goto('/settings/profile/sharing')
  const card = page.getByRole('listitem').filter({ hasText: 'Lake House' })
  const share = page.getByRole('listitem').filter({ hasText: 'Cabin' })

  await expect(card).toHaveCSS('background-color', await tokenColour(page, '--selection-active'))
  await expect(card.getByText('Lake House', { exact: true })).toHaveCSS('font-size', '20px')
  await expect(share).toHaveCSS(
    'background-color',
    await tokenColour(page, '--surface-panel-strong'),
  )
  const [shareBox, cardBox] = await Promise.all([boxOf(share), boxOf(card)])
  expect(cardBox.y - (shareBox.y + shareBox.height)).toBeCloseTo(14, 0)
})

/** The card of one share, found by the name it leads with. */
function cardOf(page: Page, name: string) {
  return page.getByRole('listitem').filter({ has: page.getByText(name, { exact: true }) })
}

/** A page of each kind of share that waits for nobody. */
const SETTLED_SHARES = {
  ProfileShares: TWO_ACTIVE_SHARES,
  SharedWithHousehold: SHARED_WITH_US,
  VisitorDevices: VISITOR_TVS,
}

// The grey is see-through, so what is behind the card decides whether its words can be read.
for (const { path, name, fact, action } of [
  {
    path: '/settings/household/visitors',
    name: 'Mara',
    fact: 'Shared by Sam',
    action: "Stop sharing Mara's Profile",
  },
  {
    path: '/settings/household/visitors',
    name: 'Living room TV',
    fact: 'Linked by Mara',
    action: 'Unlink Living room TV',
  },
  {
    path: '/settings/profile/sharing',
    name: 'Cabin',
    fact: null,
    action: 'Stop sharing with Cabin',
  },
]) {
  test(`the share of ${name}, which waits for nobody, is a grey card readable in both appearances`, async ({
    page,
    request,
  }) => {
    await serveSharingPages(page, request, SETTLED_SHARES)
    const card = cardOf(page, name)
    const title = card.getByText(name, { exact: true })
    const words = [title, card.getByRole('button', { name: action })]
    if (fact) words.push(card.getByText(fact))

    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme })
      await page.goto(path)
      const grey = await tokenColour(page, '--surface-panel-strong')
      await expect(card).toHaveCSS('background-color', grey)
      await expect(card).toHaveCSS('padding', '20px')
      await expect(title).toHaveCSS('font-size', '20px')
      for (const text of words) {
        expect(textContrast(await paintedText(text))).toBeGreaterThanOrEqual(4.5)
      }
    }
  })
}

test("a card's mark is a Profile's initials on its own colour, a Household's on grey, or a TV", async ({
  page,
  request,
}) => {
  await serveSharingPages(page, request, SETTLED_SHARES)
  await page.goto('/settings/household/visitors')
  const [mara, leo] = [page.getByText('MA', { exact: true }), page.getByText('LE', { exact: true })]
  const colours = await Promise.all([paintOf(mara), paintOf(leo)])
  const grey = await tokenColour(page, '--surface-panel-heavy')
  const tv = cardOf(page, 'Living room TV').locator('svg')

  expect(colours[0].fill).not.toBe(colours[1].fill)
  for (const [index, mark] of [mara, leo].entries()) {
    expect(colours[index].color).toBe(await tokenColour(page, '--color-white'))
    expect(textContrast(await paintedText(mark))).toBeGreaterThanOrEqual(4.5)
  }
  await expect(tv.locator('..')).toHaveCSS('background-color', grey)
  const [glyph, tvMark, profileMark] = await Promise.all(
    [tv, tv.locator('..'), mara].map((part) => boxOf(part)),
  )
  expect(glyph.width).toBe(24)
  expect([tvMark.width, tvMark.height]).toEqual([profileMark.width, profileMark.height])

  await page.goto('/settings/profile/sharing')
  const household = page.getByText('CA', { exact: true })
  await expect(household).toHaveCSS('background-color', grey)
  await expect(household).toHaveCSS('color', await tokenColour(page, '--text-primary'))
})

test('a card without an action leaves no room for one at phone width', async ({
  page,
  request,
}) => {
  await serveSharingPages(page, request, { SharedWithHousehold: SHARED_BY_MEMBERSHIP })
  await page.goto('/settings/household/visitors')
  const card = cardOf(page, 'Mara')

  await expect(card).toHaveCSS('padding-bottom', '20px')
  const below = await card.evaluate(
    (element) =>
      element.getBoundingClientRect().bottom -
      element.firstElementChild!.getBoundingClientRect().bottom,
  )
  expect(below).toBeCloseTo(20, 0)
})

test('what follows the last card is as far from it as one card is from the next', async ({
  page,
  request,
}) => {
  await serveSharingPages(page, request, { ProfileShares: TWO_ACTIVE_SHARES })
  await page.goto('/settings/profile/sharing')
  await expect(cardOf(page, 'Cabin')).toHaveCSS('padding-top', '20px')

  const [first, last, action] = await Promise.all(
    [
      cardOf(page, 'Cabin'),
      cardOf(page, 'Lake House'),
      page.getByRole('button', { name: 'Share with another Household' }),
    ].map((part) => boxOf(part)),
  )
  expect(last.y - (first.y + first.height)).toBeCloseTo(14, 0)
  expect(action.y - (last.y + last.height)).toBeCloseTo(14, 0)
})

// The card is the same blue in both appearances, so its red button is the same there too.
for (const { path, name, before, confirm } of [
  {
    path: '/settings/profile/sharing',
    name: 'Cancel request to Lake House',
    before: 'Stop sharing with Cabin',
    confirm: 'Cancel request',
  },
  {
    path: '/settings/household/pending-share-requests',
    name: "Decline Mara's Profile",
    before: "Accept Mara's Profile",
    confirm: 'Decline',
  },
]) {
  test(`${confirm} is deep red with pale words on the blue card in both appearances`, async ({
    page,
    request,
  }) => {
    await serveSharingPages(page, request, {
      ProfileShares: alexsShares,
      PendingShareRequests: THREE_SHARE_REQUESTS,
    })
    // The change is never answered, so the buttons of the page stay disabled.
    await page.route('**/graphql', (route) => {
      const { operationName } = route.request().postDataJSON() as { operationName?: string }
      if (/^(Cancel|Decline)ProfileShare$/.test(operationName ?? '')) return undefined
      return route.fallback()
    })
    const action = page.getByRole('button', { name })
    const words: string[] = []

    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme })
      await page.goto(path)
      const paint = await paintOf(action)
      expect(paint.fill).toBe(await tokenColour(page, '--color-red-error-text-deep'))
      expect(textContrast(await paintedText(action))).toBeGreaterThanOrEqual(4.5)
      words.push(paint.color)

      await page.getByRole('button', { name: before }).focus()
      await page.keyboard.press('Tab')
      await expect(action).toBeFocused()
      await expect(action).toHaveCSS('outline-style', 'solid')
      await expect(action).toHaveCSS(
        'outline-color',
        await tokenColour(page, '--text-on-selection'),
      )

      await action.hover()
      expect((await paintOf(action)).fill).not.toBe(paint.fill)
      expect(textContrast(await paintedText(action))).toBeGreaterThanOrEqual(4.5)

      await action.click()
      await page.getByRole('dialog').getByRole('button', { name: confirm }).click()
      await expect(action).toBeDisabled()
      expect(textContrast(await paintedText(action))).toBeGreaterThanOrEqual(3)
    }
    expect(words[1]).toBe(words[0])
  })
}

test('each live code puts Withdraw below the code at phone width', async ({ page, request }) => {
  await serveSharingPages(page, request, { HouseholdShareCodes: THREE_CODES })
  await page.goto('/settings/household/codes')

  await expectEachActionBelowItsText(page.getByRole('listitem'))
  await expectNoSidewaysScroll(page)
})

// Issue a share code names no variant, and Withdraw does: the look must not depend on that.
test('a main button that names no variant has the size of every button and the weight of a main one', async ({
  page,
  request,
}) => {
  await serveSharingPages(page, request, { HouseholdShareCodes: THREE_CODES })
  await page.goto('/settings/household/codes')
  const withdraw = page.getByRole('button', { name: 'Withdraw' }).first()
  const size = await withdraw.evaluate((button) => getComputedStyle(button).fontSize)
  const issue = page.getByRole('button', { name: 'Issue a share code' })

  await expect(issue).toHaveCSS('font-size', size)
  await expect(issue).toHaveCSS('font-weight', '600')
})

test('a hover moves the fill of a main button, on the page and on the blue card, and not of a disabled one', async ({
  page,
  request,
}) => {
  await serveSharingPages(page, request, {
    HouseholdShareCodes: THREE_CODES,
    PendingShareRequests: THREE_SHARE_REQUESTS,
  })
  await page.goto('/settings/household/codes')
  const issue = page.getByRole('button', { name: 'Issue a share code' })
  await expectHoverMovesTheFill(issue, 'toward its words')
  await page.goto('/settings/household/pending-share-requests')
  const accept = page.getByRole('button', { name: "Accept Mara's Profile" })
  await expectHoverMovesTheFill(accept, 'toward its words')

  await page.goto('/invite')
  const disabled = page.getByRole('button', { name: 'Look up invitation' })
  await expect(disabled).toBeDisabled()
  const atRest = await paintOf(disabled)
  await disabled.hover()
  expect(await paintOf(disabled)).toEqual(atRest)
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

test('the Profiles and the TVs shared with us are one panel, with a hairline midway between them', async ({
  page,
  request,
}) => {
  await page.setViewportSize(DESKTOP)
  await serveSharingPages(page, request, SETTLED_SHARES)
  await page.goto('/settings/household/visitors')
  const panel = page.getByTestId('shared-with-us')
  const tvs = panel.getByRole('region', { name: 'TVs linked by visitors' })

  await expect(panel).toHaveCSS('background-color', await tokenColour(page, '--surface-wash'))
  await expect(tvs).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await expect(tvs).toHaveCSS('border-top-width', '1px')
  await expect(tvs).toHaveCSS('border-top-color', await tokenColour(page, '--border-hairline'))
  await expect(tvs).toHaveCSS('border-left-width', '0px')

  const [box, leo, below, title, tv] = await Promise.all(
    [
      panel,
      cardOf(page, 'Leo'),
      tvs,
      tvs.getByRole('heading', { name: 'TVs linked by visitors' }),
      cardOf(page, 'Living room TV'),
    ].map((part) => boxOf(part)),
  )
  expect(below.y - (leo.y + leo.height)).toBeCloseTo(24, 0)
  expect(title.y - below.y).toBeCloseTo(25, 0)
  expect(box.y + box.height - (tv.y + tv.height)).toBeCloseTo(35, 0)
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

/** Opens the review of sharing Alex with Cabin, with both warnings, and returns its actions. */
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

test('the share form sits under the cards a full-width hairline apart at desktop width', async ({
  page,
  request,
}) => {
  await page.setViewportSize(DESKTOP)
  await serveSharingPages(page, request, { ProfileShares: TWO_ACTIVE_SHARES })
  await page.goto('/settings/profile/sharing')
  await page.getByRole('button', { name: 'Share with another Household' }).click()

  const form = page.getByTestId('share-form')
  await expect(form).toBeVisible()
  const [card, formBox] = await Promise.all([boxOf(page.getByRole('listitem').last()), boxOf(form)])
  expect(formBox.x).toBeCloseTo(card.x, 0)
  expect(formBox.width).toBeCloseTo(card.width, 0)
  expect(formBox.y - (card.y + card.height)).toBeCloseTo(14, 0)
  await expect(form).toHaveCSS('border-top-width', '1px')
  await expect(form).toHaveCSS('border-top-color', await tokenColour(page, '--border-hairline'))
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

// The dialog stays in the panel that opens it, where the panel's gaps would count it as an item.
test('a confirmation takes no room in its panel, closed or open', async ({ page, request }) => {
  await page.setViewportSize(DESKTOP)
  await serveSharingPages(page, request, { ProfileShares: alexsShares })
  await page.goto('/settings/profile/sharing')
  const panel = page.getByRole('region', { name: 'Where your Profile is shared' })
  const last = await boxOf(panel.getByRole('button', { name: 'Earlier share requests' }))
  const closed = await boxOf(panel)
  expect(closed.y + closed.height - (last.y + last.height)).toBeCloseTo(35, 0)

  await page.getByRole('button', { name: 'Stop sharing with Cabin' }).click()

  await expect(page.getByRole('dialog')).toBeVisible()
  expect((await boxOf(panel)).height).toBeCloseTo(closed.height, 0)
})

test('a confirmation in the settings titles itself at 17px semibold', async ({ page, request }) => {
  await page.setViewportSize(DESKTOP)
  await serveSharingPages(page, request, { ProfileShares: alexsShares })
  await page.goto('/settings/profile/sharing')

  await page.getByRole('button', { name: 'Cancel request to Lake House' }).click()

  const title = page.getByRole('dialog').getByRole('heading')
  await expect(title).toHaveCSS('font-size', '17px')
  // A long question takes two lines.
  await expect(title).toHaveCSS('line-height', '21.25px')
  await expect(title).toHaveCSS('font-weight', '600')
})
