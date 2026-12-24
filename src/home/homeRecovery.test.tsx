import { type ApolloClient, ApolloLink } from '@apollo/client'
import { act, screen, waitFor, within } from '@testing-library/react'
import { graphql, HttpResponse, ws } from 'msw'
import { Subject } from 'rxjs'
import { describe, expect, it, onTestFinished } from 'vitest'
import { HomeDocument } from '../graphql/generated/graphql'
import { CONTINUE_WATCHING_LIMIT } from '../media/watchStateLists'
import { definedEdges } from '../media/edges'
import cases from '../test/contracts/home-failures.json'
import { watchingConnection, watchingMovie } from '../test/continueWatchingFixtures'
import { comeBackOnline, networkFailure } from '../test/graphqlResponses'
import { GRAPHQL_SOCKET_URL } from '../test/graphqlSocket'
import { meFixture, profileFixture } from '../test/meFixture'
import { movieTarget, recentlyAddedEdge, recentlyAddedShelf } from '../test/recentlyAddedFixtures'
import { renderAppAt } from '../test/render'
import { server } from '../test/server'

type Checkpoint = NonNullable<(typeof cases.scenarios)[number]['steps'][number]['expected']>
interface Library {
  id: string
  items: string[] | null
}
interface Step {
  response?: string
  data?: { continueWatching?: string[] | null; libraries?: Library[] | null; library?: Library }
  errors?: { path: (string | number)[]; message: string; extensions: { code: string } }[]
  networkError?: string
  action?: string
  from?: string
  target?: string
  profile?: string
  household?: string
  expected?: Checkpoint
}

function movie(id: string) {
  return watchingMovie({ id, orderKey: id })
}

function shelf({ id, items }: Library) {
  return {
    __typename: 'Library',
    id,
    recentlyAdded:
      items &&
      recentlyAddedShelf(
        items.map((title) =>
          recentlyAddedEdge({ target: movieTarget({ id: title, title }), orderKey: title }),
        ),
      ),
  }
}

function answer({ data, errors, networkError }: Step) {
  if (networkError === 'transient') return networkFailure()
  if (!data) throw new Error('Missing response')
  const paths: (string | number)[][] = []
  if (data.continueWatching === null) paths.push(['continueWatching'])
  if (data.libraries === null) paths.push(['libraries'])
  if (data.library?.items === null) paths.push(['library', 'recentlyAdded'])
  data.libraries?.forEach(({ items }, index) => {
    if (items === null) paths.push(['libraries', index, 'recentlyAdded'])
  })
  // The shared scenarios call a shelf's titles its items, whichever field a client reads.
  const failed = errors?.map((error) => ({
    ...error,
    path: error.path.map((part) => (part === 'items' ? 'recentlyAdded' : part)),
  }))
  const actual = failed?.map((error) => error.path) ?? []
  expect(actual).toHaveLength(paths.length)
  for (const path of paths) expect(actual).toContainEqual(path)
  return HttpResponse.json({
    errors: failed,
    data: {
      ...('continueWatching' in data && {
        continueWatching:
          data.continueWatching && watchingConnection(data.continueWatching.map(movie)),
      }),
      ...('libraries' in data && {
        libraries:
          data.libraries?.map((lib) => ({ ...shelf(lib), type: 'MOVIE', name: lib.id })) ?? null,
      }),
      ...(data.library && { library: shelf(data.library) }),
    },
  })
}

const socket = ws.link(GRAPHQL_SOCKET_URL)

function openHome() {
  let me = viewer('p1', 'h1')
  const reads: { name: string; release: (response: Response) => void; from?: string }[] = []
  function hold(name: string) {
    return new Promise<Response>((release) => reads.push({ name, release }))
  }
  const close = new Set<() => void>()
  server.use(
    socket.addEventListener('connection', ({ client }) => {
      close.add(() => client.close())
    }),
    graphql.query('Me', () => HttpResponse.json({ data: { me } })),
    graphql.query('Libraries', () => HttpResponse.json({ data: { libraries: [] } })),
    graphql.query('Home', () => hold('home')),
    graphql.query('HomeLibraries', () => hold('libraries')),
    graphql.query('ContinueWatching', () => hold('continueWatching')),
    graphql.query('RecentlyAdded', ({ variables }) => hold(String(variables.libraryId))),
  )
  const { user, router, apolloClient } = renderAppAt('/')
  onTestFinished(() => {
    router.options.context.subscriptions.stop()
    close.forEach((stop) => stop())
  })
  async function complete(step: Step) {
    const name = step.data?.library?.id ?? step.response
    const match = () => reads.find((r) => r.name === name && r.from === step.from)
    await waitFor(() => expect(match(), String(name)).toBeDefined())
    const read = match()!
    reads.splice(reads.indexOf(read), 1)
    await act(async () => {
      read.release(answer(step))
    })
  }
  async function apply(step: Step) {
    if (step.response) return complete(step)
    if (step.action === 'retry') {
      const group =
        step.target === 'page'
          ? screen
          : within(screen.getByRole('group', { name: label(step.target!) }))
      const retry = group.getByRole('button', { name: 'Retry' })
      await user.click(retry)
      expect(retry).toHaveAttribute('aria-busy', 'true')
      return
    }
    if (step.action === 'switchIdentity') {
      await waitFor(() => expect(reads.some((r) => r.name === 'home')).toBe(true))
      reads.forEach((r) => {
        r.from = 'refresh'
      })
      me = viewer(step.profile!, step.household!)
      await act(async () => {
        router.options.context.subscriptions.replaceSocket()
        await apolloClient.resetStore()
      })
      return
    }
    expect(step.action).toBe('refresh')
    if (screen.queryByRole('button', { name: 'Retry', busy: true })) {
      await waitFor(() => expect(reads.length).toBeGreaterThan(0))
      reads.forEach((r) => {
        r.from = 'retry'
      })
      await act(async () => {
        await router.navigate({ to: '/select-profile' })
      })
      await act(async () => {
        await router.navigate({ to: '/' })
      })
      return
    }
    comeBackOnline()
  }
  return { apply, reads, apolloClient }
}
function viewer(profile: string, household: string) {
  return meFixture({
    scope: 'profile',
    contextHouseholdId: household,
    profiles: [profileFixture({ id: profile, selected: true })],
  })
}

