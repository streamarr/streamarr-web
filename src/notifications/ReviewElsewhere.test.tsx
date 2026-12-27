import { screen, waitFor, within } from '@testing-library/react'
import { graphql, HttpResponse, http } from 'msw'
import { describe, expect, it, onTestFinished } from 'vitest'
import { answerDelivered, heldAnswer } from '../test/graphqlResponses'
import { CABIN, serveHouseholdSession, SMITH_FAMILY } from '../test/householdSession'
import {
  answerNotification,
  followingNotificationChanges,
  notificationEdge,
  notificationsChanged,
  notificationsPage,
  shareRequestNotification,
} from '../test/notificationFixtures'
import { renderAppAt } from '../test/render'
import { server } from '../test/server'

const PENDING_SHARE_REQUESTS = '/settings/household/pending-share-requests'
const REVIEW = 'Review in Smith Family'

/**
 * An admin of Smith Family who watches in Cabin and is told of a share request; `marked` is what
 * they read.
 */
function serveVisitingAdmin(options: Parameters<typeof serveHouseholdSession>[0] = {}) {
  const session = serveHouseholdSession({ watchingIn: CABIN, ...options })
  const marked: { ids: string[]; watchingIn: string }[] = []
  server.use(
    graphql.query('Notifications', () =>
      HttpResponse.json({
        data: notificationsPage([shareRequestNotification(), answerNotification({ unread: true })]),
      }),
    ),
    graphql.mutation('MarkNotificationsRead', ({ variables }) => {
      const { notificationIds } = (variables as { input: { notificationIds: string[] } }).input
      marked.push({ ids: notificationIds, watchingIn: session.household.name })
      return HttpResponse.json({
        data: { markNotificationsRead: { unreadNotificationCount: 1, userErrors: [] } },
      })
    }),
  )
  return { session, marked }
}

function refuseTheHousehold(status: number, body: { code: string; message?: string }) {
  server.use(http.post('/api/auth/select-household', () => HttpResponse.json(body, { status })))
}

