import { expect, test, type Locator, type Page } from '@playwright/test'
import { expectEmptyState } from './emptyState'
import { routeGraphqlSocket } from './graphqlSocket'
import { serveSharingPages } from './sharingPages'
import { tokenColour } from './tokenColour'

// The page's GraphQL requests must reach page.route, which a service worker would answer first.
test.use({ serviceWorkers: 'block' })

const HOUR = 60 * 60 * 1000
const PHONE = { width: 390, height: 844 }
const DESKTOP = { width: 1440, height: 900 }

function news(id: string, message: string, at: number) {
  const position = String(at).padStart(3, '0')
  return {
    __typename: 'NotificationEdge',
    cursor: `cursor-${position}`,
    orderKey: `key-${position}`,
    node: {
      __typename: 'ProfileShareAnsweredNotification',
      id,
      message,
      latestEventAt: new Date(Date.now() - at * HOUR).toISOString(),
      unread: true,
    },
  }
}

const UNREAD = [
  news('answer-for-leo', 'The Profile “Leo” is now shared with “Cabin”.', 1),
  news('answer-for-mara', 'The Profile “Mara” is now shared with “Lake House”.', 2),
]

test('the unread count and the dot clear when shown notifications are explicitly marked read', async ({
  page,
  request,
}) => {
  const server = { unread: 2 }
  const socket = await routeGraphqlSocket(page)
  await serveSharingPages(page, request, {
    UnreadNotificationCount: () => ({ unreadNotificationCount: server.unread }),
    Notifications: {
      notifications: {
        __typename: 'NotificationConnection',
        edges: UNREAD,
        pageInfo: { __typename: 'PageInfo', hasNextPage: false, endCursor: 'cursor-002' },
      },
    },
    MarkNotificationsRead: () => {
      server.unread = 0
      return {
        markNotificationsRead: {
          __typename: 'MarkNotificationsReadPayload',
          unreadNotificationCount: 0,
          userErrors: [],
        },
      }
    },
  })
  await page.goto('/')

  const marked = page.getByRole('button', { name: 'Profile menu (Alex), has notifications' })
  await expect(marked.getByTestId('unread-dot')).toBeVisible()
  await marked.click()
  const entry = page.getByRole('button', { name: 'Notifications, 2 unread' })
  await expect(entry).toHaveText('Notifications2')
  await entry.click()
  await expect(page.getByRole('heading', { level: 1, name: 'Notifications' })).toBeVisible()
  await expect(
    page.getByText('The Profile “Leo” is now shared with “Cabin”.', { exact: true }),
  ).toBeVisible()
  await expect(marked.getByTestId('unread-dot')).toBeVisible()
  expect(server.unread).toBe(2)

  const markedRead = page.waitForRequest(
    (sent) =>
      (sent.postDataJSON() as { operationName?: string } | null)?.operationName ===
      'MarkNotificationsRead',
  )
  await page.getByRole('button', { name: 'Mark all as read' }).click()
  const sent = (await markedRead).postDataJSON() as {
    variables: { input: { notificationIds: string[] } }
  }
  expect(sent.variables.input.notificationIds).toEqual(['answer-for-leo', 'answer-for-mara'])
  // The server tells every session of the Account its count after the mark.
  await expect.poll(() => socket.isLive('NotificationsChanged')).toBe(true)
  socket.publish('NotificationsChanged', {
    data: {
      notificationsChanged: {
        __typename: 'NotificationsChange',
        notifications: [],
        unreadNotificationCount: 0,
      },
    },
  })

  const chip = page.getByRole('button', { name: 'Profile menu (Alex)', exact: true })
  await expect(chip).toBeVisible()
  await expect(chip.getByTestId('unread-dot')).toHaveCount(0)
  await chip.click()
  await expect(page.getByRole('button', { name: 'Notifications', exact: true })).toHaveText(
    'Notifications',
  )
})

// The dot and the row's mark are marks, which need 3:1 against what they sit on; the brief gives
// them indicator.activeTrack until the dot has a token of its own.
test('the avatar dot and each unread row mark take the indicator colour', async ({
  page,
  request,
}) => {
  await serveSharingPages(page, request, {
    UnreadNotificationCount: { unreadNotificationCount: 2 },
    Notifications: {
      notifications: {
        __typename: 'NotificationConnection',
        edges: UNREAD,
        pageInfo: { __typename: 'PageInfo', hasNextPage: false, endCursor: 'cursor-002' },
      },
    },
  })
  await page.goto('/')
  const indicator = await tokenColour(page, '--indicator-active-track')

  const chip = page.getByRole('button', { name: 'Profile menu (Alex), has notifications' })
  await expect(chip.getByTestId('unread-dot')).toHaveCSS('background-color', indicator)
  await page.goto('/notifications')
  const rows = page.getByRole('list', { name: 'Notifications' }).getByRole('listitem')
  await expect(rows.first().getByTestId('unread-mark')).toHaveCSS('background-color', indicator)
})

