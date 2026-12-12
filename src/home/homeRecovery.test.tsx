import { act, screen, waitFor, within } from '@testing-library/react'
import { graphql, HttpResponse, ws } from 'msw'
import { describe, expect, it, onTestFinished } from 'vitest'
import cases from '../test/contracts/home-failures.json'
import { watchingConnection, watchingMovie } from '../test/continueWatchingFixtures'
import { comeBackOnline, networkFailure, refusedWith } from '../test/graphqlResponses'
import { GRAPHQL_SOCKET_URL } from '../test/graphqlSocket'
import { meFixture, profileFixture } from '../test/meFixture'
import { renderAppAt } from '../test/render'
import { server } from '../test/server'

type Checkpoint = NonNullable<(typeof cases.scenarios)[number]['steps'][number]['expected']>
interface Step {
  read?: string
  ids?: string[]
  action?: string
  error?: string
  message?: string
  from?: string
  target?: string
  profile?: string
  household?: string
}

function library(id: string) {
  return { __typename: 'Library', id, type: 'MOVIE', name: id }
}

function answer(step: Step) {
  if (step.error === 'transient') return networkFailure()
  if (step.error === 'FORBIDDEN') return refusedWith(step.message!)
  if (step.error)
    return HttpResponse.json({
      errors: [{ message: step.message!, extensions: { code: step.error } }],
    })
  const ids = step.ids!
  if (step.read === 'libraries') return HttpResponse.json({ data: { libraries: ids.map(library) } })
  const movies = ids.map((id) => watchingMovie({ id, orderKey: id }))
  if (step.read === 'continueWatching')
    return HttpResponse.json({ data: { continueWatching: watchingConnection(movies) } })
  const edges = movies.map((node) => ({ cursor: node.id, node: { ...node, backdropImages: [] } }))
  return HttpResponse.json({ data: { library: { ...library(step.read!), items: { edges } } } })
}

const socket = ws.link(GRAPHQL_SOCKET_URL)

function openHome() {
  let me = viewer('p1', 'h1')
  const reads: { name: string; release: (response: Response) => void; signal: AbortSignal }[] = []
  function hold(name: string, request: Request) {
    return new Promise<Response>((release) => reads.push({ name, release, signal: request.signal }))
  }
  const close = new Set<() => void>()
  server.use(
    socket.addEventListener('connection', ({ client }) => {
      close.add(() => client.close())
    }),
    graphql.query('Me', () => HttpResponse.json({ data: { me } })),
    graphql.query('Libraries', ({ request }) => hold('libraries', request)),
    graphql.query('ContinueWatching', ({ request }) => hold('continueWatching', request)),
    graphql.query('RecentlyAdded', ({ variables, request }) =>
      hold(String(variables.libraryId), request),
    ),
  )
  const { user, router, apolloClient } = renderAppAt('/')
  onTestFinished(() => {
    router.options.context.subscriptions.stop()
    close.forEach((stop) => stop())
  })
  const pending = () => reads.filter((r) => !r.signal.aborted).map((r) => r.name)
  async function complete(step: Step) {
    const matches = () =>
      reads.find((r) => r.name === step.read && r.signal.aborted === !!step.from)
    await waitFor(() => expect(matches(), step.read).toBeDefined())
    const read = matches()!
    reads.splice(reads.indexOf(read), 1)
    await act(async () => {
      read.release(answer(step))
    })
  }
  async function visitAgain() {
    await act(async () => {
      await router.navigate({ to: '/select-profile' })
    })
    await act(async () => {
      await router.navigate({ to: '/' })
    })
  }
  async function apply(step: Step) {
    if (step.read) return complete(step)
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
      me = viewer(step.profile!, step.household!)
      await act(async () => {
        router.options.context.subscriptions.replaceSocket()
        await apolloClient.resetStore()
      })
      return
    }
    if (step.action === 'refresh' && screen.queryByRole('button', { name: 'Retry', busy: true }))
      return visitAgain()
    comeBackOnline()
  }
  return { apply, complete, pending, visitAgain, user }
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

describe('Home recovery', () => {
  it.each(cases.scenarios)('$name', async ({ steps }) => {
    const home = openHome()
    for (const step of steps) {
      await home.apply(step)
      const expected = step.expected
      if (expected) await waitFor(() => check(expected))
    }
    expect(home.pending()).toEqual([])
  })
})