describe('Review while the admin visits another Household', () => {
  it('shouldSwitchToTheirHouseholdAndOpenTheRequest', async () => {
    const { session, marked } = serveVisitingAdmin()
    const { user, router } = renderAppAt('/notifications')
    const review = await screen.findByRole('button', { name: REVIEW })
    expect(review).toHaveAccessibleDescription(shareRequestNotification().message)
    expect(screen.queryByRole('link', { name: 'Review' })).not.toBeInTheDocument()

    await user.click(review)

    expect(
      await screen.findByRole('heading', { level: 1, name: 'Pending share requests' }),
    ).toBeVisible()
    expect(router.state.location.pathname).toBe(PENDING_SHARE_REQUESTS)
    expect(session).toMatchObject({
      household: SMITH_FAMILY,
      profileId: 'p-alex',
      refusedReads: [],
    })
    await waitFor(() =>
      expect(marked).toEqual([{ ids: ['share-request-for-alex'], watchingIn: 'Smith Family' }]),
    )
    router.history.back()
    await waitFor(() => expect(router.state.location.pathname).toBe('/notifications'))
    expect(await screen.findByRole('link', { name: 'Review' })).toHaveAttribute(
      'href',
      PENDING_SHARE_REQUESTS,
    )
  })

  it('shouldKeepANewerCountWhenTheMarkOfTheRequestAnswersAfterIt', async () => {
    const { session } = serveVisitingAdmin()
    const mark = heldAnswer({
      markNotificationsRead: { unreadNotificationCount: 1, userErrors: [] },
    })
    onTestFinished(mark.release)
    const count = { unread: 2, marks: 0 }
    server.use(
      graphql.mutation('MarkNotificationsRead', () => {
        count.marks += 1
        return mark.answer()
      }),
      graphql.query('UnreadNotificationCount', () =>
        HttpResponse.json({ data: { unreadNotificationCount: count.unread } }),
      ),
    )
    const { user } = renderAppAt('/notifications')
    await user.click(await screen.findByRole('button', { name: REVIEW }))
    await screen.findByRole('heading', { level: 1, name: 'Pending share requests' })
    await waitFor(() => expect(count.marks).toBe(1))
    await followingNotificationChanges(session.socket)
    await user.click(await screen.findByRole('button', { name: /^Profile menu/ }))
    await screen.findByRole('button', { name: 'Notifications, 2 unread' })

    // The mark of the request arrives live, and another tab then marks what was left.
    count.unread = 0
    const read = [
      shareRequestNotification({ unread: false }),
      answerNotification({ unread: false }),
    ]
    read.forEach((node, at) => {
      const change = notificationsChanged([notificationEdge(node, at + 1)], read.length - 1 - at)
      session.socket.publish('NotificationsChanged', change)
    })
    await screen.findByRole('button', { name: 'Notifications' })
    const answered = answerDelivered('MarkNotificationsRead')
    mark.release()
    await answered

    await expect(
      screen.findByRole('button', { name: 'Notifications, 1 unread' }, { timeout: 200 }),
    ).rejects.toThrow()
    expect(screen.getByRole('button', { name: 'Notifications' })).toBeVisible()
  })

  it('shouldOpenTheRequestAfterThePinWhenTheProfileHasOne', async () => {
    const { session } = serveVisitingAdmin({ alex: { pinConfigured: true } })
    const { user, router } = renderAppAt('/notifications')

    await user.click(await screen.findByRole('button', { name: REVIEW }))
    expect(await screen.findByRole('heading', { name: /enter alex/i })).toBeVisible()
    expect(router.state.location.search).toEqual({
      profile: 'p-alex',
      redirect: PENDING_SHARE_REQUESTS,
    })
    await user.type(screen.getByLabelText('PIN'), '4242')
    await user.click(screen.getByRole('button', { name: 'Unlock' }))

    expect(
      await screen.findByRole('heading', { level: 1, name: 'Pending share requests' }),
    ).toBeVisible()
    expect(session).toMatchObject({ household: SMITH_FAMILY, profileId: 'p-alex' })
  })

  it('shouldSayWhyBesideTheRequestAndLeaveItUnreadWhenTheServerRefusesTheSwitch', async () => {
    const { session, marked } = serveVisitingAdmin()
    refuseTheHousehold(403, {
      code: 'HOUSEHOLD_ACCESS_DENIED',
      message: 'You may not use that Household.',
    })
    const { user, router } = renderAppAt('/notifications')
    const review = await screen.findByRole('button', { name: REVIEW })

    await user.click(review)

    const [request, news] = within(
      screen.getByRole('list', { name: 'Notifications' }),
    ).getAllByRole('listitem')
    expect(await within(request).findByRole('alert')).toHaveTextContent(
      'You may not use that Household.',
    )
    expect(within(news).queryByRole('alert')).not.toBeInTheDocument()
    expect(review).toHaveFocus()
    expect(router.state.location.pathname).toBe('/notifications')
    expect(session.household).toEqual(CABIN)
    expect(marked).toEqual([])
  })

  it('shouldBringThePersonToTheRequestOnceTheySignInWhenTheSessionHasEnded', async () => {
    const { marked } = serveVisitingAdmin()
    refuseTheHousehold(401, { code: 'AUTHENTICATION_REQUIRED' })
    const { user, router } = renderAppAt('/notifications')

    await user.click(await screen.findByRole('button', { name: REVIEW }))

    await waitFor(() => expect(router.state.location.pathname).toBe('/login'))
    expect(router.state.location.search).toEqual({ redirect: PENDING_SHARE_REQUESTS })
    expect(await screen.findByRole('button', { name: 'Sign in' })).toBeVisible()
    expect(marked).toEqual([])
  })

  it('shouldOfferNoSwitchWhenTheAccountNoLongerAdministersItsHousehold', async () => {
    serveVisitingAdmin({ role: 'MEMBER' })
    renderAppAt('/notifications')

    expect(await screen.findByRole('link', { name: 'Review' })).toHaveAttribute(
      'href',
      PENDING_SHARE_REQUESTS,
    )
    expect(screen.queryByRole('button', { name: REVIEW })).not.toBeInTheDocument()
  })
})
