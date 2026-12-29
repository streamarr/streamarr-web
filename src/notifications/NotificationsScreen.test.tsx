import { act, screen, waitFor, within } from '@testing-library/react'
import { graphql, type GraphQLQuery, type GraphQLResponseBody, http, HttpResponse } from 'msw'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { NotificationsQuery, RequestResolution } from '../graphql/generated/graphql'
import {
  answerDelivered,
  answersInTurn,
  answerWith,
  comeBackOnline,
  heldAnswer,
  readsThatCanBeHeld,
} from '../test/graphqlResponses'
import { serveGraphqlSocket, SOCKET_RECONNECT_DEADLINE_MS } from '../test/graphqlSocket'
import { deferred } from '../test/deferred'
import { meFixture } from '../test/meFixture'
import {
  answerNotification,
  followingNotificationChanges,
  hoursAgo,
  invitationNotification,
  notificationEdge,
  notificationsChanged,
  notificationsPage,
  shareRequestNotification,
} from '../test/notificationFixtures'
import { serveReceivedInvitation } from '../test/receivedInvitationFixtures'
import { removedFromList } from '../test/removedFromList'
import { renderAppAt } from '../test/render'
import { leaveForHome, returnThroughTheProfileMenu, type SettingsPage } from '../test/returnVisits'
import { server } from '../test/server'
import { signIn } from '../test/signIn'
import { intersectionObserverInstances } from '../../vitest.setup'
import type { Placement } from './notificationList'

const NOTIFICATIONS = '/notifications'
const NOTIFICATIONS_PAGE: SettingsPage = { area: 'Notifications', heading: 'Notifications' }
const HOUR = 60 * 60 * 1000
const SHARE_REQUEST_LINE = 'Review the request to share the Profile “Alex” with your Household.'
const ACCEPTED_LINE = 'The request to share the Profile “Alex” with your Household was accepted.'
const CANCELED_LINE = 'The request to share the Profile “Alex” with your Household was canceled.'
const ANSWER_LINE = 'The Profile “Leo” is now shared with “Cabin”.'

interface Mark {
  notificationIds: string[]
  visit: number
}

function serve(page: NotificationsQuery = notificationsPage([]), me = meFixture()) {
  const socket = serveGraphqlSocket()
  const marks: Mark[] = []
  const visits = { count: 1 }
  server.use(
    graphql.query('Me', () => HttpResponse.json({ data: { me } })),
    graphql.query('Libraries', () => HttpResponse.json({ data: { libraries: [] } })),
    graphql.query('Notifications', () => HttpResponse.json({ data: page })),
    graphql.mutation('MarkNotificationsRead', ({ variables }) => {
      const { notificationIds } = (variables as { input: { notificationIds: string[] } }).input
      marks.push({ notificationIds, visit: visits.count })
      return HttpResponse.json({
        data: {
          markNotificationsRead: {
            __typename: 'MarkNotificationsReadPayload',
            unreadNotificationCount: 0,
            userErrors: [],
          },
        },
      })
    }),
  )
  return { socket, marks, visits }
}

function rows() {
  return within(screen.getByRole('list', { name: 'Notifications' })).getAllByRole('listitem')
}

function lines() {
  return rows().map((row) => row.querySelector('p')?.textContent)
}

/** Brings the end of the list into view, as scrolling to it does. */
async function reachTheEndOfTheList() {
  const end = await screen.findByTestId('older-notifications')
  const observer = intersectionObserverInstances.findLast((instance) =>
    instance.observe.mock.calls.some(([target]) => target === end),
  )!
  act(() =>
    observer.callback(
      [{ target: end, isIntersecting: true } as unknown as IntersectionObserverEntry],
      observer,
    ),
  )
}

/** News of an answer about the Profile `name`, read. */
function answerAbout(name: string) {
  return answerNotification({
    id: `answer-for-${name}`,
    message: `The Profile “${name}” is now shared with “Cabin”.`,
  })
}

/** Unread news of a kind that this version of the app has no type for. */
function notificationOfALaterKind(overrides: Parameters<typeof answerNotification>[0]) {
  const news = answerNotification({ unread: true, ...overrides })
  return { ...news, __typename: 'NewsOfALaterServerNotification' } as unknown as typeof news
}

/** Serves the list in pages: the newest page, then each older page after the one before it. */
function servePages(...pages: NotificationsQuery[]) {
  const reads: (string | null)[] = []
  server.use(
    graphql.query('Notifications', ({ variables }) => {
      const after = (variables as { after?: string | null }).after ?? null
      reads.push(after)
      const page =
        after === null
          ? pages[0]
          : pages.find(
              (_, index) =>
                index > 0 && pages[index - 1].notifications.pageInfo.endCursor === after,
            )
      return HttpResponse.json({ data: page })
    }),
  )
  return reads
}

/** The server's answer with `page`, whose null nodes are Notifications of kinds it has no type for. */
function withUntypedNodes(page: NotificationsQuery) {
  const errors = page.notifications.edges.flatMap((edge, index) =>
    edge?.node === null
      ? [{ message: 'No type.', path: ['notifications', 'edges', index, 'node'] }]
      : [],
  )
  return HttpResponse.json<GraphQLResponseBody<GraphQLQuery>>({ data: page, errors })
}

