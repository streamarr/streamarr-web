import { screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { watchingEpisode, watchingMovie } from '../test/continueWatchingFixtures'
import { comeBackOnline } from '../test/graphqlResponses'
import {
  failAt,
  film,
  FILMS,
  openHome,
  playback,
  series,
  serveHome,
  SHOWS,
} from '../test/homeServer'
import { episodeTarget, movieTarget, recentlyAddedEdge } from '../test/recentlyAddedFixtures'
import { selectedProfileState, stoppedAt } from '../test/selectedProfileStateFixture'

type State = ReturnType<typeof selectedProfileState>
type Failure = ReturnType<typeof failAt>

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
  movie: {
    libraries: [FILMS, SHOWS],
    other: series({ id: 'Other' }),
    with(state: State) {
      const title = watchingMovie({ id: 'march', orderKey: null })
      const watched = { ...title, selectedProfileState: state }
      return { watched, arrived: film({ id: 'march', target: movieTarget(watched) }) }
    },
  },
  episode: {
    libraries: [SHOWS, FILMS],
    other: film({ id: 'Other' }),
    with(state: State) {
      const title = watchingEpisode({ id: 'march', orderKey: null })
      const watched = { ...title, selectedProfileState: state }
      return { watched, arrived: recentlyAddedEdge({ target: episodeTarget(watched) }) }
    },
  },
}

describe('A watch state that the server read only in part', () => {
  it.each<{
    when: string
    kind: keyof typeof TITLES
    before?: { watching?: State; arrived?: State }
    answer: { watching?: State; arrived?: State }
    failing: Failure[]
    expected: ReturnType<typeof playback>
  }>([
    {
      kind: 'movie',
      when: 'Continue watching lacks only its date',
      answer: { watching: stoppedAt(900) },
      failing: [failDate(WATCHING)],
      expected: { starts: ['900', '900'], badge: null },
    },
    {
      kind: 'movie',
      when: 'Recently added lacks only its date',
      answer: { arrived: stoppedAt(900) },
      failing: [failDate(ARRIVED)],
      expected: { starts: ['the start'], badge: '15' },
    },
    {
      kind: 'movie',
      when: 'only one of both lists lacks its date',
      answer: { watching: stoppedAt(900), arrived: stoppedAt(900) },
      failing: [failDate(WATCHING)],
      expected: { starts: ['900', '900'], badge: '15' },
    },
    {
      kind: 'movie',
      when: 'a now watched title lacks its date',
      answer: { arrived: cleared('WATCHED') },
      failing: [failDate(ARRIVED)],
      expected: { starts: ['the start'], badge: 'Watched' },
    },
    {
      kind: 'movie',
      when: 'a title in one list lacks its date',
      before: { arrived: stoppedAt(600) },
      answer: { arrived: cleared('WATCHED') },
      failing: [failDate(ARRIVED)],
      expected: { starts: ['the start'], badge: 'Watched' },
    },
    {
      kind: 'episode',
      when: 'a now watched title lacks its position',
      answer: { arrived: stoppedAt(900, 'WATCHED') },
      failing: [failPosition(ARRIVED)],
      expected: { starts: ['the start', '600'], badge: 'Watched' },
    },
    {
      kind: 'episode',
      when: 'the other list has the new position',
      answer: { watching: stoppedAt(900), arrived: stoppedAt(900) },
      failing: [failPosition(ARRIVED)],
      expected: { starts: ['900', '900', '900'], badge: '15' },
    },
    {
      kind: 'episode',
      when: 'the other list has no position',
      answer: { watching: stoppedAt(900), arrived: cleared('UNWATCHED') },
      failing: [failPosition(WATCHING)],
      expected: { starts: ['the start', 'the start', 'the start'], badge: null },
    },
    {
      kind: 'episode',
      when: 'Recently added loses the whole title',
      answer: { watching: stoppedAt(900), arrived: stoppedAt(900) },
      failing: [failAt(ARRIVED, 'files')],
      expected: { starts: ['900', '900', '900'], badge: '15' },
    },
    {
      kind: 'episode',
      when: 'the only answer is a refusal',
      answer: { arrived: stoppedAt(900) },
      failing: [refused(failState(ARRIVED))],
      expected: { starts: ['the start', 'the start'], badge: null },
    },
    {
      kind: 'episode',
      when: 'one list refuses and the other answers',
      answer: { watching: stoppedAt(900), arrived: stoppedAt(900) },
      failing: [refused(failState(ARRIVED))],
      expected: { starts: ['900', '900', '900'], badge: '15' },
    },
    {
      kind: 'episode',
      when: 'one list refuses and the other fails',
      answer: { watching: stoppedAt(900), arrived: stoppedAt(900) },
      failing: [refused(failState(WATCHING)), failState(ARRIVED)],
      expected: { starts: ['the start', 'the start', 'the start'], badge: null },
    },
  ])('shouldKeepWhatArrivedWhen $when', async ({ kind, before, answer, failing, expected }) => {
    const { libraries, other, with: withState } = TITLES[kind]
    const [library, { id: otherLibrary, name: otherName }] = libraries
    const inShelf = (state?: State) => (state ? [withState(state).arrived] : [])
    const inWatching = (state?: State) => (state ? [withState(state).watched] : [])
    const { watching, arrived } = before ?? { watching: stoppedAt(600), arrived: stoppedAt(600) }
    const home = serveHome()
    home.libraries = libraries
    home.shelves.set(library.id, inShelf(arrived))
    home.watching = inWatching(watching)
    await openHome(home)
    expect(playback(library.name).badge).toBe('10')

    home.watching = inWatching(answer.watching)
    home.shelves.set(library.id, inShelf(answer.arrived))
    home.shelves.set(otherLibrary, [other])
    home.failing = (data) => failing.flatMap((fail) => fail(data))
    comeBackOnline()

    await screen.findByRole('heading', { name: `Recently added in ${otherName}` })
    expect(playback(library.name)).toEqual(expected)
  })
})