// One circle for every count: it never stretches into a pill, so "99+" is set smaller to fit.
test('each count in the Profile menu is a number in a circle of one size', async ({
  page,
  request,
}) => {
  await serveSharingPages(page, request, {
    UnreadNotificationCount: { unreadNotificationCount: 120 },
    PendingOfferCount: {
      householdAdministration: {
        __typename: 'HouseholdAdministration',
        householdId: 'household-1',
        pendingOfferCount: 1,
      },
    },
  })
  await page.goto('/')
  const [fill, label] = await Promise.all([
    tokenColour(page, '--selection-active'),
    tokenColour(page, '--text-on-selection'),
  ])

  await page.getByRole('button', { name: 'Profile menu (Alex), has notifications' }).click()

  for (const [entry, number] of [
    ['Smith Family settings, 1 pending share request', '1'],
    ['Notifications, 99+ unread', '99+'],
  ]) {
    const count = page.getByRole('button', { name: entry }).getByText(number)
    await expect(count).toHaveCSS('background-color', fill)
    await expect(count).toHaveCSS('color', label)
    await expect(count).toHaveCSS('border-radius', '50%')
    const { circle, text } = await count.evaluate((element) => {
      const range = document.createRange()
      range.selectNodeContents(element)
      const size = ({ width, height }: DOMRect) => ({ width, height })
      return {
        circle: size(element.getBoundingClientRect()),
        text: size(range.getBoundingClientRect()),
      }
    })
    expect(circle).toEqual({ width: 24, height: 24 })
    expect(text.width, `"${number}" inside its circle`).toBeLessThanOrEqual(21)
  }
})

/** A Request of an offer, waiting or carrying the server's recorded answer. */
function offerRequest({
  id,
  message,
  at,
  resolution = null,
  answer = null,
}: {
  id: string
  message: string
  at: number
  resolution?: string | null
  answer?: string | null
}) {
  const position = String(at).padStart(3, '0')
  return {
    __typename: 'NotificationEdge',
    cursor: `cursor-${position}`,
    orderKey: `key-${position}`,
    node: {
      __typename: 'ProfileShareOfferedNotification',
      id,
      message,
      latestEventAt: new Date(Date.now() - at * HOUR).toISOString(),
      unread: false,
      expiresAt: new Date(Date.now() + 72 * HOUR).toISOString(),
      resolution,
      answer,
    },
  }
}

const REQUESTS = [
  offerRequest({
    id: 'offer-of-mara',
    message: 'Review the request to share the Profile “Mara” with your Household.',
    at: 1,
  }),
  offerRequest({
    id: 'offer-of-leo',
    message: 'The request to share the Profile “Leo” with your Household was accepted.',
    at: 2,
    resolution: 'DECIDED',
    answer: 'ACCEPTED',
  }),
]

async function openRequests(page: Page, request: Parameters<typeof serveSharingPages>[1]) {
  await serveSharingPages(page, request, {
    Notifications: {
      notifications: {
        __typename: 'NotificationConnection',
        edges: REQUESTS,
        pageInfo: { __typename: 'PageInfo', hasNextPage: false, endCursor: 'cursor-002' },
      },
    },
  })
  await page.goto('/notifications')
  const rows = page.getByRole('list', { name: 'Notifications' }).getByRole('listitem')
  await expect(rows).toHaveCount(2)
  return rows
}

/** Each row's text and its action, Review or how the Request ended, as the page lays them out. */
async function actionPlacements(rows: Locator) {
  const placements = []
  for (const row of await rows.all()) {
    const text = (await row.getByTestId('notification-text').boundingBox())!
    const action = (await row
      .getByRole('link', { name: 'Review' })
      .or(row.getByText('Accepted', { exact: true }))
      .boundingBox())!
    placements.push({
      text: { left: text.x, right: text.x + text.width, bottom: text.y + text.height },
      action: { left: action.x, top: action.y },
    })
  }
  return placements
}

test('each Request puts Review or how it ended under its line at phone width', async ({
  page,
  request,
}) => {
  await page.setViewportSize(PHONE)
  const rows = await openRequests(page, request)

  for (const { text, action } of await actionPlacements(rows)) {
    expect(action.top).toBeGreaterThanOrEqual(text.bottom)
    expect(action.left).toBeCloseTo(text.left, 0)
  }
  const sideways = await page.evaluate(
    () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
  )
  expect(sideways).toBe(false)
  await page.setViewportSize(DESKTOP)
  for (const { text, action } of await actionPlacements(rows)) {
    expect(action.left).toBeGreaterThanOrEqual(text.right)
  }
})

test('how a Request ended sits on the line of its first row of text', async ({ page, request }) => {
  await page.setViewportSize(DESKTOP)
  const rows = await openRequests(page, request)

  const ended = rows.nth(1)
  const label = ended.getByText('Accepted', { exact: true })
  const line = ended.getByText(
    'The request to share the Profile “Leo” with your Household was accepted.',
  )
  await expect(label).toBeVisible()
  const lineHeight = await line.evaluate((text) =>
    Number.parseFloat(getComputedStyle(text).lineHeight),
  )
  const [labelBox, lineBox] = [(await label.boundingBox())!, (await line.boundingBox())!]
  const ending = labelBox.y + labelBox.height / 2
  const firstRow = lineBox.y + lineHeight / 2
  expect(ending).toBeCloseTo(firstRow, 0)
})

test('Notifications without an entry says so under a glyph, in the middle of a panel', async ({
  page,
  request,
}) => {
  await serveSharingPages(page, request, {
    Notifications: {
      notifications: {
        __typename: 'NotificationConnection',
        edges: [],
        pageInfo: { __typename: 'PageInfo', hasNextPage: false, endCursor: null },
      },
    },
  })
  await page.goto('/notifications')

  await expectEmptyState(page.getByText('No notifications.'))
})
