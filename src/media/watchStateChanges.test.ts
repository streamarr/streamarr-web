import { removedFromList } from '../test/removedFromList'
import { selectedProfileState } from '../test/selectedProfileStateFixture'
import cases from '../test/contracts/live-lists.json'
import { watchingMovie, watchingConnection, watchingEdge } from '../test/continueWatchingFixtures'
import { showContinueWatching, CONTINUE_WATCHING_LIMIT } from './watchStateLists'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApolloClient } from '../graphql/client'
import {
  HomeDocument,
  MovieWatchStateFragmentDoc,
  type WatchStatus,
} from '../graphql/generated/graphql'
import { createSubscriptionTransport } from '../graphql/subscriptionTransport'
import {
  connectAndSubscribe,
  FakeWebSocket,
  latestSocket,
  settle,
  type Frame,
} from '../test/fakeWebSocket'
import { subscribeToWatchStateChanges } from './watchStateChanges'

function setup() {
  const transport = createSubscriptionTransport({
    url: 'wss://streamarr.test/graphql',
    renewal: { refreshNow: async () => ({ kind: 'renewed', expiresAt: '2026-10-16T12:00:00Z' }) },
    onSignedOut: vi.fn(),
    webSocketImpl: FakeWebSocket,
    random: () => 1,
  })
  const client = createApolloClient(vi.fn(), transport.link)
  const watchStateOf = (id: string) =>
    client.cache.readFragment({
      fragment: MovieWatchStateFragmentDoc,
      fragmentName: 'MovieWatchState',
      id: client.cache.identify({ __typename: 'Movie', id }),
    })?.selectedProfileState?.watchState
  const watchStatusOf = (id: string) => watchStateOf(id)?.watchStatus
  return { client, transport, watchStateOf, watchStatusOf }
}

type SharedPlacement = NonNullable<(typeof cases.edgeCases)[number]['placements']>[number]

/** Adds what the shared cases leave out: an edge's cursor and the rest of its card. */
function withCardData(placement: SharedPlacement) {
  if (!placement || !('node' in placement)) return placement
  const { node } = placement
  return {
    ...placement,
    cursor: 'cursor',
    node: node && { ...watchingMovie({ id: node.id, orderKey: null }), ...node },
  }
}

function movieChange(
  id: string,
  subscriptionId: string,
  watchStatus: WatchStatus,
  watchProgress: object | null = null,
): Frame {
  return {
    type: 'next',
    id: subscriptionId,
    payload: {
      data: {
        watchStateChanged: {
          continueWatching: [],
          __typename: 'WatchStateChange',
          items: [
            {
              __typename: 'Movie',
              id,
              selectedProfileState: selectedProfileState({ watchStatus, watchProgress }),
            },
          ],
        },
      },
    },
  }
}

// Long enough for any resubscribe delay the transport could schedule.
const PAST_EVERY_RETRY_MS = 60_000