describe('Notifications', () => {
  it('shouldTakeTheRestOfAChangeWhenItAlsoPlacesSomethingInAWayOfALaterServer', async () => {
    const { socket } = serve(notificationsPage([shareRequestNotification()]))
    renderAppAt(NOTIFICATIONS)
    await screen.findByText(SHARE_REQUEST_LINE)
    await followingNotificationChanges(socket)
    const later = { __typename: 'MovedToArchive' } as unknown as Placement

    socket.publish(
      'NotificationsChanged',
      notificationsChanged([later, notificationEdge(answerNotification(), 0)]),
    )

    expect(await screen.findByText(ANSWER_LINE)).toBeVisible()
    expect(screen.getByText(SHARE_REQUEST_LINE)).toBeVisible()
  })

  it('shouldOpenNotificationsWhenTheAccountChoosesThemInTheProfileMenu', async () => {
    serve(notificationsPage([shareRequestNotification()]))
    server.use(
      graphql.query('Home', () =>
        HttpResponse.json({ data: { continueWatching: { edges: [] }, libraries: [] } }),
      ),
    )
    const { user, router } = renderAppAt('/')

    await user.click(await screen.findByRole('button', { name: /^Profile menu/ }))
    await user.click(screen.getByRole('button', { name: 'Notifications' }))

    expect(await screen.findByRole('heading', { level: 1, name: 'Notifications' })).toBeVisible()
    expect(router.state.location.pathname).toBe(NOTIFICATIONS)
  })

  it('shouldListEachNotificationInTheServersOrderAndWordsWhenTheyLoad', async () => {
    serve(
      notificationsPage([
        shareRequestNotification(),
        answerNotification({ message: 'The Profile “Leo” is now shared with “<b>Cabin</b>”.' }),
      ]),
    )
    renderAppAt(NOTIFICATIONS)

    await screen.findByText('Review the request to share the Profile “Alex” with your Household.')

    expect(rows().map((row) => row.querySelector('p')?.textContent)).toEqual([
      'Review the request to share the Profile “Alex” with your Household.',
      'The Profile “Leo” is now shared with “<b>Cabin</b>”.',
    ])
    expect(document.querySelector('b')).toBeNull()
  })

  it('shouldSayWhenEachNotificationHappenedWhenTheyLoad', async () => {
    const longAgo = new Date(2026, 9, 3, 14, 5)
    serve(
      notificationsPage([
        shareRequestNotification({ latestEventAt: hoursAgo(3) }),
        answerNotification({ latestEventAt: longAgo.toISOString() }),
      ]),
    )
    renderAppAt(NOTIFICATIONS)

    await screen.findByText('3 hours ago')

    const [recent, older] = rows()
    expect(within(recent).getByText('3 hours ago')).toBeVisible()
    expect(within(older).getByText('Oct 3, 2026')).toBeVisible()
    expect(older).toHaveTextContent(/Saturday, October 3, 2026 at 2:05/)
    expect(older.querySelector('time')).toHaveAttribute('dateTime', longAgo.toISOString())
  })

  it('shouldSayThereAreNoNotificationsWhenTheListIsEmpty', async () => {
    serve()
    renderAppAt(NOTIFICATIONS)

    expect(await screen.findByText('No notifications.')).toBeVisible()
    expect(screen.queryByRole('list', { name: 'Notifications' })).not.toBeInTheDocument()
  })

  it('shouldListTheOthersWhenTheServerHasNoTypeForTheKindOfOne', async () => {
    serve()
    server.use(
      graphql.query('Notifications', () =>
        withUntypedNodes(
          notificationsPage([shareRequestNotification(), null, answerNotification()]),
        ),
      ),
    )
    renderAppAt(NOTIFICATIONS)

    await screen.findByText(SHARE_REQUEST_LINE)

    expect(lines()).toEqual([SHARE_REQUEST_LINE, ANSWER_LINE])
  })

  it('shouldListAndMarkNotificationsWhenTheirKindIsOfALaterServer', async () => {
    const arrival = notificationOfALaterKind({
      id: 'arrived',
      message: 'News: arrived.',
      latestEventAt: hoursAgo(2),
    })
    const { socket, marks } = serve(
      notificationsPage([
        notificationOfALaterKind({
          id: 'listed',
          message: 'News: listed.',
          latestEventAt: hoursAgo(3),
        }),
        shareRequestNotification({ latestEventAt: hoursAgo(4) }),
      ]),
    )
    const { user } = renderAppAt(NOTIFICATIONS)
    await screen.findByText(SHARE_REQUEST_LINE)
    await followingNotificationChanges(socket)

    socket.publish('NotificationsChanged', notificationsChanged([notificationEdge(arrival, 0)]))

    await screen.findByText('News: arrived.')
    expect(lines()).toEqual(['News: arrived.', 'News: listed.', SHARE_REQUEST_LINE])
    const [arrived, listed] = rows()
    expect(within(arrived).getByText('2 hours ago')).toBeVisible()
    expect(within(listed).getByText('3 hours ago')).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Mark all as read' }))
    await waitFor(() => expect(screen.queryByText('Unread')).not.toBeInTheDocument())
    expect(marks[0].notificationIds).toEqual(['arrived', 'listed', 'share-request-for-alex'])
  })

  it('shouldSayTheListCouldNotLoadWhenANotificationCouldNotBeRead', async () => {
    serve()
    server.use(
      graphql.query('Notifications', () =>
        HttpResponse.json({
          data: notificationsPage([shareRequestNotification(), null]),
          errors: [{ message: 'boom', path: ['notifications', 'edges', 1, 'node', 'message'] }],
        }),
      ),
    )
    renderAppAt(NOTIFICATIONS)

    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load notifications.")
  })

  it('shouldReadNoNotificationsWhenTheSessionIsBoundToATV', async () => {
    const { socket } = serve(
      notificationsPage([shareRequestNotification()]),
      meFixture({ deviceBound: true }),
    )
    const list = { reads: 0 }
    server.use(
      graphql.query('Notifications', () => {
        list.reads += 1
        return HttpResponse.json({ data: notificationsPage([shareRequestNotification()]) })
      }),
    )
    renderAppAt(NOTIFICATIONS)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Notifications are available using an account session.',
    )
    expect(screen.getByRole('link', { name: 'Back to Home' })).toHaveAttribute('href', '/')
    expect(list.reads).toBe(0)
    expect(socket.isLive('NotificationsChanged')).toBe(false)
  })

  it('shouldOfferRetryWhenTheListCannotLoad', async () => {
    const { socket } = serve()
    const list = { failing: true, reads: 0 }
    server.use(
      graphql.query('Notifications', () => {
        list.reads += 1
        return list.failing
          ? HttpResponse.json({ errors: [{ message: 'boom' }] })
          : HttpResponse.json({ data: notificationsPage([shareRequestNotification()]) })
      }),
    )
    const { user } = renderAppAt(NOTIFICATIONS)

    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load notifications.")
    // Once it follows changes, the page reads again, and that read fails too.
    await followingNotificationChanges(socket)
    await waitFor(() => expect(list.reads).toBe(2))
    list.failing = false
    await user.click(await screen.findByRole('button', { name: 'Retry' }))

    expect(await screen.findByText(SHARE_REQUEST_LINE)).toBeVisible()
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
  })
})

