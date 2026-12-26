import { act, screen, waitFor, within } from '@testing-library/react'
import { graphql, http, HttpResponse } from 'msw'
import { describe, expect, it, onTestFinished } from 'vitest'
import { watchingConnection } from '../test/continueWatchingFixtures'
import { deferred } from '../test/deferred'
import {
  answerDelivered,
  answersInTurn,
  answerWith,
  comeBackOnline,
  comeBackOnlineUntil,
  heldAnswer,
  readsThatCanBeHeld,
} from '../test/graphqlResponses'
import { serveGraphqlSocket, SOCKET_RECONNECT_DEADLINE_MS } from '../test/graphqlSocket'
import { HOUSEHOLD_ID, meFixture, type MeFixture } from '../test/meFixture'
import {
  answerNotification,
  hoursAgo,
  notificationEdge,
  followingNotificationChanges,
  notificationsChanged,
  notificationsPage,
} from '../test/notificationFixtures'
import { renderAppAt } from '../test/render'
import { leaveForHome, returnThroughTheProfileMenu, type SettingsPage } from '../test/returnVisits'
import { server } from '../test/server'
import { signIn } from '../test/signIn'
import { liveShare, shareChanged } from '../test/shareChangeFixtures'
import {
  shareRequest,
  SHARE_REQUEST_ID,
  requestedProfile,
  shareRequestsData,
  type ShareRequestNode,
} from '../test/shareRequestFixtures'

/** Home, with nothing to show, for `me`; the unread count answers `unread`. */
function serveHome(me: MeFixture = meFixture(), unread = 0) {
  const socket = serveGraphqlSocket()
  const reads = { unread: 0 }
  server.use(
    graphql.query('Me', () => HttpResponse.json({ data: { me } })),
    graphql.query('Libraries', () => HttpResponse.json({ data: { libraries: [] } })),
    graphql.query('Home', () =>
      HttpResponse.json({ data: { continueWatching: watchingConnection([]), libraries: [] } }),
    ),
    graphql.query('UnreadNotificationCount', () => {
      reads.unread += 1
      return HttpResponse.json({ data: { unreadNotificationCount: unread } })
    }),
  )
  return { socket, reads }
}

/** The Notifications page with no Notifications, which marks nothing read. */
function serveNotifications() {
  server.use(
    graphql.query('Notifications', () => HttpResponse.json({ data: notificationsPage([]) })),
    graphql.mutation('MarkNotificationsRead', () =>
      HttpResponse.json({
        data: { markNotificationsRead: { unreadNotificationCount: 0, userErrors: [] } },
      }),
    ),
  )
}

/** The server's answer to a read of the count that it could not count. */
const countNotRead = () =>
  HttpResponse.json({ errors: [{ message: 'The count could not be read.' }] })

async function openTheProfileMenu() {
  const { user } = renderAppAt('/')
  await user.click(await screen.findByRole('button', { name: /^Profile menu/ }))
  return within(await screen.findByTestId('profile-menu'))
}

const MARA_LINE = 'The Profile “Mara” is now shared with “Cabin”.'
const PENDING_SHARE_REQUESTS_PAGE: SettingsPage = {
  area: 'Smith Family settings',
  heading: 'Pending share requests',
  section: 'Pending share requests',
}
const NOTIFICATIONS_PAGE: SettingsPage = { area: 'Notifications', heading: 'Notifications' }