describe('Home retries', () => {
  it('shouldCarryTheBusyListFromPanelRetryUntilItsFirstShelfHasContent', async () => {
    const { complete, apply, pending } = openHome()
    await complete({ read: 'libraries', error: 'transient' })
    await complete({ read: 'continueWatching', error: 'transient' })
    await apply({ action: 'retry', target: 'page' })
    await complete({ read: 'continueWatching', ids: ['watch'] })
    const card = await screen.findByRole('link', { name: /watch/ })
    expect(card).toHaveFocus()
    const list = screen.getByRole('button', { name: 'Retry' })
    expect(list).toHaveAttribute('aria-busy', 'true')
    expect(list).toHaveAttribute('aria-disabled', 'true')
    await complete({ read: 'libraries', ids: ['a', 'b'] })
    expect(list).toBeVisible()
    expect(list).toHaveAttribute('aria-busy', 'true')
    await complete({ read: 'a', ids: ['first'] })
    expect(list).not.toBeInTheDocument()
    expect(card).toHaveFocus()
    expect(pending()).toEqual(['b'])
    await complete({ read: 'b', ids: ['second'] })
    expect(card).toHaveFocus()
  })

  it('shouldFocusRecoveredListContentPastAFailedShelfAndIgnoreDuplicateActivation', async () => {
    const { complete, apply, pending, user } = openHome()
    await complete({ read: 'continueWatching', error: 'transient' })
    await complete({ read: 'libraries', error: 'transient' })
    await apply({ action: 'retry', target: 'page' })
    await complete({ read: 'continueWatching', ids: ['watch'] })
    const list = screen.getByRole('button', { name: 'Retry' })
    await user.click(list)
    expect(pending()).toEqual(['libraries'])
    await complete({ read: 'libraries', ids: ['a', 'b'] })
    await complete({ read: 'a', error: 'transient' })
    expect(list).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(pending()).toEqual(['b'])
    await complete({ read: 'b', ids: ['book'] })
    expect(await screen.findByRole('link', { name: /book/ })).toHaveFocus()
    expect(screen.getByRole('button', { name: 'Retry' })).toHaveAttribute('aria-busy', 'false')
    expect(pending()).toEqual([])
  })

  it('shouldReleaseEachFailedRetryIndependentlyAndRespectFocusMovedFromThePanel', async () => {
    const { complete, apply, pending } = openHome()
    await complete({ read: 'libraries', ids: ['a', 'b'] })
    for (const read of ['continueWatching', 'a', 'b']) await complete({ read, error: 'transient' })
    await apply({ action: 'retry', target: 'page' })
    const home = screen.getByRole('link', { name: 'Home' })
    home.focus()
    await complete({ read: 'b', ids: ['book'] })
    expect(await screen.findByRole('link', { name: /book/ })).toBeVisible()
    expect(home).toHaveFocus()
    const [watching, first] = screen.getAllByRole('button', { name: 'Retry', busy: true })
    expect(watching).toHaveAttribute('aria-disabled', 'true')
    expect(first).toHaveAttribute('aria-disabled', 'true')
    await complete({ read: 'a', error: 'transient' })
    expect(first).toHaveAttribute('aria-busy', 'false')
    expect(watching).toHaveAttribute('aria-busy', 'true')
    expect(home).toHaveFocus()
    await apply({ action: 'retry', target: 'a' })
    expect(pending().sort()).toEqual(['a', 'continueWatching'])
    await complete({ read: 'a', ids: ['again'] })
    await complete({ read: 'continueWatching', ids: ['watch'] })
    expect(await screen.findByRole('link', { name: /again/ })).toHaveFocus()
  })

  it('shouldKeepListRetryFocusedUntilItsNewShelvesArrive', async () => {
    const { complete, user, pending } = openHome()
    await complete({ read: 'continueWatching', ids: ['watch'] })
    await complete({ read: 'libraries', error: 'transient' })
    const retry = await screen.findByRole('button', { name: 'Retry' })
    await user.click(retry)
    expect(retry).toHaveFocus()
    await complete({ read: 'libraries', ids: ['a'] })
    expect(retry).toHaveFocus()
    expect(retry).toHaveAttribute('aria-busy', 'true')
    expect(pending()).toEqual(['a'])
    await complete({ read: 'a', ids: ['new'] })
    expect(await screen.findByRole('link', { name: /new/ })).toHaveFocus()
  })

  it('shouldAllowRetryOfAFailedChildWhileTheListWaitsForItsSibling', async () => {
    const { complete, apply, pending, user } = openHome()
    await complete({ read: 'continueWatching', ids: ['watch'] })
    await complete({ read: 'libraries', error: 'transient' })
    await apply({ action: 'retry', target: 'libraries' })
    const list = screen.getByRole('button', { name: 'Retry' })
    await complete({ read: 'libraries', ids: ['a', 'b'] })
    await complete({ read: 'a', error: 'transient' })
    expect(list).toHaveFocus()
    expect(list).toHaveAttribute('aria-busy', 'true')
    await user.keyboard('{Enter}')
    expect(pending()).toEqual(['b'])
    await apply({ action: 'retry', target: 'a' })
    expect(pending().sort()).toEqual(['a', 'b'])
    await complete({ read: 'a', ids: [] })
    expect(list).toBeVisible()
    await complete({ read: 'b', ids: [] })
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  })

  it('shouldKeepThePanelUntilRetryDependenciesSettleAndReturnToNavigationIfEmpty', async () => {
    const { complete, user } = openHome()
    await complete({ read: 'continueWatching', ids: [] })
    await complete({ read: 'libraries', error: 'transient' })
    const retry = await screen.findByRole('button', { name: 'Retry' })
    await user.click(retry)
    await complete({ read: 'libraries', ids: ['a'] })
    expect(retry).toHaveFocus()
    expect(retry).toHaveAttribute('aria-busy', 'true')
    await complete({ read: 'a', ids: [] })
    expect(await screen.findByText('Nothing to watch yet.')).toBeVisible()
    expect(screen.getByRole('link', { name: 'Home' })).toHaveFocus()
  })

  it('shouldFocusTheNextSectionOnEmptyUnlessTheViewerMoved', async () => {
    const { complete, user } = openHome()
    await complete({ read: 'continueWatching', error: 'transient' })
    await complete({ read: 'libraries', ids: ['a', 'b'] })
    await complete({ read: 'a', error: 'transient' })
    await complete({ read: 'b', ids: ['book'] })
    const [first, next] = await screen.findAllByRole('button', { name: 'Retry' })
    await user.click(first)
    await complete({ read: 'continueWatching', ids: [] })
    expect(next).toHaveFocus()
    await user.click(next)
    await user.tab()
    const focused = document.activeElement
    await complete({ read: 'a', ids: ['new'] })
    expect(await screen.findByRole('link', { name: /new/ })).toBeVisible()
    expect(focused).toHaveFocus()
  })

  it('shouldPreferTheFirstNonblankServerCauseInReadingOrderOverLocalFallbacks', async () => {
    const { complete } = openHome()
    await complete({ read: 'libraries', ids: ['b', 'a'] })
    await complete({ read: 'a', error: 'UNAVAILABLE', message: 'Last cause.' })
    await complete({ read: 'b', error: 'UNAVAILABLE', message: 'First cause.' })
    await complete({ read: 'continueWatching', error: 'UNAVAILABLE', message: '  ' })
    expect(await screen.findByRole('alert')).toHaveTextContent('First cause.')
  })

  it('shouldLimitTheNumberOfInFlightLibrariesAndShareTheListWithNavigation', async () => {
    const { complete, pending } = openHome()
    await complete({ read: 'continueWatching', ids: [] })
    await complete({ read: 'libraries', ids: ['a', 'b', 'c', 'd', 'e', 'f'] })
    await waitFor(() => expect(pending()).toHaveLength(4))
    expect(pending().sort()).toEqual(['a', 'b', 'c', 'd'])
    await complete({ read: 'b', ids: ['one'] })
    await waitFor(() => expect(pending().sort()).toEqual(['a', 'c', 'd', 'e']))
    await complete({ read: 'a', ids: [] })
    for (const read of ['c', 'd', 'e', 'f']) await complete({ read, ids: [] })
    expect(pending()).toEqual([])
  })

  it('shouldRetainCachedShelvesOnReturnAndReplaceThemWithAuthorizedEmptyReads', async () => {
    const { complete, visitAgain } = openHome()
    await complete({ read: 'continueWatching', ids: ['watch'] })
    await complete({ read: 'libraries', ids: ['a', 'b'] })
    await complete({ read: 'a', ids: ['earlier'] })
    await complete({ read: 'b', ids: [] })
    await visitAgain()
    await complete({ read: 'continueWatching', error: 'transient' })
    await complete({ read: 'libraries', ids: ['a', 'b'] })
    await complete({ read: 'a', error: 'transient' })
    await complete({ read: 'b', error: 'transient' })
    expect(screen.getByRole('link', { name: /watch/ })).toBeVisible()
    expect(screen.getByRole('link', { name: /earlier/ })).toBeVisible()
    expect(screen.queryByRole('alert')).toBeNull()
    comeBackOnline()
    await complete({ read: 'libraries', ids: [] })
    await complete({ read: 'continueWatching', ids: [] })
    expect(await screen.findByText('Ask your server admin to add a library.')).toBeVisible()
  })
})