describe('Requests in Notifications', () => {
  it('shouldLinkAShareRequestToPendingShareRequestsWhenItWaitsForADecision', async () => {
    serve(notificationsPage([shareRequestNotification(), answerNotification()]))
    renderAppAt(NOTIFICATIONS)

    const review = await screen.findByRole('link', { name: 'Review' })

    expect(review).toHaveAttribute('href', '/settings/household/pending-share-requests')
    expect(review).toHaveAccessibleDescription(SHARE_REQUEST_LINE)
    expect(screen.getAllByRole('link', { name: 'Review' })).toHaveLength(1)
  })

  it.each<RequestResolution>(['DECIDED', 'WITHDRAWN', 'EXPIRED'])(
    'shouldLeaveTheEndingToTheServersLineWhenAShareRequestIsOver: %s',
    async (resolution) => {
      const line = 'The request to share the Profile “Alex” with your Household is over.'
      serve(
        notificationsPage([shareRequestNotification({ message: line, unread: false, resolution })]),
      )
      renderAppAt(NOTIFICATIONS)

      await screen.findByText(line)

      expect(within(rows()[0]).getByTestId('notification-text').nextElementSibling).toBeNull()
      expect(screen.queryByRole('link', { name: 'Review' })).not.toBeInTheDocument()
    },
  )

  it('shouldLeadFromAnInvitationToManageAProfileToThePageThatAnswersIt', async () => {
    serveReceivedInvitation()
    const { marks } = serve(
      notificationsPage([invitationNotification(), shareRequestNotification()]),
    )
    const { user } = renderAppAt(NOTIFICATIONS)

    const [review] = await screen.findAllByRole('link', { name: 'Review' })
    expect(review).toHaveAttribute('href', '/manager-invitation?invitation=invitation-to-alex')
    expect(review).toHaveAccessibleDescription('You are invited to manage the Profile “Robin”.')
    await user.click(review)

    expect(await screen.findByText("Kim invited you to manage Robin's Profile.")).toBeVisible()
    await waitFor(() => expect(marks).toEqual([{ notificationIds: ['to-manage-robin'], visit: 1 }]))
  })

  it.each<[string, Parameters<typeof invitationNotification>[0]]>([
    ['was answered', { resolution: 'DECIDED' }],
    ['was canceled', { resolution: 'WITHDRAWN' }],
    ['expired', { expiresAt: new Date(Date.now() - HOUR).toISOString() }],
  ])('shouldCountAnInvitationThatIsOverAsRead(%s)', async (_, over) => {
    serve(notificationsPage([invitationNotification(over)]))
    renderAppAt(NOTIFICATIONS)

    await screen.findByText('You are invited to manage the Profile “Robin”.')

    expect(screen.queryByRole('link', { name: 'Review' })).not.toBeInTheDocument()
    expect(screen.queryByText('Unread')).not.toBeInTheDocument()
  })

  it('shouldSayHowLongAgoAgainWhenTimePassesWithThePageOpen', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true })
    onTestFinished(() => void vi.useRealTimers())
    serve(
      notificationsPage([
        answerNotification({ latestEventAt: new Date(Date.now() - 10_000).toISOString() }),
      ]),
    )
    renderAppAt(NOTIFICATIONS)
    expect(await within(await screen.findByRole('listitem')).findByText('Just now')).toBeVisible()

    await act(() => vi.advanceTimersByTimeAsync(60_000))
    expect(await within(rows()[0]).findByText('1 minute ago')).toBeVisible()
    await act(() => vi.advanceTimersByTimeAsync(HOUR))

    expect(await within(rows()[0]).findByText('1 hour ago')).toBeVisible()
  })

  it('shouldTakeReviewAwayWhenAShareRequestsTimeRunsOutWithThePageOpen', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true })
    onTestFinished(() => void vi.useRealTimers())
    serve(
      notificationsPage([
        shareRequestNotification({ expiresAt: new Date(Date.now() + HOUR).toISOString() }),
      ]),
    )
    renderAppAt(NOTIFICATIONS)
    await screen.findByRole('link', { name: 'Review' })

    await act(() => vi.advanceTimersByTimeAsync(HOUR))

    await waitFor(() =>
      expect(screen.queryByRole('link', { name: 'Review' })).not.toBeInTheDocument(),
    )
    expect(screen.queryByText('Unread')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Mark all as read' })).not.toBeInTheDocument()
  })
  it('shouldMoveFocusToTheHeadingWhenTheShareRequestThePersonIsOnExpiresWithThePageOpen', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true })
    onTestFinished(() => void vi.useRealTimers())
    serve(
      notificationsPage([
        shareRequestNotification({ expiresAt: new Date(Date.now() + HOUR).toISOString() }),
      ]),
    )
    renderAppAt(NOTIFICATIONS)
    const review = await screen.findByRole('link', { name: 'Review' })
    act(() => review.focus())

    await act(() => vi.advanceTimersByTimeAsync(HOUR))

    await waitFor(() =>
      expect(screen.getByRole('heading', { level: 1, name: 'Notifications' })).toHaveFocus(),
    )
  })
})

