import { describe, expect, it } from 'vitest'
import {
  answerNotification,
  notificationEdge,
  notificationsPage,
} from '../test/notificationFixtures'
import { createLoadedPages } from './notificationList'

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