describe('subscribeToWatchStateChanges', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    FakeWebSocket.instances = []
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('shouldDropAChangeFromTheEarlierProfilesSocketAfterAProfileSwitch', async () => {
    const { client, transport, watchStatusOf } = setup()
    const earlier = await connectAndSubscribe(() => subscribeToWatchStateChanges(client))
    const earlierId = earlier.subscriptionIds()[0]

    transport.replaceSocket()
    const reset = client.resetStore()
    earlier.deliver(movieChange('m1', earlierId, 'WATCHED'))
    await reset
    await settle()
    const next = latestSocket()
    next.accept()
    await settle()

    expect(watchStatusOf('m1')).toBeUndefined()

    next.deliver(movieChange('m2', next.subscriptionIds()[0], 'IN_PROGRESS'))
    await settle()

    expect(watchStatusOf('m2')).toBe('IN_PROGRESS')
  })

  it('shouldKeepTheCachedValueOfAFieldThatFailedAndApplyTheOtherItems', async () => {
    const { client, watchStateOf, watchStatusOf } = setup()
    const resumed = { positionSeconds: 600, percentComplete: 10, durationSeconds: 6000 }
    const socket = await connectAndSubscribe(() => subscribeToWatchStateChanges(client))
    socket.deliver(
      movieChange('m1', socket.subscriptionIds()[0], 'IN_PROGRESS', {
        __typename: 'WatchProgress',
        ...resumed,
      }),
    )

    socket.deliver({
      type: 'next',
      id: socket.subscriptionIds()[0],
      payload: {
        data: {
          watchStateChanged: {
            continueWatching: [],
            __typename: 'WatchStateChange',
            items: [
              {
                __typename: 'Movie',
                id: 'm1',
                selectedProfileState: selectedProfileState({ watchStatus: 'IN_PROGRESS' }),
              },
              {
                __typename: 'Movie',
                id: 'm2',
                selectedProfileState: selectedProfileState({ watchStatus: 'WATCHED' }),
              },
            ],
          },
        },
        errors: [
          {
            message: 'Timed out',
            path: [
              'watchStateChanged',
              'items',
              0,
              'selectedProfileState',
              'watchState',
              'watchProgress',
            ],
          },
        ],
      },
    })
    await settle()

    expect(watchStatusOf('m2')).toBe('WATCHED')
    expect(watchStateOf('m1')?.watchProgress).toMatchObject(resumed)
  })

  it('shouldKeepTheCachedWatchStateWhenTheSelectedProfileStateOfAnItemFailed', async () => {
    const { client, watchStateOf, watchStatusOf } = setup()
    const resumed = { positionSeconds: 600, percentComplete: 10, durationSeconds: 6000 }
    const socket = await connectAndSubscribe(() => subscribeToWatchStateChanges(client))
    socket.deliver(
      movieChange('m1', socket.subscriptionIds()[0], 'IN_PROGRESS', {
        __typename: 'WatchProgress',
        ...resumed,
      }),
    )

    socket.deliver({
      type: 'next',
      id: socket.subscriptionIds()[0],
      payload: {
        data: {
          watchStateChanged: {
            continueWatching: [],
            __typename: 'WatchStateChange',
            items: [
              { __typename: 'Movie', id: 'm1', selectedProfileState: null },
              {
                __typename: 'Movie',
                id: 'm2',
                selectedProfileState: selectedProfileState({ watchStatus: 'WATCHED' }),
              },
            ],
          },
        },
        errors: [
          {
            message: 'Timed out',
            path: ['watchStateChanged', 'items', 0, 'selectedProfileState', 'watchState'],
          },
        ],
      },
    })
    await settle()

    expect(watchStatusOf('m2')).toBe('WATCHED')
    expect(watchStateOf('m1')).toMatchObject({ watchStatus: 'IN_PROGRESS', watchProgress: resumed })
  })

  const movie = watchingMovie({ id: 'm1', orderKey: '10' })
  const cardWithoutState = watchingEdge({ ...movie, selectedProfileState: null }, '30')
  it.each([
    { is: 'null with an error', placement: null, failed: ['orderKey'], left: ['m1'] },
    { is: 'null without an error', placement: null, left: ['m1'] },
    {
      is: 'an edge without a node',
      placement: { ...watchingEdge(movie, '10'), node: null },
      left: ['m1'],
    },
    {
      is: 'an edge whose card lost a field',
      placement: cardWithoutState,
      failed: ['node', 'selectedProfileState'],
      left: ['m1'],
    },
    { is: 'a removal', placement: removedFromList('m1'), left: [] },
  ])(
    'shouldRemoveOnlyWhatTheServerSaysIsGoneWhenThePlacementIs $is',
    async ({ placement, failed, left }) => {
      const { client, watchStatusOf } = setup()
      const release = showContinueWatching(client.cache)
      const query = {
        query: HomeDocument,
        variables: { continueWatchingFirst: CONTINUE_WATCHING_LIMIT },
      }
      client.cache.writeQuery({
        ...query,
        data: {
          continueWatching: watchingConnection([
            movie,
            watchingMovie({ id: 'm2', orderKey: '20' }),
          ]),
          libraries: [],
        },
      })
      const socket = await connectAndSubscribe(() => subscribeToWatchStateChanges(client))
      socket.deliver({
        type: 'next',
        id: socket.subscriptionIds()[0],
        payload: {
          data: {
            watchStateChanged: {
              // The movie's own update would hide what the placement did to its watch state.
              items: [],
              continueWatching: [placement, removedFromList('m2')],
            },
          },
          errors: failed && [
            {
              message: 'Unavailable',
              path: ['watchStateChanged', 'continueWatching', 0, ...failed],
            },
          ],
        },
      })
      await settle()
      expect(
        client.cache.readQuery(query)?.continueWatching?.edges.map((edge) => edge?.node?.id),
      ).toEqual(left)
      expect(watchStatusOf('m1')).toBe('IN_PROGRESS')
      release()
    },
  )

  it.each(cases.edgeCases)('shouldApplySharedEdgeCase: $name', async (scenario) => {
    const { client, watchStatusOf } = setup()
    const release = showContinueWatching(client.cache)
    const query = {
      query: HomeDocument,
      variables: { continueWatchingFirst: CONTINUE_WATCHING_LIMIT },
    }
    client.cache.writeQuery({
      ...query,
      data: {
        continueWatching: {
          ...watchingConnection([]),
          edges: ['a', 'b'].map((id) => watchingEdge(watchingMovie({ id, orderKey: id }), id)),
        },
        libraries: [],
      },
    })
    const socket = await connectAndSubscribe(() => subscribeToWatchStateChanges(client))
    const update = (id: string) => ({
      __typename: 'Movie',
      id,
      selectedProfileState: selectedProfileState({ watchStatus: 'WATCHED', watchProgress: null }),
    })
    const itemFailed = scenario.errorPaths.some(([, field]) => field === 'items')
    socket.deliver({
      type: 'next',
      id: socket.subscriptionIds()[0],
      payload: {
        data: {
          watchStateChanged: {
            __typename: 'WatchStateChange',
            items: [update('movie-1'), ...(itemFailed ? [update('movie-2')] : [])],
            continueWatching: scenario.placements?.map(withCardData) ?? null,
          },
        },
        errors: scenario.errorPaths.map((path) => ({ message: 'Unavailable', path })),
      },
    })
    await settle()
    expect(watchStatusOf('movie-1')).toBe('WATCHED')
    expect(watchStatusOf('a')).toBe('IN_PROGRESS')
    expect(
      client.cache.readQuery(query)?.continueWatching?.edges.map((edge) => edge?.node?.id),
    ).toEqual(scenario.expected)
    release()
  })

  it.each(['failed-list', 'failed-change'] as const)(
    'shouldDropAHiddenShelfWhenItsMembershipIsUnknownFor%s',
    async (outcome) => {
      const { client, watchStatusOf } = setup()
      const query = {
        query: HomeDocument,
        variables: { continueWatchingFirst: CONTINUE_WATCHING_LIMIT },
      }
      client.cache.writeQuery({
        ...query,
        data: {
          continueWatching: watchingConnection([watchingMovie({ id: 'a', orderKey: 'a' })]),
          libraries: [],
        },
      })
      const socket = await connectAndSubscribe(() => subscribeToWatchStateChanges(client))
      socket.deliver({
        type: 'next',
        id: socket.subscriptionIds()[0],
        payload: {
          data: {
            watchStateChanged: {
              __typename: 'WatchStateChange',
              items: [
                {
                  __typename: 'Movie',
                  id: 'a',
                  selectedProfileState: selectedProfileState({ watchStatus: 'WATCHED' }),
                },
              ],
              continueWatching: outcome === 'failed-list' ? null : [null],
            },
          },
          errors: [
            {
              message: 'Unavailable',
              path:
                outcome === 'failed-list'
                  ? ['watchStateChanged', 'continueWatching']
                  : ['watchStateChanged', 'continueWatching', 0],
            },
          ],
        },
      })
      await settle()
      expect(watchStatusOf('a')).toBe('WATCHED')
      expect(client.cache.readQuery(query)).toBeNull()
    },
  )

  it('shouldNotSubscribeAgainAfterTheServerForbidsTheChanges', async () => {
    const { client } = setup()
    const socket = await connectAndSubscribe(() => subscribeToWatchStateChanges(client))

    socket.deliver({
      type: 'error',
      id: socket.subscriptionIds()[0],
      payload: [{ message: 'Forbidden', extensions: { code: 'FORBIDDEN' } }],
    })
    await vi.advanceTimersByTimeAsync(PAST_EVERY_RETRY_MS)

    const subscribes = FakeWebSocket.instances.flatMap((each) => each.subscriptionIds())
    expect(subscribes).toHaveLength(1)
  })

  it('shouldNotSubscribeAgainAfterTheChangesCompleteNormally', async () => {
    const { client } = setup()
    const socket = await connectAndSubscribe(() => subscribeToWatchStateChanges(client))

    socket.deliver({ type: 'complete', id: socket.subscriptionIds()[0] })
    await vi.advanceTimersByTimeAsync(PAST_EVERY_RETRY_MS)

    const subscribes = FakeWebSocket.instances.flatMap((each) => each.subscriptionIds())
    expect(subscribes).toHaveLength(1)
  })

  it('shouldEndTheOperationOnceTheSubscriberStops', async () => {
    const { client } = setup()
    let stop = () => {}
    const socket = await connectAndSubscribe(() => {
      stop = subscribeToWatchStateChanges(client)
    })

    stop()
    await settle()

    expect(socket.sent.at(-1)).toEqual({ type: 'complete', id: socket.subscriptionIds()[0] })
  })
})