describe('Reading Notifications', () => {
  it('shouldMarkAnUnreadNotificationWithoutColourAloneWhenItIsListed', async () => {
    serve(notificationsPage([shareRequestNotification({ unread: true }), answerNotification()]))
    renderAppAt(NOTIFICATIONS)

    await screen.findByText(SHARE_REQUEST_LINE)

    const [unread, read] = rows()
    expect(within(unread).getByText('Unread')).toBeInTheDocument()
    expect(within(unread).getByTestId('unread-mark')).toBeVisible()
    expect(within(read).queryByText('Unread')).not.toBeInTheDocument()
    expect(within(read).queryByTestId('unread-mark')).not.toBeInTheDocument()
  })

  it('shouldMarkNothingReadWhenTheListOpens', async () => {
    const page = notificationsPage([
      shareRequestNotification(),
      answerNotification({ unread: true }),
    ])
    const { socket, marks } = serve(page)
    let reads = 0
    server.use(
      graphql.query('Notifications', () => {
        reads += 1
        return HttpResponse.json({ data: page })
      }),
    )
    renderAppAt(NOTIFICATIONS)
    await screen.findByText(SHARE_REQUEST_LINE)
    await followingNotificationChanges(socket)

    await waitFor(() => expect(reads).toBe(2))

    expect(marks).toEqual([])
    expect(rows().every((row) => within(row).queryByTestId('unread-mark') !== null)).toBe(true)
  })

  it('shouldMarkOnlyTheOpenedRequestReadWhenTheReaderChoosesReview', async () => {
    server.use(
      graphql.query('PendingShareRequests', () =>
        HttpResponse.json({
          data: {
            householdShares: { edges: [], pageInfo: { hasNextPage: false, endCursor: null } },
          },
        }),
      ),
    )
    const { marks } = serve(
      notificationsPage([shareRequestNotification(), answerNotification({ unread: true })]),
    )
    const { user, router } = renderAppAt(NOTIFICATIONS)

    await user.click(await screen.findByRole('link', { name: 'Review' }))

    await waitFor(() =>
      expect(router.state.location.pathname).toBe('/settings/household/pending-share-requests'),
    )
    await waitFor(() =>
      expect(marks).toEqual([{ notificationIds: ['share-request-for-alex'], visit: 1 }]),
    )
  })

  it('shouldMarkOnlyShownUnreadNotificationsWhenThePersonMarksThemAll', async () => {
    const page = notificationsPage(
      [
        shareRequestNotification(),
        answerNotification(),
        answerNotification({ id: 'answer-for-mara', unread: true }),
      ],
      { hasNextPage: true },
    )
    serve(page)
    const marked: string[][] = []
    server.use(
      graphql.mutation('MarkNotificationsRead', ({ variables }) => {
        marked.push((variables as { input: { notificationIds: string[] } }).input.notificationIds)
        return HttpResponse.json({
          data: {
            markNotificationsRead: {
              __typename: 'MarkNotificationsReadPayload',
              unreadNotificationCount: 0,
              userErrors: [],
            },
          },
        })
      }),
    )
    const { user } = renderAppAt(NOTIFICATIONS)
    await screen.findByText(SHARE_REQUEST_LINE)

    await user.click(screen.getByRole('button', { name: 'Mark all as read' }))

    await waitFor(() => expect(marked).toEqual([['share-request-for-alex', 'answer-for-mara']]))
  })
  it('shouldShowNotificationsReadWhenTheMarkSucceedsWithoutASocketChange', async () => {
    serve(notificationsPage([shareRequestNotification(), answerNotification({ unread: true })]))
    const { user } = renderAppAt(NOTIFICATIONS)
    await screen.findByText(SHARE_REQUEST_LINE)

    await user.click(screen.getByRole('button', { name: 'Mark all as read' }))

    await waitFor(() => expect(screen.queryAllByText('Unread')).toHaveLength(0))
    expect(screen.queryByRole('button', { name: 'Mark all as read' })).not.toBeInTheDocument()
    expect(lines()).toEqual([SHARE_REQUEST_LINE, ANSWER_LINE])
  })

  it.each([
    {
      failure: 'a refusal',
      answer: () =>
        HttpResponse.json({
          data: {
            markNotificationsRead: {
              __typename: 'MarkNotificationsReadPayload',
              unreadNotificationCount: 2,
              userErrors: [
                {
                  __typename: 'NotificationIdCountOutOfRangeError',
                  message: 'Choose fewer notifications.',
                  inputPath: ['notificationIds'],
                },
              ],
            },
          },
        }),
      message: 'Choose fewer notifications.',
    },
    {
      failure: 'a network failure',
      answer: () => HttpResponse.error(),
      message: "Couldn't mark notifications as read.",
    },
    {
      failure: 'an answer without a result',
      answer: () => HttpResponse.json({ data: { markNotificationsRead: null } }),
      message: "Couldn't mark notifications as read.",
    },
  ])(
    'shouldKeepNotificationsUnreadAndAllowAnotherMarkWhenThereIs $failure',
    async ({ answer, message }) => {
      serve(notificationsPage([shareRequestNotification(), answerNotification({ unread: true })]))
      server.use(graphql.mutation('MarkNotificationsRead', answer, { once: true }))
      const { user } = renderAppAt(NOTIFICATIONS)
      await screen.findByText(SHARE_REQUEST_LINE)

      await user.click(screen.getByRole('button', { name: 'Mark all as read' }))

      expect(await screen.findByRole('alert')).toHaveTextContent(message)
      expect(screen.getAllByText('Unread')).toHaveLength(2)

      await user.click(screen.getByRole('button', { name: 'Mark all as read' }))

      await waitFor(() => expect(screen.queryAllByText('Unread')).toHaveLength(0))
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    },
  )

  it('shouldMarkEveryLoadedNotificationInBatchesOfAtMostOneHundredWhenTheReaderMarksAll', async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) =>
      answerNotification({ id: `news-${index + 1}`, message: `News ${index + 1}`, unread: true }),
    )
    const { marks } = serve()
    servePages(
      notificationsPage(firstPage, { hasNextPage: true }),
      notificationsPage(
        [answerNotification({ id: 'news-101', message: 'News 101', unread: true })],
        { from: 101 },
      ),
    )
    const { user } = renderAppAt(NOTIFICATIONS)
    await screen.findByText('News 100')
    await reachTheEndOfTheList()
    await screen.findByText('News 101')

    await user.click(screen.getByRole('button', { name: 'Mark all as read' }))

    await waitFor(() =>
      expect(marks.map(({ notificationIds }) => notificationIds.length)).toEqual([100, 1]),
    )
    expect(new Set(marks.flatMap(({ notificationIds }) => notificationIds)).size).toBe(101)
    expect(marks[0].notificationIds[0]).toBe('news-1')
    expect(marks[0].notificationIds[99]).toBe('news-100')
    expect(marks[1].notificationIds).toEqual(['news-101'])
  })

  it('shouldSendNoMarkOnceThePersonHasSignedOutWhenTheVisitStillHadMarksToSend', async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) =>
      answerNotification({ id: `news-${index + 1}`, message: `News ${index + 1}`, unread: true }),
    )
    serve()
    servePages(
      notificationsPage(firstPage, { hasNextPage: true }),
      notificationsPage(
        [answerNotification({ id: 'news-101', message: 'News 101', unread: true })],
        { from: 101 },
      ),
    )
    const session = { signedIn: true }
    const marks: { notificationIds: string[]; signedIn: boolean }[] = []
    // Hold the first batch until sign-out, leaving the second batch queued.
    const firstAnswer = deferred()
    onTestFinished(firstAnswer.resolve)
    const signedOut = deferred()
    server.use(
      http.post('/api/auth/refresh/revoke', () => {
        session.signedIn = false
        signedOut.resolve()
        return new HttpResponse(null, { status: 204 })
      }),
      http.post('/api/auth/login', () => {
        session.signedIn = true
        return HttpResponse.json({ accessTokenExpiresAt: '2026-08-06T12:10:00Z', scope: 'account' })
      }),
      graphql.mutation('MarkNotificationsRead', async ({ variables }) => {
        const { notificationIds } = (variables as { input: { notificationIds: string[] } }).input
        const { signedIn } = session
        marks.push({ notificationIds, signedIn })
        if (notificationIds.includes('news-1')) await firstAnswer.promise
        // The server refuses a mark sent while signed out. If that refusal arrives after the person
        // has signed in again, the app sends the person back to the sign-in page.
        if (!signedIn) {
          return Response.json({ code: 'AUTHENTICATION_REQUIRED' }, { status: 401 })
        }
        return HttpResponse.json({
          data: { markNotificationsRead: { unreadNotificationCount: 1, userErrors: [] } },
        })
      }),
    )
    const { user, router } = renderAppAt(NOTIFICATIONS)
    await screen.findByText('News 100')
    await reachTheEndOfTheList()
    await screen.findByText('News 101')
    await user.click(screen.getByRole('button', { name: 'Mark all as read' }))
    await waitFor(() =>
      expect(marks).toEqual([{ notificationIds: firstPage.map(({ id }) => id), signedIn: true }]),
    )

    await user.click(screen.getByRole('button', { name: /^Profile menu/ }))
    await user.click(await screen.findByRole('button', { name: 'Sign out' }))
    await signedOut.promise
    firstAnswer.resolve()
    // The second batch would go out as soon as the first settles.
    await signIn(user)
    await waitFor(() => {
      expect(router.state.location.pathname).not.toBe('/login')
      expect(router.state.status).toBe('idle')
    })

    expect(marks).toEqual([{ notificationIds: firstPage.map(({ id }) => id), signedIn: true }])
  })
})

