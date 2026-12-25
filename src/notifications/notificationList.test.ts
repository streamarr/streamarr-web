import { describe, expect, it } from 'vitest'
import {
  answerNotification,
  notificationEdge,
  notificationsPage,
} from '../test/notificationFixtures'
import { createLoadedPages, keepOlderPages } from './notificationList'

describe('createLoadedPages', () => {
  it('shouldPlaceAChangeAboveTheEndCursorWhenTheLoadedRowAtTheEndCursorMoved', () => {
    const [alex, sam, mara] = ['alex', 'sam', 'mara'].map((id) => answerNotification({ id }))
    const { notifications } = notificationsPage([alex, sam], { hasNextPage: true })
    const loaded = {
      ...notifications,
      edges: [notificationEdge(alex, 1), notificationEdge(sam, 3)],
      pageInfo: { ...notifications.pageInfo, endCursor: 'cursor-003' },
    }
    const pages = createLoadedPages()

    const samMoved = pages.withChange(loaded, { ...notificationEdge(sam, 0), node: sam })
    const maraArrived = pages.withChange(samMoved, { ...notificationEdge(mara, 2), node: mara })

    expect(maraArrived.edges.map((edge) => edge?.node?.id)).toEqual(['sam', 'alex', 'mara'])
  })
})

describe('keepOlderPages', () => {
  const idOf = (edge: { node: { id: string } | null }) => edge.node?.id
  const pageOf = (ids: string[], options: { from: number; hasNextPage: boolean }) =>
    notificationsPage(
      ids.map((id) => answerNotification({ id })),
      options,
    ).notifications

  it('shouldKeepWhatTheReaderScrolledThroughWhenTheNewestPageStillReachesIt', () => {
    const loaded = pageOf(['alex', 'sam', 'mara', 'leo'], { from: 3, hasNextPage: false })
    const newest = pageOf(['robin', 'toni', 'alex'], { from: 1, hasNextPage: true })

    const kept = keepOlderPages(loaded, newest, idOf)

    expect(kept.edges.map((edge) => edge?.node?.id)).toEqual([
      'robin',
      'toni',
      'alex',
      'sam',
      'mara',
      'leo',
    ])
    expect(kept.pageInfo).toEqual(loaded.pageInfo)
  })

  it('shouldStartFromTheNewestPageWhenMoreArrivedThanItHolds', () => {
    const loaded = pageOf(['alex', 'sam'], { from: 5, hasNextPage: false })
    const newest = pageOf(['robin', 'toni'], { from: 1, hasNextPage: true })

    const kept = keepOlderPages(loaded, newest, idOf)

    expect(kept.edges.map((edge) => edge?.node?.id)).toEqual(['robin', 'toni'])
    expect(kept.pageInfo).toEqual(newest.pageInfo)
  })
})
