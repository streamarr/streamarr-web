import { screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { watchingEpisode, watchingMovie } from '../test/continueWatchingFixtures'
import { comeBackOnline } from '../test/graphqlResponses'
import { failAt, film, FILMS, openHome, serveHome, SHOWS } from '../test/homeServer'
import { episodeTarget, movieTarget } from '../test/recentlyAddedFixtures'
import { selectedProfileState } from '../test/selectedProfileStateFixture'

type State = ReturnType<typeof at>
type Failure = ReturnType<typeof failAt>

/** A movie of 100 minutes, stopped after some seconds. */
function at(positionSeconds: number, watchStatus: 'IN_PROGRESS' | 'WATCHED' = 'IN_PROGRESS') {
  return selectedProfileState({
    watchStatus,
    watchProgress: {
      positionSeconds,
      percentComplete: positionSeconds / 60,
      durationSeconds: 6000,
    },
    lastWatchedAt: '2026-10-20T15:07:00Z',
  })
}

const cleared = (watchStatus: 'WATCHED' | 'UNWATCHED'): State =>
  selectedProfileState({ watchStatus })

const WATCHING = ['continueWatching', 'edges', 0, 'node']
const ARRIVED = ['libraries', 0, 'recentlyAdded', 'edges', 0, 'node', 'target']

const failState = (title: (string | number)[]) =>
  failAt([...title, 'selectedProfileState'], 'watchState', 'watchStatus')
const failDate = (title: (string | number)[]) =>
  failAt([...title, 'selectedProfileState', 'watchState', 'lastWatchedAt'])
const failPosition = (title: (string | number)[]) =>
  failAt([...title, 'selectedProfileState', 'watchState', 'watchProgress'], 'positionSeconds')

const refused =
  (fail: Failure): Failure =>
  (answer) =>
    fail(answer).map((error) => ({ ...error, extensions: { code: 'FORBIDDEN' } }))

// Home reads the date only of a movie or a series. Only an episode resumes from its shelf.
const TITLES = {
  movie: (state: State) => {
    const title = { ...watchingMovie({ id: 'march', orderKey: null }), selectedProfileState: state }
    return { title, target: movieTarget(title) }
  },
  episode: (state: State) => {
    const title = {
      ...watchingEpisode({ id: 'march', orderKey: null }),
      selectedProfileState: state,
    }
    return { title, target: episodeTarget(title) }
  },
}

/** Where the play links of the title start, and the badge of its card in Recently added. */
function shown() {
  const links = screen.getAllByRole('link').map((link) => link.getAttribute('href')!)
  const starts = links
    .filter((href) => href.startsWith('/play'))
    .map((href) => new URL(href, 'http://home').searchParams.get('position') ?? 'the start')
  const heading = screen.queryByRole('heading', { name: 'Recently added in Films' })
  const films = heading && within(heading.closest('section')!)
  const badge = films?.queryByLabelText('Watched')
    ? 'Watched'
    : films?.queryByRole('progressbar')?.getAttribute('aria-valuenow')
  return { starts: [...new Set(starts)], badge: badge ?? null }
}

describe('A watch state that the server read only in part', () => {
  it.each<{
    when: string
    kind: keyof typeof TITLES
    before?: { watching?: State; arrived?: State }
    answer: { watching?: State; arrived?: State }
    failing: Failure[]
    expected: ReturnType<typeof shown>
  }>([
    {
      kind: 'movie',
      when: 'the date fails beside a new position in Continue watching',
      answer: { watching: at(900) },
      failing: [failDate(WATCHING)],
      expected: { starts: ['900'], badge: null },
    },
    {
      kind: 'movie',
      when: 'the date fails beside a new position in Recently added',
      answer: { arrived: at(900) },
      failing: [failDate(ARRIVED)],
      expected: { starts: ['the start'], badge: '15' },
    },
    {
      kind: 'movie',
      when: 'the date fails in one of two lists with a new position',
      answer: { watching: at(900), arrived: at(900) },
      failing: [failDate(WATCHING)],
      expected: { starts: ['900'], badge: '15' },
    },
    {
      kind: 'movie',
      when: 'the date fails for a title that is now watched',
      answer: { arrived: cleared('WATCHED') },
      failing: [failDate(ARRIVED)],
      expected: { starts: ['the start'], badge: 'Watched' },
    },
    {
      kind: 'movie',
      when: 'the date fails for a watched title that was never in Continue watching',
      before: { arrived: at(600) },
      answer: { arrived: cleared('WATCHED') },
      failing: [failDate(ARRIVED)],
      expected: { starts: ['the start'], badge: 'Watched' },
    },
    {
      kind: 'episode',
      when: 'the position fails for a title that is now watched',
      answer: { arrived: at(900, 'WATCHED') },
      failing: [failPosition(ARRIVED)],
      expected: { starts: ['the start', '600'], badge: 'Watched' },
    },
    {
      kind: 'episode',
      when: 'the position fails and the other list has the new one',
      answer: { watching: at(900), arrived: at(900) },
      failing: [failPosition(ARRIVED)],
      expected: { starts: ['900'], badge: '15' },
    },
    {
      kind: 'episode',
      when: 'the position fails and the other list has none',
      answer: { watching: at(900), arrived: cleared('UNWATCHED') },
      failing: [failPosition(WATCHING)],
      expected: { starts: ['the start'], badge: null },
    },
    {
      kind: 'episode',
      when: 'the whole title fails in Recently added',
      answer: { watching: at(900), arrived: at(900) },
      failing: [failAt(ARRIVED, 'files')],
      expected: { starts: ['900'], badge: '15' },
    },
    {
      kind: 'episode',
      when: 'the server refuses the state',
      answer: { arrived: at(900) },
      failing: [refused(failState(ARRIVED))],
      expected: { starts: ['the start'], badge: null },
    },
    {
      kind: 'episode',
      when: 'the server refuses the state in one list and answers it in the other',
      answer: { watching: at(900), arrived: at(900) },
      failing: [refused(failState(ARRIVED))],
      expected: { starts: ['900'], badge: '15' },
    },
    {
      kind: 'episode',
      when: 'the server refuses the state in one list and fails in the other',
      answer: { watching: at(900), arrived: at(900) },
      failing: [refused(failState(WATCHING)), failState(ARRIVED)],
      expected: { starts: ['the start'], badge: null },
    },
  ])('shouldKeepWhatArrivedWhen $when', async ({ kind, before, answer, failing, expected }) => {
    const { watching, arrived } = before ?? { watching: at(600), arrived: at(600) }
    const inFilms = (state?: State) =>
      state ? [film({ id: 'march', target: TITLES[kind](state).target, day: 20 })] : []
    const inWatching = (state?: State) => (state ? [TITLES[kind](state).title] : [])
    const home = serveHome({ films: inFilms(arrived) })
    home.watching = inWatching(watching)
    await openHome(home)
    expect(shown().badge).toBe('10')

    home.watching = inWatching(answer.watching)
    home.shelves.set(FILMS.id, inFilms(answer.arrived))
    home.shelves.set(SHOWS.id, [film({ id: 'Pilot' })])
    home.failing = (data) => failing.flatMap((fail) => fail(data))
    comeBackOnline()

    await screen.findByRole('heading', { name: 'Recently added in TV' })
    expect(shown()).toEqual(expected)
  })
})