describe('Older Notifications', () => {
  const NEWEST = notificationsPage([answerAbout('Alex'), answerAbout('Sam')], { hasNextPage: true })
  const OLDER = notificationsPage([answerAbout('Mara'), answerAbout('Leo')], { from: 3 })

  it('shouldLoadOlderNotificationsWhenTheEndOfTheListComesIntoView', async () => {
    serve()
    const reads = servePages(NEWEST, OLDER)
    renderAppAt(NOTIFICATIONS)
    await screen.findByText('The Profile “Alex” is now shared with “Cabin”.')

    await reachTheEndOfTheList()

    await screen.findByText('The Profile “Leo” is now shared with “Cabin”.')
    expect(lines()).toEqual([
      'The Profile “Alex” is now shared with “Cabin”.',
      'The Profile “Sam” is now shared with “Cabin”.',
      'The Profile “Mara” is now shared with “Cabin”.',
      'The Profile “Leo” is now shared with “Cabin”.',
    ])
    expect(reads).toContain('cursor-002')
    expect(screen.queryByTestId('older-notifications')).not.toBeInTheDocument()
  })

  it('shouldLoadOlderNotificationsWhenTheNewestPageHasNoneToShow', async () => {
    serve()
    servePages(
      notificationsPage([null], { hasNextPage: true }),
      notificationsPage([answerAbout('Mara'), answerAbout('Leo')], { from: 2 }),
    )
    renderAppAt(NOTIFICATIONS)

    await reachTheEndOfTheList()

    await screen.findByText('The Profile “Leo” is now shared with “Cabin”.')
    expect(lines()).toEqual([
      'The Profile “Mara” is now shared with “Cabin”.',
      'The Profile “Leo” is now shared with “Cabin”.',
    ])
    expect(screen.queryByText('No notifications.')).not.toBeInTheDocument()
  })

  it('shouldShowANotificationOnceWhenTheOlderPageRepeatsOneItShows', async () => {
    serve()
    servePages(NEWEST, notificationsPage([answerAbout('Sam'), answerAbout('Leo')], { from: 3 }))
    renderAppAt(NOTIFICATIONS)
    await screen.findByText('The Profile “Alex” is now shared with “Cabin”.')

    await reachTheEndOfTheList()

    await screen.findByText('The Profile “Leo” is now shared with “Cabin”.')
    expect(lines()).toEqual([
      'The Profile “Alex” is now shared with “Cabin”.',
      'The Profile “Sam” is now shared with “Cabin”.',
      'The Profile “Leo” is now shared with “Cabin”.',
    ])
  })

  it('shouldLoadTheOtherOlderNotificationsWhenTheServerHasNoTypeForTheKindOfOne', async () => {
    serve()
    server.use(
      graphql.query('Notifications', ({ variables }) =>
        (variables as { after?: string | null }).after
          ? withUntypedNodes(notificationsPage([null, answerAbout('Leo')], { from: 3 }))
          : HttpResponse.json({ data: NEWEST }),
      ),
    )
    renderAppAt(NOTIFICATIONS)
    await screen.findByText('The Profile “Alex” is now shared with “Cabin”.')

    await reachTheEndOfTheList()

    expect(await screen.findByText('The Profile “Leo” is now shared with “Cabin”.')).toBeVisible()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shouldOfferRetryWhenOlderNotificationsCannotLoad', async () => {
    serve()
    servePages(NEWEST, OLDER)
    const older = { failures: 1 }
    server.use(
      graphql.query('Notifications', ({ variables }) => {
        if (!(variables as { after?: string | null }).after || older.failures === 0) return
        older.failures -= 1
        return HttpResponse.json({ errors: [{ message: 'boom' }] })
      }),
    )
    const { user } = renderAppAt(NOTIFICATIONS)
    await screen.findByText('The Profile “Alex” is now shared with “Cabin”.')

    await reachTheEndOfTheList()

    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load older notifications.")
    expect(lines()).toHaveLength(2)
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('The Profile “Leo” is now shared with “Cabin”.')).toBeVisible()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shouldOfferNoRetryWhenTheListReadAgainHasNoOlderNotificationsLeft', async () => {
    serve()
    const newest = { page: NEWEST }
    server.use(
      graphql.query('Notifications', ({ variables }) =>
        (variables as { after?: string | null }).after
          ? HttpResponse.json({ errors: [{ message: 'boom' }] })
          : HttpResponse.json({ data: newest.page }),
      ),
    )
    renderAppAt(NOTIFICATIONS)
    await screen.findByText('The Profile “Alex” is now shared with “Cabin”.')
    await reachTheEndOfTheList()
    await screen.findByRole('alert')

    newest.page = notificationsPage([answerAbout('Alex')])
    comeBackOnline()

    await waitFor(() => expect(lines()).toHaveLength(1))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
  })

  it('shouldKeepTheOlderNotificationsItLoadedWhenTheListIsReadAgain', async () => {
    serve()
    const reads = servePages(NEWEST, OLDER)
    renderAppAt(NOTIFICATIONS)
    await screen.findByText('The Profile “Alex” is now shared with “Cabin”.')
    await reachTheEndOfTheList()
    await screen.findByText('The Profile “Leo” is now shared with “Cabin”.')

    comeBackOnline()

    await waitFor(() => expect(reads.filter((after) => after === null)).toHaveLength(2))
    await waitFor(() =>
      expect(lines()).toEqual([
        'The Profile “Alex” is now shared with “Cabin”.',
        'The Profile “Sam” is now shared with “Cabin”.',
        'The Profile “Mara” is now shared with “Cabin”.',
        'The Profile “Leo” is now shared with “Cabin”.',
      ]),
    )
  })

  it('shouldAddNoOlderPageWhenTheListReadAgainEndsElsewhereBeforeItArrives', async () => {
    const { socket } = serve()
    const late = heldAnswer(OLDER)
    onTestFinished(late.release)
    const older = { calls: 0 }
    const newest = { page: NEWEST }
    server.use(
      graphql.query('Notifications', ({ variables }) => {
        if (!(variables as { after?: string | null }).after) {
          return HttpResponse.json({ data: newest.page })
        }
        older.calls += 1
        return late.answer()
      }),
    )
    renderAppAt(NOTIFICATIONS)
    await screen.findByText('The Profile “Alex” is now shared with “Cabin”.')
    await followingNotificationChanges(socket)
    await reachTheEndOfTheList()
    await waitFor(() => expect(older.calls).toBe(1))

    // Sam's news and everything older were deleted, which no change says: the list read again ends
    // at Alex, and only then does the older page asked for after Sam answer.
    newest.page = notificationsPage([answerAbout('Alex')])
    comeBackOnline()
    await waitFor(() => expect(lines()).toEqual(['The Profile “Alex” is now shared with “Cabin”.']))
    const answered = answerDelivered('Notifications')
    late.release()
    await answered
    // News that arrives after the older page answered: once it shows, that answer was handled.
    const sentinel = answerNotification({
      id: 'answer-for-sam',
      message: 'The Profile “Sam” is now shared with “Lake House”.',
    })
    socket.publish('NotificationsChanged', notificationsChanged([notificationEdge(sentinel, 0)]))
    await screen.findByText('The Profile “Sam” is now shared with “Lake House”.')

    expect(lines()).toEqual([
      'The Profile “Sam” is now shared with “Lake House”.',
      'The Profile “Alex” is now shared with “Cabin”.',
    ])
  })

  it('shouldAskFromTheNewEndWhenTheOlderPageOfAnEarlierEndFailedFirst', async () => {
    const { after, failure } = await openAListThatEndsElsewhereWhileAnOlderPageIsOnItsWay()
    const answered = answerDelivered('Notifications')
    failure.resolve()
    await answered
    await expect(screen.findByRole('alert', {}, { timeout: 200 })).rejects.toThrow()

    await reachTheEndOfTheList()

    expect(await screen.findByText('The Profile “Leo” is now shared with “Cabin”.')).toBeVisible()
    expect(after).toHaveLength(2)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shouldSayNothingOfAnOlderPageThatFailsOnceTheListEndsElsewhere', async () => {
    const { failure } = await openAListThatEndsElsewhereWhileAnOlderPageIsOnItsWay()

    await reachTheEndOfTheList()
    await screen.findByText('The Profile “Leo” is now shared with “Cabin”.')
    const answered = answerDelivered('Notifications')
    failure.resolve()
    await answered

    await expect(screen.findByRole('alert', {}, { timeout: 200 })).rejects.toThrow()
  })

  /**
   * Opens the page and asks for the older page, which then fails once `failure` resolves. Before it
   * does, more arrived than one page holds, so the list starts anew and ends after Ana's news.
   */
  async function openAListThatEndsElsewhereWhileAnOlderPageIsOnItsWay() {
    serve()
    const failure = deferred()
    onTestFinished(failure.resolve)
    const after = [] as string[]
    const newest = { page: NEWEST }
    const stillMore = notificationsPage([answerAbout('Leo')], { from: 3, hasNextPage: true })
    server.use(
      graphql.query('Notifications', async ({ variables }) => {
        const cursor = (variables as { after?: string | null }).after
        if (!cursor) return HttpResponse.json({ data: newest.page })
        after.push(cursor)
        if (after.length > 1) return HttpResponse.json({ data: stillMore })
        await failure.promise
        return HttpResponse.json({ errors: [{ message: 'boom' }] })
      }),
    )
    renderAppAt(NOTIFICATIONS)
    await screen.findByText('The Profile “Alex” is now shared with “Cabin”.')
    await reachTheEndOfTheList()
    await waitFor(() => expect(after).toHaveLength(1))
    newest.page = notificationsPage([answerAbout('Ana')], { from: 0, hasNextPage: true })
    comeBackOnline()
    await waitFor(() => expect(lines()).toHaveLength(1))
    return { after, failure }
  }

  it('shouldShowOnlyTheNewestPageWhenThePersonReturns', async () => {
    serve()
    servePages(NEWEST, OLDER)
    const { user } = renderAppAt(NOTIFICATIONS)
    await screen.findByText('The Profile “Alex” is now shared with “Cabin”.')
    await reachTheEndOfTheList()
    await screen.findByText('The Profile “Leo” is now shared with “Cabin”.')

    await leaveForHome(user, NOTIFICATIONS_PAGE)
    await returnThroughTheProfileMenu(user, NOTIFICATIONS_PAGE)

    await screen.findByText('The Profile “Alex” is now shared with “Cabin”.')
    expect(lines()).toEqual([
      'The Profile “Alex” is now shared with “Cabin”.',
      'The Profile “Sam” is now shared with “Cabin”.',
    ])
  })

  describe('while a read of an earlier visit is on its way', () => {
    /**
     * Opens the page and asks for the older page while Mara's news is unread, and holds that read
     * at the server. Mara's news is read elsewhere before the person returns to this page.
     * Returns the held read of the first visit.
     */
    async function returnWhileTheFirstVisitsReadIsHeld() {
      serve()
      const stored = {
        older: notificationsPage([{ ...answerAbout('Mara'), unread: true }, answerAbout('Leo')], {
          from: 3,
        }),
      }
      const olderReads = readsThatCanBeHeld(() => stored.older)
      server.use(
        graphql.query('Notifications', ({ variables }) =>
          (variables as { after?: string | null }).after
            ? olderReads.resolver()
            : HttpResponse.json({ data: NEWEST }),
        ),
      )
      const { user } = renderAppAt(NOTIFICATIONS)
      await screen.findByText('The Profile “Alex” is now shared with “Cabin”.')
      const firstVisitsRead = olderReads.holdNext()
      onTestFinished(firstVisitsRead.release)
      await reachTheEndOfTheList()
      await firstVisitsRead.arrived

      await leaveForHome(user, NOTIFICATIONS_PAGE)
      stored.older = OLDER
      await returnThroughTheProfileMenu(user, NOTIFICATIONS_PAGE)
      await screen.findByText('The Profile “Alex” is now shared with “Cabin”.')
      return firstVisitsRead
    }

    // The current visit sees the stored read state of the older page.
    async function expectMarasNewsAsThisVisitMarkedIt() {
      await screen.findByText('The Profile “Leo” is now shared with “Cabin”.')
      const mara = rows()[2]
      expect(mara).toHaveTextContent('The Profile “Mara” is now shared with “Cabin”.')
      expect(within(mara).queryByText('Unread')).not.toBeInTheDocument()
    }

    it('shouldShowOlderNotificationsAsThisVisitReadsThemWhenAnEarlierVisitsReadAnswersLate', async () => {
      const firstVisitsRead = await returnWhileTheFirstVisitsReadIsHeld()

      firstVisitsRead.release()
      await reachTheEndOfTheList()

      await expectMarasNewsAsThisVisitMarkedIt()
    })

    it('shouldShowOlderNotificationsAsThisVisitReadsThemWhenThisVisitAsksBeforeAnEarlierVisitsReadAnswers', async () => {
      const firstVisitsRead = await returnWhileTheFirstVisitsReadIsHeld()

      await reachTheEndOfTheList()
      firstVisitsRead.release()

      await expectMarasNewsAsThisVisitMarkedIt()
    })
  })

  it('shouldLoadOlderNotificationsWhenEveryLoadedOneLeavesTheList', async () => {
    const { socket } = serve()
    servePages(NEWEST, OLDER)
    renderAppAt(NOTIFICATIONS)
    await screen.findByText('The Profile “Alex” is now shared with “Cabin”.')
    await followingNotificationChanges(socket)

    socket.publish(
      'NotificationsChanged',
      notificationsChanged([
        removedFromList(answerAbout('Alex').id),
        removedFromList(answerAbout('Sam').id),
      ]),
    )
    // With every loaded row gone, the page shows no empty list, and it does not say there are none.
    await waitFor(() =>
      expect(screen.queryByRole('list', { name: 'Notifications' })).not.toBeInTheDocument(),
    )
    expect(screen.queryByText('No notifications.')).not.toBeInTheDocument()
    await reachTheEndOfTheList()

    await screen.findByText('The Profile “Leo” is now shared with “Cabin”.')
    expect(lines()).toEqual([
      'The Profile “Mara” is now shared with “Cabin”.',
      'The Profile “Leo” is now shared with “Cabin”.',
    ])
  })

  it('shouldShowAnOlderNotificationInItsPlaceWhenItChangesAfterEveryLoadedOneLeft', async () => {
    const { socket } = serve()
    servePages(NEWEST, OLDER)
    renderAppAt(NOTIFICATIONS)
    await screen.findByText('The Profile “Alex” is now shared with “Cabin”.')
    await followingNotificationChanges(socket)
    socket.publish(
      'NotificationsChanged',
      notificationsChanged([
        removedFromList(answerAbout('Alex').id),
        removedFromList(answerAbout('Sam').id),
      ]),
    )
    await waitFor(() =>
      expect(screen.queryByRole('list', { name: 'Notifications' })).not.toBeInTheDocument(),
    )

    // Another device marks Leo's news read, on the page after the loaded one. Nora's news arrives
    // next, so its row shows that the page has taken Leo's change.
    const leo = answerAbout('Leo')
    socket.publish('NotificationsChanged', notificationsChanged([notificationEdge(leo, 4)]))
    const nora = { ...answerAbout('Nora'), unread: true }
    socket.publish('NotificationsChanged', notificationsChanged([notificationEdge(nora, 0)]))
    await screen.findByText('The Profile “Nora” is now shared with “Cabin”.')
    await reachTheEndOfTheList()

    await screen.findByText('The Profile “Mara” is now shared with “Cabin”.')
    expect(lines()).toEqual([
      'The Profile “Nora” is now shared with “Cabin”.',
      'The Profile “Mara” is now shared with “Cabin”.',
      'The Profile “Leo” is now shared with “Cabin”.',
    ])
  })
})