describe('The unread count in the Profile menu', () => {
  it('shouldCountTheUnreadNotificationsAfterTheirEntryWhenSomeAreUnread', async () => {
    serveHome(meFixture(), 3)

    const menu = await openTheProfileMenu()

    const entry = await menu.findByRole('button', { name: 'Notifications, 3 unread' })
    expect(within(entry).getByText('3')).toBeVisible()
  })

  it('shouldShowNoCountWhenNothingIsUnread', async () => {
    const { reads } = serveHome(meFixture(), 0)

    const menu = await openTheProfileMenu()

    await waitFor(() => expect(reads.unread).toBeGreaterThan(0))
    expect(menu.getByRole('button', { name: 'Notifications' })).toHaveTextContent(/^Notifications$/)
  })

  it('shouldShow99PlusWhenMoreThan99AreUnread', async () => {
    serveHome(meFixture(), 120)

    const menu = await openTheProfileMenu()

    const entry = await menu.findByRole('button', { name: 'Notifications, 99+ unread' })
    expect(within(entry).getByText('99+')).toBeVisible()
  })

  it('shouldKeepTheCountCurrentWhenNotificationsChangeOnAnyPage', async () => {
    const { socket } = serveHome(meFixture(), 3)
    const menu = await openTheProfileMenu()
    await menu.findByRole('button', { name: 'Notifications, 3 unread' })
    await followingNotificationChanges(socket)

    socket.publish('NotificationsChanged', notificationsChanged([], 5))
    await menu.findByRole('button', { name: 'Notifications, 5 unread' })
    socket.publish('NotificationsChanged', notificationsChanged([], null))
    socket.publish('NotificationsChanged', notificationsChanged([], 0))

    await menu.findByRole('button', { name: 'Notifications' })
  })

  it('shouldKeepTheLastCountWhenAChangeCannotSayIt', async () => {
    const { socket } = serveHome(meFixture(), 3)
    serveNotifications()
    const { user } = renderAppAt('/notifications')
    await screen.findByText('No notifications.')
    await followingNotificationChanges(socket)

    // The page shows Mara's news once the change has reached it.
    const mara = answerNotification({ id: 'answer-for-mara', message: MARA_LINE })
    socket.publish('NotificationsChanged', notificationsChanged([notificationEdge(mara, 1)], null))
    await screen.findByText(MARA_LINE)
    await user.click(screen.getByRole('button', { name: /^Profile menu/ }))

    const menu = within(await screen.findByTestId('profile-menu'))
    expect(menu.getByRole('button', { name: 'Notifications, 3 unread' })).toBeVisible()
  })

  it('shouldKeepACountThatChangedWhenAReadSentBeforeTheChangeAnswers', async () => {
    const { socket } = serveHome()
    const count = { unread: 3 }
    const reads = readsThatCanBeHeld(() => ({ unreadNotificationCount: count.unread }))
    const counted = { calls: 0 }
    server.use(
      graphql.query('UnreadNotificationCount', () => {
        counted.calls += 1
        return reads.resolver()
      }),
    )
    const menu = await openTheProfileMenu()
    await menu.findByRole('button', { name: 'Notifications, 3 unread' })
    await followingNotificationChanges(socket)
    const read = reads.holdNext()
    comeBackOnline()
    await read.arrived

    count.unread = 5
    socket.publish('NotificationsChanged', notificationsChanged([], 5))
    await menu.findByRole('button', { name: 'Notifications, 5 unread' })
    // Holding the next read keeps it from bringing 5 back on its own.
    const next = reads.holdNext()
    onTestFinished(next.release)
    const sent = counted.calls
    read.release()
    await comeBackOnlineUntil(counted, sent + 1)

    expect(menu.getByRole('button', { name: 'Notifications, 5 unread' })).toBeVisible()
  })

  it('shouldShowNoCountAndNoErrorWhenTheCountCannotBeRead', async () => {
    serveHome()
    const later = heldAnswer({ unreadNotificationCount: 2 })
    onTestFinished(later.release)
    const reads = answersInTurn(
      () => HttpResponse.json({ errors: [{ message: 'The count could not be read.' }] }),
      later.answer,
    )
    server.use(graphql.query('UnreadNotificationCount', reads.resolver))
    const menu = await openTheProfileMenu()

    // The next read goes out only once the failed one has settled.
    await comeBackOnlineUntil(reads, 2)

    expect(menu.getByRole('button', { name: 'Notifications' })).toHaveTextContent(/^Notifications$/)
    expect(within(screen.getByRole('banner')).queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByText('The count could not be read.')).not.toBeInTheDocument()
    later.release()
    await menu.findByRole('button', { name: 'Notifications, 2 unread' })
  })

  it('shouldCountWhatAChangeSaysWhenTheCountCouldNotBeRead', async () => {
    const { socket } = serveHome()
    const later = heldAnswer({ unreadNotificationCount: 2 })
    onTestFinished(later.release)
    const reads = answersInTurn(countNotRead, later.answer)
    server.use(graphql.query('UnreadNotificationCount', reads.resolver))
    const menu = await openTheProfileMenu()
    await followingNotificationChanges(socket)
    // The read after the failed one is held, so only the change can bring a count.
    await comeBackOnlineUntil(reads, 2)

    socket.publish('NotificationsChanged', notificationsChanged([], 5))

    await menu.findByRole('button', { name: 'Notifications, 5 unread' })
  })

  it.each([
    ['answers with the count from before the change', answerWith({ unreadNotificationCount: 2 })],
    ['fails', countNotRead],
  ])('shouldKeepTheCountAChangeGaveAfterAFailedReadWhenTheReadOnItsWay %s', async (_, answer) => {
    const { socket } = serveHome()
    const onItsWay = deferred()
    onTestFinished(onItsWay.resolve)
    const after = heldAnswer({ unreadNotificationCount: 0 })
    onTestFinished(after.release)
    const reads = answersInTurn(
      countNotRead,
      async () => {
        await onItsWay.promise
        return answer()
      },
      // Holding every later read keeps it from bringing a count of its own.
      after.answer,
    )
    server.use(graphql.query('UnreadNotificationCount', reads.resolver))
    const menu = await openTheProfileMenu()
    await followingNotificationChanges(socket)
    await comeBackOnlineUntil(reads, 2)
    socket.publish('NotificationsChanged', notificationsChanged([], 5))
    await menu.findByRole('button', { name: 'Notifications, 5 unread' })

    onItsWay.resolve()
    // The next read goes out only once the read on its way has settled.
    await comeBackOnlineUntil(reads, 3)

    expect(menu.getByRole('button', { name: 'Notifications, 5 unread' })).toBeVisible()
  })

  it('shouldTakeTheCountAMarkAnswersWhenNoChangeFollowsIt', async () => {
    serveHome()
    // Every count read after the first answers late, with the count as the server read it, so
    // that only the mark's answer can clear the count until they do.
    const held = { unread: 1, reads: 0, answered: 0 }
    const later = deferred()
    onTestFinished(later.resolve)
    server.use(
      graphql.query('UnreadNotificationCount', async () => {
        held.reads += 1
        const unreadNotificationCount = held.unread
        if (held.reads > 1) {
          await later.promise
          held.answered += 1
        }
        return HttpResponse.json({ data: { unreadNotificationCount } })
      }),
      graphql.query('Notifications', () =>
        HttpResponse.json({
          data: notificationsPage([answerNotification({ message: MARA_LINE, unread: true })]),
        }),
      ),
      graphql.mutation('MarkNotificationsRead', () => {
        held.unread = 0
        return HttpResponse.json({
          data: { markNotificationsRead: { unreadNotificationCount: 0, userErrors: [] } },
        })
      }),
    )
    const { user } = renderAppAt('/notifications')
    await screen.findByText(MARA_LINE)
    await user.click(screen.getByRole('button', { name: 'Mark all as read' }))

    const chip = await screen.findByRole('button', { name: 'Profile menu (Owner)' })
    later.resolve()
    await waitFor(() => expect(held.answered).toBe(held.reads - 1))
    await user.click(chip)

    const menu = within(await screen.findByTestId('profile-menu'))
    expect(menu.getByRole('button', { name: 'Notifications' })).toBeVisible()
  })

  it('shouldKeepTheCountOfALaterChangeWhenAMarkSentBeforeItAnswersAfterIt', async () => {
    const { socket } = serveHome(meFixture(), 2)
    const leo = answerNotification({ id: 'answer-for-leo', unread: true })
    const mara = answerNotification({ id: 'answer-for-mara', message: MARA_LINE, unread: true })
    const markAnswer = deferred()
    onTestFinished(markAnswer.resolve)
    const marks: string[][] = []
    server.use(
      graphql.query('Notifications', () =>
        HttpResponse.json({ data: notificationsPage([leo, mara]) }),
      ),
      graphql.mutation('MarkNotificationsRead', async ({ variables }) => {
        const { notificationIds } = (variables as { input: { notificationIds: string[] } }).input
        marks.push(notificationIds)
        await markAnswer.promise
        return HttpResponse.json({
          data: { markNotificationsRead: { unreadNotificationCount: 1, userErrors: [] } },
        })
      }),
    )
    const { user } = renderAppAt('/notifications')
    await screen.findByText(MARA_LINE)
    await followingNotificationChanges(socket)
    await user.click(screen.getByRole('button', { name: 'Mark all as read' }))
    await waitFor(() => expect(marks).toEqual([[leo.id, mara.id]]))

    // Another session's change arrives before this mark's older count.
    socket.publish('NotificationsChanged', notificationsChanged([], 0))
    const chip = await screen.findByRole('button', { name: 'Profile menu (Owner)' })
    markAnswer.resolve()
    await waitFor(() => expect(screen.queryAllByText('Unread')).toHaveLength(0))
    await user.click(chip)

    const menu = within(await screen.findByTestId('profile-menu'))
    expect(menu.getByRole('button', { name: 'Notifications' })).toBeVisible()
  })

  it('shouldKeepTheCountOfALaterVisitsMarkWhenAnEarlierVisitsMarkAnswersAfterIt', async () => {
    serveHome()
    const leo = answerNotification({ id: 'answer-for-leo', unread: true })
    const mara = answerNotification({ id: 'answer-for-mara', message: MARA_LINE, unread: true })
    const unread = new Set([leo.id, mara.id])
    const shown = { notifications: [leo] }
    const marks: string[][] = []
    const leosAnswer = deferred()
    const laterCountReads = deferred()
    onTestFinished(leosAnswer.resolve)
    onTestFinished(laterCountReads.resolve)
    const countReads = { calls: 0 }
    server.use(
      graphql.query('UnreadNotificationCount', async () => {
        countReads.calls += 1
        const unreadNotificationCount = unread.size
        if (countReads.calls > 1) await laterCountReads.promise
        return HttpResponse.json({ data: { unreadNotificationCount } })
      }),
      graphql.query('Notifications', () =>
        HttpResponse.json({
          data: notificationsPage(
            shown.notifications.map((news) => ({ ...news, unread: unread.has(news.id) })),
          ),
        }),
      ),
      graphql.mutation('MarkNotificationsRead', async ({ variables }) => {
        const { notificationIds } = (variables as { input: { notificationIds: string[] } }).input
        marks.push(notificationIds)
        notificationIds.forEach((id) => unread.delete(id))
        const unreadNotificationCount = unread.size
        if (notificationIds.includes(leo.id)) await leosAnswer.promise
        return HttpResponse.json({
          data: { markNotificationsRead: { unreadNotificationCount, userErrors: [] } },
        })
      }),
    )
    const { user } = renderAppAt('/notifications')
    await screen.findByText(leo.message)
    await user.click(screen.getByRole('button', { name: 'Mark all as read' }))
    await waitFor(() => expect(marks).toEqual([[leo.id]]))
    await leaveForHome(user, NOTIFICATIONS_PAGE)
    shown.notifications = [leo, mara]
    await returnThroughTheProfileMenu(user, NOTIFICATIONS_PAGE)
    await screen.findByText(MARA_LINE)
    await user.click(screen.getByRole('button', { name: 'Mark all as read' }))
    await waitFor(() => expect(marks).toEqual([[leo.id], [mara.id]]))
    const chip = await screen.findByRole('button', { name: 'Profile menu (Owner)' })

    const delivered = answerDelivered('MarkNotificationsRead')
    await act(async () => {
      leosAnswer.resolve()
      await delivered
    })
    await user.click(chip)

    const menu = within(await screen.findByTestId('profile-menu'))
    expect(menu.getByRole('button', { name: /^Notifications/ })).toHaveAccessibleName(
      'Notifications',
    )

    const readsBefore = countReads.calls
    laterCountReads.resolve()
    await waitFor(() => expect(countReads.calls).toBe(readsBefore + 1))
  })

  it('shouldReadNoCountWhenTheSessionIsBoundToATV', async () => {
    const { socket, reads } = serveHome(meFixture({ deviceBound: true }), 3)

    await openTheProfileMenu()

    expect(screen.queryByRole('button', { name: /^Notifications/ })).not.toBeInTheDocument()
    expect(reads.unread).toBe(0)
    expect(socket.isLive('NotificationsChanged')).toBe(false)
  })

  it('shouldReadNoCountWhenTheProfilePickerIsOpen', async () => {
    const { socket, reads } = serveHome(meFixture(), 3)

    renderAppAt('/select-profile')

    await screen.findByRole('heading', { name: /who's watching\?/i })
    // The picker reads the Profiles from the same identity the count would wait for.
    await screen.findByRole('button', { name: 'Alex' })
    expect(reads.unread).toBe(0)
    expect(socket.isLive('NotificationsChanged')).toBe(false)
  })
  it('shouldReadNoCountWhenSignedOut', async () => {
    const socket = serveGraphqlSocket()
    const reads = { unread: 0, shareRequests: 0 }
    server.use(
      graphql.query('UnreadNotificationCount', () => {
        reads.unread += 1
        return HttpResponse.json({ data: { unreadNotificationCount: 3 } })
      }),
      graphql.query('PendingShareRequestCount', () => {
        reads.shareRequests += 1
        return HttpResponse.json({ data: pendingCountData(1) })
      }),
    )

    renderAppAt('/login')

    await screen.findByRole('button', { name: /sign in/i })
    expect(reads).toEqual({ unread: 0, shareRequests: 0 })
    expect(socket.isLive('NotificationsChanged')).toBe(false)
  })
})

it('shouldAskForNothingOfTheAccountBeforeAfterAnotherOneSignsIn', async () => {
  const { socket } = serveHome()
  const asked: unknown[] = []
  const next = heldAnswer({ me: meFixture({ scope: 'profile', householdRole: 'MEMBER' }) })
  server.use(
    graphql.query('PendingShareRequestCount', ({ variables }) => {
      asked.push(variables)
      return HttpResponse.json({ data: pendingCountData(1) })
    }),
    http.post('/api/auth/refresh/revoke', () => new HttpResponse(null, { status: 204 })),
    http.post('/api/auth/login', () => {
      server.use(graphql.query('Me', next.answer))
      return HttpResponse.json({ accessTokenExpiresAt: hoursAgo(-1), scope: 'profile' })
    }),
  )
  const { router, user } = renderAppAt('/')
  await followingPendingCount(socket)
  await user.click(screen.getByRole('button', { name: /^Profile menu/ }))
  await user.click(await screen.findByRole('button', { name: 'Sign out' }))
  await screen.findByRole('heading', { name: 'Sign in' })
  asked.length = 0

  await signIn(user)
  await waitFor(() => expect(router.state.location.pathname).toBe('/'))
  next.release()
  await screen.findByRole('button', { name: /^Profile menu/ })

  expect(asked).toEqual([])
  expect(socket.isLive('PendingShareRequestCountChanged')).toBe(false)
})

function pendingCountData(pendingShareRequestCount: number) {
  return {
    householdAdministration: { __typename: 'HouseholdAdministration', pendingShareRequestCount },
  }
}

function pendingCountChanged(pendingShareRequestCount: number) {
  return {
    data: { profileShareChanged: { __typename: 'ProfileShareChange', pendingShareRequestCount } },
  }
}

async function followingPendingCount(socket: ReturnType<typeof serveGraphqlSocket>) {
  await waitFor(() => expect(socket.isLive('PendingShareRequestCountChanged')).toBe(true))
  expect(socket.state.variables.get('PendingShareRequestCountChanged')).toEqual({
    householdId: HOUSEHOLD_ID,
  })
}

describe('The count of pending share requests in the Profile menu', () => {
  it('shouldCountEveryWaitingShareRequestWithoutReadingTheFirstPage', async () => {
    serveHome()
    let shareRequestReads = 0
    server.use(
      graphql.query('PendingShareRequestCount', ({ variables }) => {
        expect(variables).toEqual({ householdId: HOUSEHOLD_ID })
        return HttpResponse.json({
          data: {
            householdAdministration: {
              __typename: 'HouseholdAdministration',
              pendingShareRequestCount: 120,
            },
          },
        })
      }),
      graphql.query('PendingShareRequests', () => {
        shareRequestReads += 1
        return HttpResponse.json({ data: shareRequestsData([shareRequest()]) })
      }),
    )

    const menu = await openTheProfileMenu()

    expect(
      await menu.findByRole('button', {
        name: 'Smith Family settings, 99+ pending share requests',
      }),
    ).toBeVisible()
    expect(shareRequestReads).toBe(0)
  })

  const LEO_SHARE_REQUEST = '88888888-8888-8888-8888-888888888888'
  const LEO = '99999999-9999-9999-9999-999999999999'
  const shareRequestForLeo = () =>
    shareRequest({
      id: LEO_SHARE_REQUEST,
      profileId: LEO,
      profile: requestedProfile({ id: LEO, name: 'Leo' }),
    })

  // The share requests the server holds at each read: a test changes them where the server would.
  function servePendingShareRequests(shareRequests: ShareRequestNode[]) {
    const held = { shareRequests, reads: 0 }
    server.use(
      graphql.query('PendingShareRequestCount', ({ variables }) => {
        expect(variables).toEqual({ householdId: HOUSEHOLD_ID })
        held.reads += 1
        return HttpResponse.json({ data: pendingCountData(held.shareRequests.length) })
      }),
      graphql.query('PendingShareRequests', () =>
        HttpResponse.json({ data: shareRequestsData(held.shareRequests) }),
      ),
    )
    return held
  }

  it('shouldUseTheWholeCountFromChangesBeyondAnyLoadedPageOfShareRequests', async () => {
    const { socket } = serveHome()
    servePendingShareRequests([shareRequest()])
    const menu = await openTheProfileMenu()
    await menu.findByRole('button', { name: 'Smith Family settings, 1 pending share request' })
    await followingPendingCount(socket)

    socket.publish('PendingShareRequestCountChanged', pendingCountChanged(120))
    await menu.findByRole('button', { name: 'Smith Family settings, 99+ pending share requests' })
    socket.publish('PendingShareRequestCountChanged', pendingCountChanged(51))
    await menu.findByRole('button', { name: 'Smith Family settings, 51 pending share requests' })
    socket.publish('PendingShareRequestCountChanged', pendingCountChanged(0))

    expect(await menu.findByRole('button', { name: 'Smith Family settings' })).toHaveTextContent(
      /^Smith Family settings$/,
    )
  })

  it.each([
    ['answers with an older count', answerWith(pendingCountData(2))],
    ['fails', countNotRead],
  ])('shouldKeepTheLiveWaitingCountAfterAnInitialFailureWhenTheNextRead %s', async (_, answer) => {
    const { socket } = serveHome()
    const onItsWay = deferred()
    onTestFinished(onItsWay.resolve)
    const after = heldAnswer(pendingCountData(0))
    onTestFinished(after.release)
    const reads = answersInTurn(
      countNotRead,
      async () => {
        await onItsWay.promise
        return answer()
      },
      after.answer,
    )
    server.use(graphql.query('PendingShareRequestCount', reads.resolver))
    const menu = await openTheProfileMenu()
    await followingPendingCount(socket)
    await comeBackOnlineUntil(reads, 2)

    socket.publish('PendingShareRequestCountChanged', pendingCountChanged(51))
    await menu.findByRole('button', { name: 'Smith Family settings, 51 pending share requests' })
    onItsWay.resolve()
    await comeBackOnlineUntil(reads, 3)

    expect(
      menu.getByRole('button', { name: 'Smith Family settings, 51 pending share requests' }),
    ).toBeVisible()
  })

  // The count can't be null, so the server leaves out the whole change when it can't count.
  it('shouldKeepTheLastWaitingCountWhenTheChangedCountHasAnError', async () => {
    const { socket } = serveHome()
    const reads = readsThatCanBeHeld(() => pendingCountData(1))
    server.use(graphql.query('PendingShareRequestCount', reads.resolver))
    const menu = await openTheProfileMenu()
    await menu.findByRole('button', { name: 'Smith Family settings, 1 pending share request' })
    await followingPendingCount(socket)
    const read = reads.holdNext()
    onTestFinished(read.release)

    socket.publish('PendingShareRequestCountChanged', {
      data: { profileShareChanged: null },
      errors: [
        { message: 'Count unavailable', path: ['profileShareChanged', 'pendingShareRequestCount'] },
      ],
    })
    await read.arrived

    expect(
      menu.getByRole('button', { name: 'Smith Family settings, 1 pending share request' }),
    ).toBeVisible()
  })

  it('shouldCountTheShareRequestsWaitingAfterHouseholdSettingsWhenTheAdminHasSome', async () => {
    serveHome()
    servePendingShareRequests([shareRequest(), shareRequestForLeo()])

    const menu = await openTheProfileMenu()

    const entry = await menu.findByRole('button', {
      name: 'Smith Family settings, 2 pending share requests',
    })
    expect(within(entry).getByText('2')).toBeVisible()
  })

  it('shouldSayOneShareRequestIsPendingWhenOneWaits', async () => {
    serveHome()
    servePendingShareRequests([shareRequest()])

    const menu = await openTheProfileMenu()

    expect(
      await menu.findByRole('button', { name: 'Smith Family settings, 1 pending share request' }),
    ).toBeVisible()
  })

  it('shouldShowNoWaitingCountWhenNoShareRequestWaits', async () => {
    serveHome(meFixture(), 3)
    servePendingShareRequests([])

    const menu = await openTheProfileMenu()

    // The Notifications count shows that the counts have been read.
    await menu.findByRole('button', { name: 'Notifications, 3 unread' })
    expect(menu.getByRole('button', { name: 'Smith Family settings' })).toHaveTextContent(
      /^Smith Family settings$/,
    )
  })

  it('shouldKeepTheWaitingCountCurrentWhenSharesChangeOnAnyPage', async () => {
    const { socket } = serveHome()
    const held = servePendingShareRequests([shareRequest()])
    const menu = await openTheProfileMenu()
    await menu.findByRole('button', { name: 'Smith Family settings, 1 pending share request' })
    await followingPendingCount(socket)

    held.shareRequests = [shareRequestForLeo(), shareRequest()]
    socket.publish(
      'ProfileShareChanged',
      shareChanged(LEO_SHARE_REQUEST, liveShare(shareRequestForLeo())),
    )
    socket.publish(
      'PendingShareRequestCountChanged',
      pendingCountChanged(held.shareRequests.length),
    )
    await menu.findByRole('button', { name: 'Smith Family settings, 2 pending share requests' })
    held.shareRequests = [shareRequestForLeo()]
    socket.publish(
      'ProfileShareChanged',
      shareChanged(SHARE_REQUEST_ID, liveShare({ status: 'ACTIVE' })),
    )
    socket.publish(
      'PendingShareRequestCountChanged',
      pendingCountChanged(held.shareRequests.length),
    )

    await menu.findByRole('button', { name: 'Smith Family settings, 1 pending share request' })
  })

  it('shouldCountAgainWhenTheServerEndsTheChangesOfBothCountsWithAnOverflow', async () => {
    const { socket } = serveHome(meFixture(), 3)
    servePendingShareRequests([shareRequest()])
    const menu = await openTheProfileMenu()
    await menu.findByRole('button', { name: 'Notifications, 3 unread' })
    await menu.findByRole('button', { name: 'Smith Family settings, 1 pending share request' })
    await followingPendingCount(socket)
    await followingNotificationChanges(socket)
    const subscribesTo = (operation: string) =>
      socket.state.subscribes.filter((name) => name === operation).length
    const before = {
      unread: subscribesTo('NotificationsChanged'),
      waiting: subscribesTo('PendingShareRequestCountChanged'),
    }
    server.use(
      // Only a read sent after the menu has subscribed again counts what it missed.
      graphql.query('UnreadNotificationCount', () => {
        const missed = subscribesTo('NotificationsChanged') > before.unread
        return HttpResponse.json({ data: { unreadNotificationCount: missed ? 4 : 3 } })
      }),
      graphql.query('PendingShareRequestCount', () => {
        const missed = subscribesTo('PendingShareRequestCountChanged') > before.waiting
        return HttpResponse.json({ data: pendingCountData(missed ? 2 : 1) })
      }),
    )

    const overflow = {
      message: 'Too many changes',
      extensions: { code: 'SUBSCRIPTION_OVERFLOW' },
    }
    socket.reject('NotificationsChanged', overflow)
    socket.reject('PendingShareRequestCountChanged', overflow)

    await menu.findByRole(
      'button',
      { name: 'Notifications, 4 unread' },
      { timeout: SOCKET_RECONNECT_DEADLINE_MS },
    )
    await menu.findByRole('button', { name: 'Smith Family settings, 2 pending share requests' })
  })

  it('shouldKeepTheWaitingCountCurrentWhenTheAdminHasLeftPendingShareRequests', async () => {
    const { socket } = serveHome()
    const held = servePendingShareRequests([shareRequest()])
    const { user } = renderAppAt('/settings/household/pending-share-requests')
    await screen.findByRole('button', { name: "Accept Alex's Profile" })
    await followingPendingCount(socket)
    await leaveForHome(user, { area: 'Smith Family settings', heading: 'Pending share requests' })

    held.shareRequests = []
    socket.publish(
      'ProfileShareChanged',
      shareChanged(SHARE_REQUEST_ID, liveShare({ status: 'ACTIVE' })),
    )
    socket.publish(
      'PendingShareRequestCountChanged',
      pendingCountChanged(held.shareRequests.length),
    )
    await user.click(screen.getByRole('button', { name: /^Profile menu/ }))

    const menu = within(await screen.findByTestId('profile-menu'))
    expect(await menu.findByRole('button', { name: 'Smith Family settings' })).toHaveTextContent(
      /^Smith Family settings$/,
    )
  })

  it('shouldKeepTheNewCountWhenAnOlderCountReadAnswersAfterTheAdminLeft', async () => {
    const { socket } = serveHome()
    const held = servePendingShareRequests([shareRequest()])
    const reads = readsThatCanBeHeld(() => pendingCountData(held.shareRequests.length))
    const counted = { calls: 0 }
    server.use(
      graphql.query('PendingShareRequestCount', () => {
        counted.calls += 1
        return reads.resolver()
      }),
    )
    const { user } = renderAppAt('/')
    await screen.findByRole('button', { name: 'Profile menu (Owner), has notifications' })
    await followingPendingCount(socket)
    const pageRead = reads.holdNext()
    onTestFinished(pageRead.release)
    await returnThroughTheProfileMenu(user, PENDING_SHARE_REQUESTS_PAGE)
    comeBackOnline()
    await pageRead.arrived
    // The reads beside every active query join the page's read, which the server still holds.
    comeBackOnline()
    await leaveForHome(user, PENDING_SHARE_REQUESTS_PAGE)

    held.shareRequests = []
    socket.publish(
      'ProfileShareChanged',
      shareChanged(SHARE_REQUEST_ID, liveShare({ status: 'ACTIVE' })),
    )
    socket.publish(
      'PendingShareRequestCountChanged',
      pendingCountChanged(held.shareRequests.length),
    )
    await screen.findByRole('button', { name: 'Profile menu (Owner)' })
    // Holding the next read keeps it from bringing the answer without the share request on its own.
    const next = reads.holdNext()
    onTestFinished(next.release)
    const sent = counted.calls
    pageRead.release()
    await comeBackOnlineUntil(counted, sent + 1)

    await user.click(screen.getByRole('button', { name: /^Profile menu/ }))
    const menu = within(await screen.findByTestId('profile-menu'))
    expect(menu.getByRole('button', { name: 'Smith Family settings' })).toHaveTextContent(
      /^Smith Family settings$/,
    )
  })

  it('shouldShowNoWaitingCountAndNoErrorWhenTheShareRequestsCannotBeRead', async () => {
    serveHome()
    const later = heldAnswer(pendingCountData(1))
    onTestFinished(later.release)
    const reads = answersInTurn(
      () => HttpResponse.json({ errors: [{ message: 'The share requests could not be read.' }] }),
      later.answer,
    )
    server.use(graphql.query('PendingShareRequestCount', reads.resolver))
    const menu = await openTheProfileMenu()

    // The next read goes out only once the failed one has settled.
    await comeBackOnlineUntil(reads, 2)

    expect(menu.getByRole('button', { name: 'Smith Family settings' })).toHaveTextContent(
      /^Smith Family settings$/,
    )
    expect(within(screen.getByRole('banner')).queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByText('The share requests could not be read.')).not.toBeInTheDocument()
    later.release()
    await menu.findByRole('button', { name: 'Smith Family settings, 1 pending share request' })
  })

  it.each([
    ['a member of the Household', meFixture({ householdRole: 'MEMBER' })],
    ['a session bound to a TV', meFixture({ deviceBound: true })],
  ])('shouldReadNoShareRequestsWhenTheSessionIsThatOf %s', async (_, me) => {
    const { socket } = serveHome(me)
    const held = servePendingShareRequests([shareRequest()])

    const menu = await openTheProfileMenu()
    // The menu reads the identity it shows, so its reads have gone out by now.
    await menu.findByRole('button', { name: 'Sign out' })

    expect(menu.queryByRole('button', { name: /^Smith Family settings/ })).not.toBeInTheDocument()
    expect(held.reads).toBe(0)
    expect(socket.isLive('PendingShareRequestCountChanged')).toBe(false)
    expect(socket.isLive('ProfileShareChanged')).toBe(false)
  })
})

describe('The dot on the Profile menu', () => {
  const MARKED = 'Profile menu (Owner), has notifications'

  it('shouldMarkTheAvatarWithoutANumberWhenNotificationsAreUnread', async () => {
    serveHome(meFixture(), 3)

    renderAppAt('/')

    const chip = await screen.findByRole('button', { name: MARKED })
    expect(within(chip).getByTestId('unread-dot')).toBeVisible()
    expect(chip).toHaveTextContent(/^OW$/)
  })

  it('shouldMarkTheAvatarWhenShareRequestsWait', async () => {
    serveHome()
    server.use(
      graphql.query('PendingShareRequestCount', () =>
        HttpResponse.json({ data: pendingCountData(1) }),
      ),
    )

    renderAppAt('/')

    expect(await screen.findByRole('button', { name: MARKED })).toBeVisible()
  })

  it('shouldClearTheMarkWhenNothingInsideIsCountedAnyMore', async () => {
    const { socket } = serveHome(meFixture(), 3)
    renderAppAt('/')
    await screen.findByRole('button', { name: MARKED })
    await followingNotificationChanges(socket)

    socket.publish('NotificationsChanged', notificationsChanged([], 0))

    const chip = await screen.findByRole('button', { name: 'Profile menu (Owner)' })
    expect(within(chip).queryByTestId('unread-dot')).not.toBeInTheDocument()
  })
})