describe('Home revalidation', () => {
  it('shouldRecoverFailedShelvesEvenIfTheirKnownListCannotRefresh', async () => {
    const { complete, pending } = openHome()
    await complete({ read: 'continueWatching', ids: ['cw'] })
    await complete({ read: 'libraries', ids: ['a', 'b'] })
    await complete({ read: 'a', error: 'transient' })
    await complete({ read: 'b', ids: ['good'] })
    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't load recently added titles in a.",
    )
    comeBackOnline()
    await complete({ read: 'continueWatching', ids: ['cw'] })
    await complete({ read: 'libraries', error: 'transient' })
    await complete({ read: 'a', ids: ['new'] })
    expect(await screen.findByRole('link', { name: /new/ })).toBeVisible()
    expect(screen.getByRole('link', { name: /good/ })).toBeVisible()
    expect(pending()).toEqual([])
  })

  it('shouldPreferANewExplanationWhenRetryingANetworkFailure', async () => {
    const { complete, user } = openHome()
    await complete({ read: 'continueWatching', error: 'transient' })
    await complete({ read: 'libraries', ids: [] })
    await user.click(await screen.findByRole('button', { name: 'Retry' }))
    await complete({
      read: 'continueWatching',
      error: 'UNAVAILABLE',
      message: 'The library is offline.',
    })
    expect(await screen.findByRole('alert')).toHaveTextContent('The library is offline.')
  })

  it('shouldKeepTheRefusedListAndItsBillboardHiddenAcrossVisitsAndTransientFailures', async () => {
    const { complete, visitAgain, user } = openHome()
    await complete({ read: 'continueWatching', ids: [] })
    await complete({ read: 'libraries', ids: ['a'] })
    await complete({ read: 'a', ids: ['private'] })
    expect(await screen.findByRole('heading', { name: 'private' })).toBeVisible()
    comeBackOnline()
    await complete({
      read: 'libraries',
      error: 'FORBIDDEN',
      message: 'Library access was removed.',
    })
    expect(await screen.findByRole('alert')).toHaveTextContent('Library access was removed.')
    expect(screen.queryByRole('link', { name: 'a' })).toBeNull()
    expect(screen.queryByTestId('billboard-hero')).toBeNull()
    await visitAgain()
    await complete({ read: 'continueWatching', ids: [] })
    await complete({ read: 'libraries', error: 'transient' })
    expect(screen.getByRole('alert')).toHaveTextContent('Library access was removed.')
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    await complete({ read: 'libraries', ids: ['a'] })
    expect(screen.queryByTestId('billboard-hero')).toBeNull()
    await complete({ read: 'a', ids: ['allowed'] })
    expect(await screen.findByRole('heading', { name: 'allowed' })).toBeVisible()
    expect(screen.queryByText('private')).toBeNull()
  })
})

describe('Home library list', () => {
  it('shouldReuseNavigationLibrariesWhenHomeFirstOpens', async () => {
    let reads = 0
    server.use(
      graphql.query('Me', () =>
        HttpResponse.json({ data: { me: meFixture({ scope: 'profile' }) } }),
      ),
      graphql.query('LanguageSettings', () =>
        HttpResponse.json({ data: { me: { __typename: 'Me', languagePreferences: null } } }),
      ),
      graphql.query('Libraries', () => {
        reads++
        return answer({ read: 'libraries', ids: ['film'] })
      }),
      graphql.query('ContinueWatching', () => answer({ read: 'continueWatching', ids: [] })),
      graphql.query('RecentlyAdded', () => answer({ read: 'film', ids: ['new'] })),
    )
    const { user } = renderAppAt('/settings/profile/languages')
    await screen.findByRole('link', { name: 'film' })
    await user.click(screen.getByRole('link', { name: 'Home' }))
    expect(await screen.findByRole('link', { name: /new/ })).toBeVisible()
    expect(reads).toBe(1)
  })
})