describe('Notifications as they change elsewhere', () => {
  async function openWithAShareRequest(page = notificationsPage([shareRequestNotification()])) {
    const { socket } = serve(page)
    const rendered = renderAppAt(NOTIFICATIONS)
    await screen.findByText(SHARE_REQUEST_LINE)
    await followingNotificationChanges(socket)
    return { socket, ...rendered }
  }

  const leo = answerNotification({ unread: true })

  it('shouldListANotificationFirstWhenItArrivesWhileThePageIsOpen', async () => {
    const { socket } = await openWithAShareRequest()

    socket.publish('NotificationsChanged', notificationsChanged([notificationEdge(leo, 0)], 2))

    await waitFor(() => expect(lines()).toEqual([ANSWER_LINE, SHARE_REQUEST_LINE]))
    expect(within(rows()[0]).getByText('Unread')).toBeInTheDocument()
  })

  it('shouldKeepFocusWhereThePersonIsWhenANotificationArrives', async () => {
    const { socket } = await openWithAShareRequest()
    const review = screen.getByRole('link', { name: 'Review' })
    act(() => review.focus())

    socket.publish('NotificationsChanged', notificationsChanged([notificationEdge(leo, 0)]))

    await screen.findByText(ANSWER_LINE)
    expect(review).toHaveFocus()
  })

  function expectFocusOnTheHeading() {
    return waitFor(() =>
      expect(screen.getByRole('heading', { level: 1, name: 'Notifications' })).toHaveFocus(),
    )
  }

  it('shouldMoveFocusToTheHeadingWhenTheReviewThePersonIsOnIsDecidedElsewhere', async () => {
    const { socket } = await openWithAShareRequest()
    act(() => screen.getByRole('link', { name: 'Review' }).focus())
    const accepted = shareRequestNotification({
      message: ACCEPTED_LINE,
      unread: false,
      resolution: 'DECIDED',
    })

    socket.publish('NotificationsChanged', notificationsChanged([notificationEdge(accepted, 1)]))

    await within(rows()[0]).findByText(ACCEPTED_LINE)
    await expectFocusOnTheHeading()
  })

  it('shouldMoveFocusToTheHeadingWhenTheNotificationThePersonIsOnLeavesTheList', async () => {
    const { socket } = await openWithAShareRequest()
    act(() => screen.getByRole('link', { name: 'Review' }).focus())

    socket.publish(
      'NotificationsChanged',
      notificationsChanged([removedFromList(shareRequestNotification().id)]),
    )

    await screen.findByText('No notifications.')
    await expectFocusOnTheHeading()
  })

  it('shouldSayHowARequestEndedWhenItIsDecidedElsewhere', async () => {
    const { socket } = await openWithAShareRequest()
    const accepted = shareRequestNotification({
      message: ACCEPTED_LINE,
      unread: false,
      resolution: 'DECIDED',
    })

    socket.publish('NotificationsChanged', notificationsChanged([notificationEdge(accepted, 1)]))

    expect(await within(rows()[0]).findByText(ACCEPTED_LINE)).toBeVisible()
    expect(screen.queryByRole('link', { name: 'Review' })).not.toBeInTheDocument()
    expect(within(rows()[0]).queryByText('Unread')).not.toBeInTheDocument()
  })

  it('shouldTakeANotificationOutWhenItLeavesTheList', async () => {
    const { socket } = await openWithAShareRequest(
      notificationsPage([shareRequestNotification(), answerNotification()]),
    )

    socket.publish(
      'NotificationsChanged',
      notificationsChanged([removedFromList(shareRequestNotification().id)]),
    )

    await waitFor(() => expect(lines()).toEqual([ANSWER_LINE]))
  })

  // The change's error reads the list again; held, that answer cannot hide what the change did.
  async function openWithTheNextReadHeld(page: NotificationsQuery) {
    const { socket } = serve()
    const reads = readsThatCanBeHeld(() => page)
    server.use(graphql.query('Notifications', reads.resolver))
    renderAppAt(NOTIFICATIONS)
    await screen.findByText(SHARE_REQUEST_LINE)
    await followingNotificationChanges(socket)
    onTestFinished(reads.holdNext().release)
    return socket
  }

  function unread(...path: (string | number)[]) {
    return [{ message: 'Could not be read.', path: ['notificationsChanged', ...path] }]
  }

  it('shouldKeepTheListWhenAChangeArrivesWithNoPlacesRead', async () => {
    const socket = await openWithTheNextReadHeld(notificationsPage([shareRequestNotification()]))

    socket.publish('NotificationsChanged', {
      ...notificationsChanged(null, 1),
      errors: unread('notifications'),
    })
    socket.publish('NotificationsChanged', notificationsChanged([notificationEdge(leo, 0)]))

    await screen.findByText(ANSWER_LINE)
    expect(lines()).toEqual([ANSWER_LINE, SHARE_REQUEST_LINE])
  })

  it('shouldKeepANotificationAndApplyTheRestWhenItsPlaceArrivesUnread', async () => {
    const mara = answerAbout('Mara')
    const socket = await openWithTheNextReadHeld(
      notificationsPage([shareRequestNotification(), mara]),
    )

    socket.publish('NotificationsChanged', {
      ...notificationsChanged([null, removedFromList(mara.id), notificationEdge(leo, 0)]),
      errors: unread('notifications', 0),
    })

    await screen.findByText(ANSWER_LINE)
    expect(lines()).toEqual([ANSWER_LINE, SHARE_REQUEST_LINE])
  })

  it('shouldKeepTheListCurrentWhenAChangeNamesANotificationOfAKindWithoutAType', async () => {
    const { socket } = await openWithAShareRequest()
    const mara = answerAbout('Mara')
    // The change reports an error, so the page reads again, and that answer has the same null node.
    server.use(
      graphql.query('Notifications', () =>
        withUntypedNodes(notificationsPage([null, mara, leo, shareRequestNotification()])),
      ),
    )

    socket.publish('NotificationsChanged', {
      ...notificationsChanged([notificationEdge(null, 0), notificationEdge(leo, 0)]),
      errors: [
        {
          message: 'No type.',
          path: ['notificationsChanged', 'notifications', 0, 'node'],
        },
      ],
    })

    await waitFor(() => expect(lines()).toEqual([mara.message, ANSWER_LINE, SHARE_REQUEST_LINE]))
  })

  it('shouldLeaveOutAChangeWhenItSortsBelowTheLoadedPages', async () => {
    const { socket } = await openWithAShareRequest(
      notificationsPage([shareRequestNotification()], { hasNextPage: true }),
    )
    const older = answerNotification({
      id: 'older',
      message: 'The Profile “Mara” is now shared with “Lake House”.',
    })

    socket.publish(
      'NotificationsChanged',
      notificationsChanged([notificationEdge(older, 5), notificationEdge(leo, 0)]),
    )

    await waitFor(() => expect(lines()).toEqual([ANSWER_LINE, SHARE_REQUEST_LINE]))
  })

  it('shouldListANotificationInsideTheLoadedPagesWhenItArrivesAfterTheLastLoadedOneMoved', async () => {
    const [alex, sam, mara] = ['Alex', 'Sam', 'Mara'].map(answerAbout)
    const { notifications } = notificationsPage([alex, sam], { hasNextPage: true })
    const { socket } = serve({
      notifications: {
        ...notifications,
        edges: [notificationEdge(alex, 1), notificationEdge(sam, 3)],
        pageInfo: { ...notifications.pageInfo, endCursor: 'cursor-003' },
      },
    })
    renderAppAt(NOTIFICATIONS)
    await screen.findByText(sam.message)
    await followingNotificationChanges(socket)
    // Sam's news is updated in place, so it moves to the top. The next page still starts after
    // where it was.
    socket.publish('NotificationsChanged', notificationsChanged([notificationEdge(sam, 0)]))
    await waitFor(() => expect(lines()).toEqual([sam.message, alex.message]))

    // Mara's news commits after the list was read, with a time between Alex's and Sam's old one.
    socket.publish('NotificationsChanged', notificationsChanged([notificationEdge(mara, 2)]))

    await waitFor(() => expect(lines()).toEqual([sam.message, alex.message, mara.message]))
  })

  it('shouldReadTheListAgainWhenItStartsFollowingChanges', async () => {
    const { socket } = serve()
    // Leo's news commits between the first read and the subscription, which misses it.
    const reads = answersInTurn(
      answerWith(notificationsPage([shareRequestNotification()])),
      answerWith(notificationsPage([leo, shareRequestNotification()], { from: 0 })),
    )
    server.use(graphql.query('Notifications', reads.resolver))
    renderAppAt(NOTIFICATIONS)

    await followingNotificationChanges(socket)

    await waitFor(() => expect(lines()).toEqual([ANSWER_LINE, SHARE_REQUEST_LINE]))
  })

  it('shouldFollowAgainAndListWhatItMissedWhenTheServerEndsTheChangesWithAnOverflow', async () => {
    const { socket } = await openWithAShareRequest()
    const mara = answerAbout('Mara')
    const subscribes = () =>
      socket.state.subscribes.filter((name) => name === 'NotificationsChanged').length
    const before = subscribes()
    server.use(
      // Only a read sent after the page has subscribed again lists what it missed.
      graphql.query('Notifications', () =>
        HttpResponse.json({
          data: notificationsPage(
            subscribes() > before
              ? [leo, shareRequestNotification()]
              : [shareRequestNotification()],
          ),
        }),
      ),
    )

    socket.reject('NotificationsChanged', {
      message: 'Too many changes',
      extensions: { code: 'SUBSCRIPTION_OVERFLOW' },
    })

    await waitFor(() => expect(lines()).toEqual([ANSWER_LINE, SHARE_REQUEST_LINE]), {
      timeout: SOCKET_RECONNECT_DEADLINE_MS,
    })
    socket.publish('NotificationsChanged', notificationsChanged([notificationEdge(mara, 0)]))
    await waitFor(() => expect(lines()).toEqual([mara.message, ANSWER_LINE, SHARE_REQUEST_LINE]))
  })

  describe('while a read of the list is on its way', () => {
    const MARA_LINE = 'The Profile “Mara” is now shared with “Cabin”.'

    // The list the server holds; each read answers with it as it stood when the read arrived.
    async function openWithAReadOnItsWay() {
      const held = { page: notificationsPage([shareRequestNotification()], { from: 10 }) }
      const { socket } = serve()
      const reads = readsThatCanBeHeld(() => held.page)
      server.use(graphql.query('Notifications', reads.resolver))
      renderAppAt(NOTIFICATIONS)
      await screen.findByText(SHARE_REQUEST_LINE)
      await followingNotificationChanges(socket)
      // Mara's news shows that the held read has answered.
      held.page = notificationsPage([answerAbout('Mara'), shareRequestNotification()], { from: 9 })
      const read = reads.holdNext()
      comeBackOnline()
      await read.arrived
      return { socket, release: read.release }
    }

    it('shouldKeepTheChangesThatArrivedWhenAReadSentBeforeThemAnswers', async () => {
      const { socket, release } = await openWithAReadOnItsWay()

      socket.publish('NotificationsChanged', notificationsChanged([notificationEdge(leo, 8)]))
      await screen.findByText(ANSWER_LINE)
      const withdrawn = shareRequestNotification({
        message: CANCELED_LINE,
        resolution: 'WITHDRAWN',
        unread: false,
      })
      socket.publish(
        'NotificationsChanged',
        notificationsChanged([notificationEdge(withdrawn, 10)]),
      )
      await screen.findByText(CANCELED_LINE)
      release()

      await screen.findByText(MARA_LINE)
      expect(lines()).toEqual([ANSWER_LINE, MARA_LINE, CANCELED_LINE])
      expect(screen.queryByRole('link', { name: 'Review' })).not.toBeInTheDocument()
    })
  })
})
