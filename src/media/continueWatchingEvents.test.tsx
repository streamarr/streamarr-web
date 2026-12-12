import { act, screen, waitFor } from '@testing-library/react'
import { graphql, HttpResponse } from 'msw'
import { describe, expect, it } from 'vitest'
import { continueWatchingQuery } from './watchStateLists'
import {
  watchingMovie,
  watchingEpisode,
  watchingConnection,
  watchingChange,
} from '../test/continueWatchingFixtures'
import { serveGraphqlSocket } from '../test/graphqlSocket'
import { meFixture, profileFixture } from '../test/meFixture'
import { renderAppAt } from '../test/render'
import { server } from '../test/server'

describe('Continue Watching event cards', () => {
  it('shouldShowChangesReceivedWhileAwayWhenTheReturnReadFails', async () => {
    const item = watchingMovie({ id: 'started', orderKey: '10' })
    const me = meFixture({ scope: 'profile', profiles: [profileFixture({ selected: true })] })
    let reads = 0
    server.use(
      graphql.query('Me', () => HttpResponse.json({ data: { me } })),
      graphql.query('Libraries', () => HttpResponse.json({ data: { libraries: [] } })),
      graphql.query('ContinueWatching', () => {
        reads++
        return HttpResponse.json({ data: { continueWatching: watchingConnection([]) } })
      }),
    )
    const socket = serveGraphqlSocket()
    const { router, apolloClient } = renderAppAt('/')
    await screen.findByText('Ask your server admin to add a library.')
    await waitFor(() => expect(reads).toBe(2))
    await act(async () => {
      await router.navigate({ to: '/select-profile' })
    })
    socket.publish('WatchStateChanged', {
      data: {
        watchStateChanged: {
          __typename: 'WatchStateChange',
          items: [item],
          continueWatching: [watchingChange(item, '10')],
        },
      },
    })
    await waitFor(() =>
      expect(
        apolloClient.readQuery(continueWatchingQuery)?.continueWatching.edges[0]?.node?.id,
      ).toBe('started'),
    )
    server.use(graphql.query('ContinueWatching', () => HttpResponse.error()))
    await act(async () => {
      await router.navigate({ to: '/' })
    })
    expect(await screen.findByRole('link', { name: /started/ })).toBeVisible()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it.each([
    ['Movie', watchingMovie],
    ['Episode', watchingEpisode],
  ] as const)('shouldShowAnUncached%sFromTheEventWithoutReadingHomeAgain', async (_kind, make) => {
    const item = make({ id: 'new-item', orderKey: '10' })
    let reads = 0
    server.use(
      graphql.query('Me', () =>
        HttpResponse.json({
          data: {
            me: meFixture({ scope: 'profile', profiles: [profileFixture({ selected: true })] }),
          },
        }),
      ),
      graphql.query('Libraries', () => HttpResponse.error()),
      graphql.query('ContinueWatching', () => {
        reads++
        return HttpResponse.json({
          data: {
            continueWatching: { edges: [] },
          },
        })
      }),
    )
    const socket = serveGraphqlSocket()
    renderAppAt('/')
    await waitFor(() => expect(socket.isLive('WatchStateChanged')).toBe(true))
    await waitFor(() => expect(reads).toBe(2))
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load Home.")
    act(() =>
      socket.publish('WatchStateChanged', {
        data: {
          watchStateChanged: {
            __typename: 'WatchStateChange',
            items: [item],
            continueWatching: [
              {
                itemId: item.id,
                edge: {
                  __typename: 'ContinueWatchingEdge',
                  cursor: 'cursor-new',
                  orderKey: '10',
                  node: item,
                },
              },
            ],
          },
        },
      }),
    )
    expect(await screen.findByRole('link', { name: /new-item/ })).toBeVisible()
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load your libraries.")
    expect(reads).toBe(2)
  })
})