function label(read: string) {
  if (read === 'continueWatching') return 'Continue watching'
  if (read === 'libraries') return 'Libraries'
  return `Recently added in ${read}`
}

function check(expected: Checkpoint) {
  const main = within(screen.getByRole('main'))
  expect(screen.getByRole('link', { name: 'Home' })).toBeVisible()
  const headings = main
    .queryAllByRole('heading', { level: 2 })
    .filter((h) => /^(Continue watching|Recently added in )/.test(h.textContent))
  expect(headings.map((h) => h.textContent)).toEqual(expected.visible.map(label))
  expect(
    headings.flatMap((h) =>
      within(h.closest('section')!)
        .queryAllByRole('link')
        .filter((link) => link.textContent !== 'See all')
        .map((link) => new URL(link.getAttribute('href')!, location.href))
        .map((url) => url.searchParams.get('movie') ?? url.pathname.split('/').at(-1)),
    ),
  ).toEqual(expected.itemIds)
  const panel = expected.page === 'failure'
  const groups = main.queryAllByRole('group')
  expect(groups.map((group) => group.getAttribute('aria-label'))).toEqual(
    panel ? [expected.failed.map(label).join(', ')] : expected.failed.map(label),
  )
  expect(main.queryAllByRole('alert')).toHaveLength(groups.length)
  expect(main.queryAllByRole('button', { name: 'Retry' })).toHaveLength(groups.length)
  expect(!!main.queryByRole('button', { name: 'Sign out' })).toBe(panel)
  expect(!!main.queryByRole('status', { name: 'Loading Home' })).toBe(expected.page === 'loading')
  expect(!!main.queryByText(/^Nothing to watch yet\.?$/)).toBe(expected.page === 'empty')
  const billboard = main.queryByTestId('billboard-hero')
  if (billboard)
    expect(expected.itemIds).toContain(within(billboard).getByRole('heading').textContent)
}

function checkCache({ cache }: ApolloClient, expected: Checkpoint) {
  const data = cache.readQuery({
    query: HomeDocument,
    variables: { continueWatchingFirst: CONTINUE_WATCHING_LIMIT },
  })
  if (expected.page === 'loading') {
    expect(data).toBeNull()
    return
  }
  expect(data).not.toBeNull()
  const libraries = data!.libraries
  const sections = [
    { id: 'continueWatching', items: data!.continueWatching },
    ...(libraries ?? []).map(({ id, recentlyAdded }) => ({ id, items: recentlyAdded })),
  ]
  expect(sections.filter(({ items }) => items?.edges?.length).map(({ id }) => id)).toEqual(
    expected.visible,
  )
  expect(
    sections.flatMap(({ items }) =>
      definedEdges<{ cursor: string; node: { id: string } | null }>(items?.edges).map(
        (edge) => edge.node.id,
      ),
    ),
  ).toEqual(expected.itemIds)
  expect(
    sections
      .filter(({ items }) => !items)
      .map(({ id }) => id)
      .concat(libraries ? [] : ['libraries']),
  ).toEqual(expected.failed)
}

describe('Home recovery', () => {
  it('shouldKeepTheRefreshedShelfWhenACancelledRetryStillReturnsTitles', async () => {
    const { apolloClient, apply } = openHome()
    await apply({
      response: 'home',
      data: { continueWatching: ['cw'], libraries: [{ id: 'a', items: null }] },
      errors: [
        {
          path: ['libraries', 0, 'items'],
          message: 'Unavailable.',
          extensions: { code: 'INTERNAL' },
        },
      ],
    })
    await screen.findByRole('button', { name: 'Retry' })

    // Unlike fetch, this transport can deliver a successful response after cancellation.
    const late = new Subject<ApolloLink.Result>()
    apolloClient.setLink(
      ApolloLink.split(
        (operation) => operation.operationName === 'RecentlyAdded',
        new ApolloLink(() => late),
        apolloClient.link,
      ),
    )
    await apply({ action: 'retry', target: 'a' })
    await waitFor(() => expect(late.observed).toBe(true))
    comeBackOnline()
    await apply({
      response: 'home',
      data: { continueWatching: ['cw'], libraries: [{ id: 'a', items: ['fresh'] }] },
    })
    const refreshed = {
      page: 'content',
      visible: ['continueWatching', 'a'],
      itemIds: ['cw', 'fresh'],
      failed: [],
    }
    await waitFor(() => check(refreshed))

    await act(async () => {
      late.next({ data: { library: shelf({ id: 'a', items: ['stale'] }) } })
      late.complete()
    })
    checkCache(apolloClient, refreshed)
    check(refreshed)
  })

  it.each(cases.scenarios)('shouldRecoverWhen $name', async ({ steps }) => {
    const home = openHome()
    for (const step of steps) {
      await home.apply(step)
      if (!step.response && step.action !== 'switchIdentity') continue
      expect(step.expected).toBeDefined()
      await waitFor(() => {
        check(step.expected!)
        checkCache(home.apolloClient, step.expected!)
      })
    }
    expect(home.reads).toEqual([])
  })
})
